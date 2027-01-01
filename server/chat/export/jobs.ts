import type { PageSpec } from '@shared/export/page.ts';
import { modeOf, type ExportRecord, type ExportVersionMeta, type ExportError } from '@shared/export/protocol.ts';
import { walkNodes, type ValidationIssue } from '@shared/export/validate.ts';
import { materialClues } from '@shared/visual/resource.ts';
import { AgentServiceError } from '@agent/index.ts';
import { revisionBrief, setOfBrief, validateOutput } from './output.ts';
import { designPrompt, mergeRevision, parseModelJson, revisePrompt, designSystem, revisionSystem } from './design.ts';
import { cardsFor } from './techniques.ts';
import { prepareAssets, writeAssets } from './assets.ts';
import type { ExportStore } from './store.ts';
import type { AskJson } from './proposals.ts';
import type { Kernel } from '../../agent.ts';
type Stage = NonNullable<ExportRecord['stage']>;
function issueError(issues: ValidationIssue[], stage: string): ExportError {
  const first = issues[0];
  return {
    code: 'OUTPUT_INVALID',
    message: first?.message ?? '生成结果未通过校验。',
    ...(first?.sceneId ? { sceneId: first.sceneId } : {}),
    ...(first?.nodeId ? { nodeId: first.nodeId } : {}),
    ...(first?.ref ? { ref: first.ref } : {}),
    ...(first?.pointIds ? { pointIds: first.pointIds } : {}),
    retryable: true,
    details: issues.slice(0, 8).map((issue) => `${issue.sceneId ? `[${issue.sceneId}] ` : ''}${issue.message}`),
    ...(stage ? { failedStage: stage } : {}),
  } as ExportError;
}
export type Job = {
  id: string;
  controller: AbortController;
  exportId: string;
  kind: 'design' | 'revise';
  version: number;
  startedAt: number;
  sceneIds?: string[];
  instruction?: string;
  baseVersion?: number;
};
export function createJobs(
  kernel: Kernel,
  store: ExportStore,
  notify: (record: ExportRecord) => void,
  askJson: AskJson
) {
  const { save } = store;
  const jobs = new Map<string, Job>();
  function stop(record: ExportRecord) {
    if (!record.job) return;
    jobs.get(record.job.id)?.controller.abort();
    jobs.delete(record.job.id);
    record.job = undefined;
    record.pendingBrief = undefined;
  }
  function setStage(record: ExportRecord, stage: Stage, state: ExportRecord['state']) {
    record.stage = stage;
    record.state = state;
    save(record);
    notify(record);
  }
  function startJob(record: ExportRecord, job: Job) {
    record.job = {
      id: job.id,
      kind: job.kind,
      baseVersion: job.kind === 'revise' ? (job.baseVersion ?? job.version - 1) : null,
      ...(job.sceneIds ? { sceneIds: job.sceneIds } : {}),
      ...(job.instruction !== undefined ? { instruction: job.instruction } : {}),
    };
    record.warning = undefined;
    record.stats = { modelCalls: (record.stats?.modelCalls ?? 0) + 1 };
    save(record);
    jobs.set(job.id, job);
    notify(record);
    const run = job.kind === 'design' ? runDesign(record, job) : runRevise(record, job);
    run.catch((error) => {
      console.error('导出任务异常', record.id, error instanceof Error ? error.name : '未知错误');
      finishJob(record, job, {
        error: { code: 'INTERNAL', message: '导出任务异常。', retryable: true },
      });
    });
  }

  function finishJob(
    record: ExportRecord,
    job: Job,
    result: { page?: PageSpec; meta?: Partial<ExportVersionMeta>; error?: ExportError; cancelled?: boolean }
  ) {
    if (jobs.get(job.id) !== job) return;
    jobs.delete(job.id);
    record.job = undefined;
    if (record.stats) record.stats.designMs = Date.now() - job.startedAt;
    const approved = record.pendingBrief ?? record.brief;
    record.pendingBrief = undefined;
    if (result.cancelled) {
      record.state = 'cancelled';
      record.stage = undefined;
      save(record);
      notify(record);
      return;
    }
    if (result.error || !result.page) {
      record.state = 'failed';
      record.stage = undefined;
      record.error = result.error ?? { code: 'UNKNOWN', message: '生成失败，请重试。', retryable: true };
      record.error.code = record.error.code.slice(0, 48);
      record.error.message = record.error.message.slice(0, 400);
      if (record.stats) record.stats.failedStage = record.error.failedStage;
      record.error.details = record.error.details?.map((detail) => detail.slice(0, 300));
      save(record);
      notify(record);
      return;
    }
    // 新版本通过校验才替换；旧版本保留以便撤销和前后切换。
    const page = result.page;
    const version = job.version;
    if (approved && job.kind === 'design') {
      record.brief = approved;
      (record.approvedVersions ??= {})[String(version)] = approved;
      record.lockedRefs = [...new Set(approved.points.flatMap((point) => point.materials.map((item) => item.ref)))];
    }
    const meta: ExportVersionMeta = {
      version,
      kind: job.kind === 'design' ? 'design' : 'revise',
      ...(job.kind === 'revise' ? { sceneIds: job.sceneIds, basedOn: job.baseVersion ?? job.version - 1 } : {}),
      note: page.title,
      createdAt: Date.now(),
      ...(result.meta?.hiddenScenes ? { hiddenScenes: result.meta.hiddenScenes } : {}),
    };
    record.versions = [...record.versions.filter((entry) => entry.version !== version), meta].sort(
      (a, b) => a.version - b.version
    );
    record.specs[String(version)] = page;
    record.currentVersion = version;
    record.state = 'ready_to_preview';
    record.stage = 'delivering';
    record.error = undefined;
    record.exported = false;
    save(record);
    notify(record);
  }

  async function deliver(record: ExportRecord, job: Job, page: PageSpec) {
    setStage(record, 'preparing_assets', 'preparing_assets');
    const prepared = await prepareAssets(record, page, job.controller.signal);
    job.controller.signal.throwIfAborted();
    const state = await kernel.service.getSessionState(record.sessionId);
    job.controller.signal.throwIfAborted();
    if (!state.activeBranch.some((message) => message.id === record.anchorMessageId)) {
      throw new AgentServiceError('STALE_SOURCE', '来源已撤回，请重新选择。', 409);
    }
    const current = store.owned(record.id);
    if (current.job?.id !== job.id || current.updatedAt !== record.updatedAt) {
      jobs.delete(job.id);
      return;
    }
    writeAssets(record.id, job.version, prepared.files);
    record.assets[String(job.version)] = prepared.assets;
    finishJob(record, job, { page });
  }
  async function runDesign(record: ExportRecord, job: Job) {
    const brief = record.pendingBrief;
    if (!brief)
      return finishJob(record, job, { error: { code: 'NO_BRIEF', message: '缺少已确认的选材。', retryable: true } });
    const { allowedLinks, texts, images, resources } = setOfBrief(brief);
    const hasImages = images.size > 0;
    const clues = new Set(
      brief.points.flatMap((point) =>
        point.materials.flatMap((item) => {
          if (!item.text) return [];
          return materialClues(item.text, resources.get(item.ref));
        })
      )
    );
    const hasData = clues.has('data');
    const hasTimeline = clues.has('timeline');
    const hasSteps = clues.has('steps');
    const hasMatrix = clues.has('matrix');
    const hasStructure = clues.has('structure') || hasSteps;
    const hasDialogue =
      brief.points.some((point) => point.materials.some((item) => item.role === '提问')) &&
      brief.points.some((point) => point.materials.some((item) => item.role === '回答'));
    const mode = modeOf(brief);
    const cards = cardsFor({
      hasImages,
      hasData,
      hasDialogue,
      hasChoices: clues.has('compare') || hasMatrix,
      hasStructure,
      textOnly: !hasImages,
      hasSteps,
      hasMatrix,
      hasTimeline,
    });
    try {
      const text = await askJson(record.chat, designSystem(mode), designPrompt(brief, cards), {
        signal: job.controller.signal,
        maxTokens: 12000,
        timeoutMs: 180000,
        effort: 'high',
      });
      if (job.controller.signal.aborted) return finishJob(record, job, { cancelled: true });
      let raw: unknown;
      try {
        raw = parseModelJson(text);
      } catch (error) {
        return finishJob(record, job, {
          error: {
            code: 'OUTPUT_INVALID',
            message: error instanceof Error ? error.message : '输出不是有效 JSON。',
            retryable: true,
            failedStage: 'designing',
          },
        });
      }
      setStage(record, 'validating', 'designing');
      const checked = validateOutput(raw, brief, { allowedLinks, texts, images });
      if (!checked.page) {
        return finishJob(record, job, { error: issueError(checked.issues, 'designing') });
      }
      await deliver(record, job, checked.page);
    } catch (error) {
      if (job.controller.signal.aborted) return finishJob(record, job, { cancelled: true });
      if (error instanceof AgentServiceError) {
        return finishJob(record, job, {
          error: { code: error.code, message: error.message, retryable: true, failedStage: 'designing' },
        });
      }
      finishJob(record, job, {
        error: {
          code: 'DESIGN_FAILED',
          message: error instanceof Error ? error.message : '设计请求失败。',
          retryable: true,
          failedStage: record.stage === 'preparing_assets' ? 'preparing_assets' : 'designing',
        },
      });
    }
  }

  async function runRevise(record: ExportRecord, job: Job) {
    const approved = record.brief;
    const base = job.baseVersion ?? record.currentVersion;
    if (!approved || !base)
      return finishJob(record, job, { error: { code: 'NO_VERSION', message: '没有可修改的版本。', retryable: true } });
    const baseSpec = record.specs[String(base)];
    if (!baseSpec)
      return finishJob(record, job, { error: { code: 'NO_VERSION', message: '基础版本已不存在。', retryable: true } });
    const brief = revisionBrief(approved, baseSpec);
    const instruction = job.instruction ?? '';
    const sceneIds = job.sceneIds ?? [];
    const { allowedLinks, texts, images } = setOfBrief(brief);
    try {
      const text = await askJson(record.chat, revisionSystem(modeOf(brief)), revisePrompt(baseSpec, sceneIds, instruction, brief), {
        signal: job.controller.signal,
        maxTokens: 9000,
        timeoutMs: 150000,
        effort: 'high',
      });
      if (job.controller.signal.aborted) return finishJob(record, job, { cancelled: true });
      let raw: unknown;
      try {
        raw = parseModelJson(text);
      } catch (error) {
        return finishJob(record, job, {
          error: {
            code: 'OUTPUT_INVALID',
            message: error instanceof Error ? error.message : '输出不是有效 JSON。',
            retryable: true,
            failedStage: 'designing',
          },
        });
      }
      let merged: PageSpec;
      try {
        merged = mergeRevision(baseSpec, sceneIds, raw);
      } catch (error) {
        return finishJob(record, job, {
          error: {
            code: 'OUTPUT_INVALID',
            message: error instanceof Error ? error.message : '局部修改无法合并。',
            retryable: true,
            failedStage: 'designing',
          },
        });
      }
      setStage(record, 'validating', 'designing');
      const required = new Set(baseSpec.coverage.map((entry) => entry.point));
      const checked = validateOutput({ page: merged }, brief, {
        allowedLinks,
        texts,
        images,
        requiredPoints: required,
        previous: baseSpec,
      });
      if (!checked.page) return finishJob(record, job, { error: issueError(checked.issues, 'designing') });
      const page = checked.page;
      // 未选中的场景、内容、数据与图片保持锁定：仅允许替换指定场景与新增被引用内容。
      if (sceneIds.length) {
        const lockedContent = new Set<string>(baseSpec.ending?.quote ? [baseSpec.ending.quote] : []);
        const lockedInteractions = new Set<string>();
        for (const scene of baseSpec.scenes) {
          if (sceneIds.includes(scene.id)) continue;
          const nextScene = page.scenes.find((item) => item.id === scene.id);
          if (!nextScene || JSON.stringify(nextScene) !== JSON.stringify(scene)) {
            return finishJob(record, job, {
              error: {
                code: 'LOCK_VIOLATION',
                message: `局部修改改动了未选中的场景「${scene.name}」，已保留上一版本。`,
                sceneId: scene.id,
                retryable: true,
              },
            });
          }
          walkNodes(scene.layout, ({ node }) => {
            if (node.type === 'control') lockedInteractions.add(node.interaction);
            if (node.id) {
              for (const interaction of [...(baseSpec.interactions ?? []), ...(page.interactions ?? [])]) {
                if (
                  ('target' in interaction && interaction.target === node.id) ||
                  interaction.bindings.some((binding) => binding.target === node.id)
                ) {
                  lockedInteractions.add(interaction.id);
                }
              }
            }
            if (node.type === 'list')
              for (const entry of node.items) if (entry.content) lockedContent.add(entry.content);
            if ('content' in node && typeof node.content === 'string') lockedContent.add(node.content);
          });
        }
        for (const contentId of lockedContent) {
          const before = baseSpec.content.find((item) => item.id === contentId);
          const after = page.content.find((item) => item.id === contentId);
          if (before && JSON.stringify(before) !== JSON.stringify(after)) {
            return finishJob(record, job, {
              error: {
                code: 'LOCK_VIOLATION',
                message: `局部修改改动了未选中场景使用的文案或数据 ${contentId}，已保留上一版本。`,
                retryable: true,
              },
            });
          }
        }
        for (const interactionId of lockedInteractions) {
          const before = (baseSpec.interactions ?? []).find((item) => item.id === interactionId);
          const after = (page.interactions ?? []).find((item) => item.id === interactionId);
          if (JSON.stringify(before) !== JSON.stringify(after)) {
            return finishJob(record, job, {
              error: {
                code: 'LOCK_VIOLATION',
                message: `局部修改改动了未选中场景使用的交互 ${interactionId}，已保留上一版本。`,
                retryable: true,
              },
            });
          }
        }
        const lockedAssets = new Set<string>();
        for (const contentId of lockedContent) {
          const item = baseSpec.content.find((entry) => entry.id === contentId);
          if (item?.kind === 'image') lockedAssets.add(item.asset);
        }
        for (const assetId of lockedAssets) {
          const before = baseSpec.assets.find((item) => item.id === assetId);
          const after = page.assets.find((item) => item.id === assetId);
          if (before && JSON.stringify(before) !== JSON.stringify(after)) {
            return finishJob(record, job, {
              error: {
                code: 'LOCK_VIOLATION',
                message: `局部修改改动了未选中场景使用的图片 ${assetId}，已保留上一版本。`,
                retryable: true,
              },
            });
          }
        }
      }
      await deliver(record, job, page);
    } catch (error) {
      if (job.controller.signal.aborted) return finishJob(record, job, { cancelled: true });
      finishJob(record, job, {
        error: {
          code: error instanceof AgentServiceError ? error.code : 'REVISE_FAILED',
          message: error instanceof Error ? error.message : '局部修改失败。',
          retryable: true,
          failedStage: record.stage === 'preparing_assets' ? 'preparing_assets' : 'designing',
        },
      });
    }
  }
  function stopById(id: string) {
    for (const job of jobs.values()) {
      if (job.exportId !== id) continue;
      job.controller.abort();
      jobs.delete(job.id);
    }
  }
  function close() {
    for (const job of jobs.values()) job.controller.abort();
    jobs.clear();
  }
  return { startJob, stop, stopById, close };
}
