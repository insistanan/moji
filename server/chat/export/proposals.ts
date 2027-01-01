import { randomUUID } from 'node:crypto';
import type { ToolContext } from '@agent/tools/index.ts';
import type {
  ExportRecord,
  ExportHtmlInput,
  ExportMode,
  SourceSet,
  ProposalData,
  PrepareRequest,
  ReproposeRequest,
} from '@shared/export/protocol.ts';
import { imageSrc } from '@shared/media/images.ts';
import { visualClueLabels } from '@shared/visual/visuals.ts';
import type { Kernel } from '../../agent.ts';
import { selectedChat } from '../../config.ts';
import { createCatalog, pickSources } from './catalog.ts';
import { buildSourceSet } from './sources.ts';
import { parseModelJson } from './design.ts';
import { PROPOSAL_SYSTEM, proposalPrompt, validateProposal, parseProposal } from './proposal.ts';
import { fail, summaryOf, type ExportStore } from './store.ts';

export function createProposals(kernel: Kernel, store: ExportStore, notify: (record: ExportRecord) => void) {
  const { owned, save } = store;
  const { catalogFor, current, freezeSources } = createCatalog(kernel);
  async function askJson(
    chat: ExportRecord['chat'],
    systemPrompt: string,
    userText: string,
    options: { signal: AbortSignal; maxTokens: number; timeoutMs: number; effort?: 'off' | 'high' }
  ) {
    if (!chat) fail('CHAT_REQUIRED', '未连接对话模型，请先在设置中选择模型。', 409);
    const target = selectedChat(chat);
    const result = await kernel.generate({
      modelKey: target.channelId,
      model: target.model,
      reasoningEffort: options.effort ?? 'off',
      maxTokens: options.maxTokens,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      systemPrompt,
      messages: [{ role: 'user', text: userText }],
    });
    return result.text;
  }
  async function proposeFromSet(
    sessionId: string,
    chat: ExportRecord['chat'],
    set: SourceSet,
    origin: 'tool' | 'button',
    input: { audience?: string; instruction?: string; mode?: ExportMode },
    scope: PrepareRequest['scope'],
    signal: AbortSignal
  ): Promise<ExportRecord> {
    let text: string;
    try {
      text = await askJson(chat, PROPOSAL_SYSTEM, proposalPrompt(set, input), {
        signal,
        maxTokens: 4096,
        timeoutMs: 90000,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      fail('PROPOSAL_FAILED', `要点提案生成失败：${error instanceof Error ? error.message : '模型未返回结果'}`, 502);
    }
    let data: ProposalData;
    try {
      data = parseProposal(parseModelJson(text), set);
    } catch (error) {
      fail('PROPOSAL_INVALID', error instanceof Error ? error.message : '提案格式无效。', 502);
    }
    if (input.mode) data = { ...data, mode: input.mode };
    signal.throwIfAborted();
    const record = createRecord(sessionId, chat, set, origin, data, scope);
    await current(record);
    signal.throwIfAborted();
    save(record, true);
    return record;
  }

  function createRecord(
    sessionId: string,
    chat: ExportRecord['chat'],
    set: SourceSet,
    origin: 'tool' | 'button',
    data: ProposalData,
    scope: PrepareRequest['scope'],
    tool?: { runId: string; callId: string }
  ) {
    const now = Date.now();
    const record: ExportRecord = {
      id: randomUUID(),
      sessionId,
      anchorMessageId: set.anchorMessageId,
      state: 'awaiting_selection',
      origin,
      ...(chat ? { chat } : {}),
      ...(tool ? { toolRunId: tool.runId, toolCallId: tool.callId } : {}),
      sourceSetId: set.id,
      sourceScope: set.scope,
      originalScope: scope,
      sourceFingerprint: set.fingerprint,
      sourceRefs: set.items.map((item) => item.ref),
      lockedRefs: [],
      proposal: { version: 1, data, origin, updatedAt: now },
      sources: set.items.map((item) => ({
        ref: item.ref,
        kind: item.kind,
        role: item.role,
        title: item.title,
        summary: item.summary,
        ...(item.text ? { preview: item.text.slice(0, 1500) } : {}),
        ...(item.visuals?.length ? { visuals: item.visuals } : {}),
        ...(item.resource ? { resource: item.resource } : {}),
        ...(item.imageId ? { imageSrc: imageSrc(item.imageId) } : {}),
        selectable: item.selectable,
        fingerprint: item.fingerprint,
      })),
      sourceTotal: set.items.length,
      ...(set.note ? { sourceNote: set.note } : {}),
      versions: [],
      currentVersion: null,
      specs: {},
      assets: {},
      createdAt: now,
      updatedAt: now,
      stats: { modelCalls: tool ? 0 : 1 },
    };
    return record;
  }

  // ---- 对话工具 export_html：inspect / propose / revise ----
  async function exportTool(
    ctx: Pick<ToolContext, 'sessionId' | 'runId' | 'toolCallId' | 'signal'>,
    input: ExportHtmlInput
  ) {
    ctx.signal.throwIfAborted();
    const state = await kernel.service.getSessionState(ctx.sessionId);
    ctx.signal.throwIfAborted();
    function inspectSources(input: Extract<ExportHtmlInput, { action: 'inspect' }>) {
      const set = buildSourceSet(ctx.sessionId, state, { kind: 'conversation' });
      const items = input.refs?.length ? pickSources(set, input.refs).items : set.items;
      const cursor = Math.max(0, Number.parseInt(input.cursor ?? '0', 10) || 0);
      const slice = items.slice(cursor, cursor + 6);
      const next = cursor + slice.length;
      return {
        sourceSet: set.id,
        total: items.length,
        truncated: !!set.truncated,
        note: set.note,
        nextCursor: next < items.length ? String(next) : undefined,
        items: slice.map(({ ref, kind, role, title, summary, text, visuals, resource }) => ({
          ref,
          kind,
          role,
          title,
          summary,
          ...(visuals?.length ? { visuals: visuals.map((clue) => visualClueLabels[clue]) } : {}),
          ...(resource ? { resource } : {}),
          ...(input.refs?.length ? { text } : {}),
        })),
      };
    }
    function propose(input: Extract<ExportHtmlInput, { action: 'propose' }>) {
      const existing = store.cardForTool(ctx.sessionId, ctx.runId, ctx.toolCallId);
      if (existing) return { exportId: existing.id, version: existing.proposalVersion, state: existing.state };
      const scope = { kind: 'conversation' } as const;
      const set = buildSourceSet(ctx.sessionId, state, scope);
      if (typeof input.sourceSet === 'string' && input.sourceSet !== set.id) {
        fail('SOURCE_STALE', '材料已变化，请先用最新的 sourceSet 重新提出要点。', 409);
      }
      let data: ProposalData;
      try {
        data = validateProposal(
          {
            audience: typeof input.audience === 'string' ? input.audience : '',
            question: typeof input.question === 'string' ? input.question : '',
            points: input.points.map((point, i) => ({ id: `p${i + 1}`, ...point })),
            direction: typeof input.direction === 'string' ? input.direction : '',
            ...(input.mode ? { mode: input.mode } : {}),
            cautions: input.cautions,
          },
          set
        );
      } catch (error) {
        fail('PROPOSAL_INVALID', error instanceof Error ? error.message : '提案格式无效。', 400);
      }
      const record = createRecord(ctx.sessionId, undefined, set, 'tool', data, scope, {
        runId: ctx.runId,
        callId: ctx.toolCallId,
      });
      save(record, true);
      notify(record);
      return {
        exportId: record.id,
        version: 1,
        state: 'awaiting_selection',
        points: data.points.length,
        note: '已展示要点卡片，等待用户确认；模型本轮结束，不等待点击。',
      };
    }
    if (input.action === 'inspect') return inspectSources(input);
    if (input.action === 'propose') return propose(input);
    const record = owned(input.exportId);
    if (record.sessionId !== ctx.sessionId || record.origin !== 'tool')
      fail('EXPORT_NOT_FOUND', '未找到这次导出。', 404);
    if (
      record.state !== 'awaiting_selection' ||
      !record.proposal ||
      input.expectedVersion !== record.proposal.version
    ) {
      fail('STALE_VERSION', '只能修改当前待确认的提案。', 409);
    }
    const set = await current(record);
    if (input.sourceSet && input.sourceSet !== set.id) fail('SOURCE_CHANGED', '材料已变化，请重新选择。', 409);
    const old = record.proposal.data;
    const next = validateProposal(
      {
        audience: input.audience ?? old.audience,
        question: input.question ?? old.question,
        direction: input.direction ?? old.direction,
        points: input.points?.map((point, i) => ({ ...point, id: 'p' + (i + 1) })) ?? old.points,
        ...((input.mode ?? old.mode) ? { mode: input.mode ?? old.mode } : {}),
        cautions: input.cautions ?? old.cautions,
      },
      set
    );
    ctx.signal.throwIfAborted();
    record.proposal = { version: record.proposal.version + 1, data: next, origin: 'tool', updatedAt: Date.now() };
    save(record);
    notify(record);
    return { exportId: record.id, version: record.proposal.version, state: record.state, points: next.points.length };
  }
  async function prepare(request: PrepareRequest, signal: AbortSignal) {
    const measured = await catalogFor(request.sessionId, request.scope);
    const record = await proposeFromSet(
      request.sessionId,
      request.chat,
      measured,
      'button',
      {
        audience: request.audience,
        instruction: request.instruction,
        ...(request.mode ? { mode: request.mode } : {}),
      },
      request.scope,
      signal
    );
    return summaryOf(record);
  }
  async function repropose(id: string, request: ReproposeRequest, signal: AbortSignal) {
    const record = owned(id);
    if (record.job) fail('BUSY', '这次导出正在生成，请先等待或取消。', 409);
    if (!record.proposal) fail('NO_PROPOSAL', '没有可更新的提案。', 409);
    if (request.expectedVersion !== record.proposal.version)
      fail('STALE_VERSION', '提案已被更新，请刷新后再修改。', 409);
    selectedChat(request.chat);
    const style = request.mode ?? record.proposal.data.mode;
    const limited = pickSources(await current(record), request.refs);
    let text: string;
    try {
      text = await askJson(
        request.chat,
        PROPOSAL_SYSTEM,
        proposalPrompt(limited, {
          audience: request.audience,
          instruction: request.instruction,
          ...(style ? { mode: style } : {}),
        }),
        {
          signal,
          maxTokens: 4096,
          timeoutMs: 90000,
        }
      );
    } catch (error) {
      if (signal.aborted) throw error;
      fail('PROPOSAL_FAILED', `提案更新失败：${error instanceof Error ? error.message : '模型未返回结果'}`, 502);
    }
    let data: ProposalData;
    try {
      data = parseProposal(parseModelJson(text), limited);
    } catch (error) {
      fail('PROPOSAL_INVALID', error instanceof Error ? error.message : '提案格式无效。', 502);
    }
    signal.throwIfAborted();
    await current(record);
    signal.throwIfAborted();
    if (style) data = { ...data, mode: style };
    record.selection = undefined;
    record.proposal = {
      version: record.proposal.version + 1,
      data,
      origin: record.proposal.origin,
      updatedAt: Date.now(),
    };
    record.state = 'awaiting_selection';
    record.error = undefined;
    record.stats = { ...(record.stats ?? { modelCalls: 0 }), modelCalls: (record.stats?.modelCalls ?? 0) + 1 };
    save(record);
    notify(record);
    return summaryOf(record);
  }
  return { exportTool, askJson, freezeSources, prepare, repropose };
}
export type AskJson = ReturnType<typeof createProposals>['askJson'];
