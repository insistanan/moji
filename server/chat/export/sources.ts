import { createHash } from 'node:crypto';
import type { InternalMessage } from '@agent/host.ts';
import { AgentServiceError } from '@agent/errors.ts';
import { imageId as IMAGE_ID } from '@shared/media/images.ts';
import { webUrl } from '@shared/urls.ts';
import type { ExportScope, PublicSource, SourceItem, SourceSet } from '@shared/export/protocol.ts';
import {
  describeResource,
  materialClues,
  resourceFromMarkdown,
  scanMarkdown,
  type VisualResource,
} from '@shared/visual/resource.ts';
const MAX_ITEMS = 300;
const MAX_TOTAL = 360000;
const SEGMENT = 1500;
const BLOCK_LIMIT = 12000;

export function shortHash(value: string, length = 16) {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

function cleanText(text: string) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .trim();
}

// 长文本按自然段切成不超过 SEGMENT 的片段，保留阅读顺序，便于精确引用与裁剪。
function splitSegments(text: string) {
  const segments: string[] = [];
  for (const raw of text.split(/\n{2,}/)) {
    const paragraph = raw.trim();
    if (!paragraph) continue;
    if (paragraph.length <= SEGMENT) {
      segments.push(paragraph);
      continue;
    }
    let cursor = 0;
    while (cursor < paragraph.length) {
      let end = Math.min(paragraph.length, cursor + SEGMENT);
      if (end < paragraph.length) {
        const slice = paragraph.slice(cursor, end);
        const cut = Math.max(
          slice.lastIndexOf('。'),
          slice.lastIndexOf('\n'),
          slice.lastIndexOf('. '),
          slice.lastIndexOf('；')
        );
        if (cut > SEGMENT * 0.5) end = cursor + cut + 1;
      }
      segments.push(paragraph.slice(cursor, end).trim());
      cursor = end;
    }
  }
  return segments.filter(Boolean);
}

function excerptOf(text: string, limit = 220) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function credentialsLike(text: string) {
  return /\b(?:sk|pk|ghp|gho|glpat|xox[baprs])-[A-Za-z0-9_-]{12,}\b|Bearer\s+[A-Za-z0-9._-]{16,}|-----BEGIN [A-Z ]+PRIVATE KEY-----/.test(
    text
  );
}

// 只纳入截至锚点之前已提交的内容；触发导出请求的指令与正在流式生成的草稿不在候选内。
export function committedBranch(state: {
  activeBranch: InternalMessage[];
  activeRunId: string | null;
}): InternalMessage[] {
  const branch = state.activeBranch;
  const runId = state.activeRunId;
  if (!runId) return branch;
  // 本轮运行已提交了用户指令或助手消息：只保留本轮第一条消息之前的内容，不暴露本轮指令、工具记录与流式草稿。
  const firstOfRun = branch.findIndex((m) => m.runId === runId);
  if (firstOfRun >= 0) return branch.slice(0, firstOfRun);
  // 新运行尚未落盘时，不按角色猜测边界，以免误删上轮已提交的提问。
  return branch;
}

type Counter = { t: number; i: number; l: number };

function exportMessages(state: Parameters<typeof committedBranch>[0], scope: ExportScope) {
  const branch = committedBranch(state);
  const eligible = branch.filter(
    (message) =>
      !message.reference && !message.branchSummary && (!message.modelOutcome || message.modelOutcome === 'complete')
  );
  const recentStart = scope.kind === 'recent' ? eligible.filter((m) => m.role === 'user').at(-scope.turns) : undefined;
  return recentStart ? eligible.slice(eligible.indexOf(recentStart)) : eligible;
}

function collectToolOutput(
  message: InternalMessage,
  pushImage: (messageId: string, block: number, blob: string, role: '图片') => void,
  pushLink: (messageId: string, block: number, url: string, title: string) => void
) {
  for (const [blockIndex, block] of message.content.entries()) {
    if (block.type !== 'tool_result' || block.isError) continue;
    const raw = block.content
      .filter((part) => part.type === 'text')
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('');
    if (block.toolName === 'image_generate' || block.toolName === 'image_edit') {
      let data: { imageId?: unknown };
      try {
        data = JSON.parse(raw);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        continue;
      }
      if (typeof data?.imageId === 'string') pushImage(message.id, blockIndex, data.imageId, '图片');
    } else if (block.toolName === 'web_search') {
      let data: { results?: { url?: unknown; title?: unknown }[] };
      try {
        data = JSON.parse(raw);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        continue;
      }
      if (!Array.isArray(data?.results)) continue;
      for (const result of data.results) {
        if (typeof result?.url === 'string') pushLink(message.id, blockIndex, result.url, String(result.title ?? ''));
      }
    }
  }
}

export function buildSourceSet(
  sessionId: string,
  state: { activeBranch: InternalMessage[]; activeRunId: string | null },
  scope: ExportScope
): SourceSet {
  const path = exportMessages(state, scope);
  const selectedImages = new Set(scope.kind === 'selection' ? scope.entries.flatMap((entry) => entry.images) : []);
  const selectedLinks = new Set(scope.kind === 'selection' ? scope.entries.flatMap((entry) => entry.links ?? []) : []);
  const visibleImages = new Map<string, Set<string>>();
  const counters: Counter = { t: 0, i: 0, l: 0 };
  const items: SourceItem[] = [];
  const publicSources: PublicSource[] = [];
  const publicSeen = new Set<string>();
  const selectedIds = scope.kind === 'messages' ? new Set(scope.messageIds) : undefined;
  let totalChars = 0;
  let truncated = false;
  let turn = 0;
  function addItem(item: Omit<SourceItem, 'segment' | 'turn' | 'fingerprint' | 'chars' | 'selectable'>) {
    const chars = item.text?.length ?? 0;
    if (items.length >= MAX_ITEMS || totalChars + chars > MAX_TOTAL) {
      truncated = true;
      return;
    }
    totalChars += chars;
    items.push({
      ...item,
      segment: 0,
      turn,
      chars,
      fingerprint: shortHash(
        [sessionId, item.messageId, item.block, item.kind, item.text ?? item.imageId ?? item.url ?? ''].join('\u0001')
      ),
      selectable: true,
    });
  }

  function pushTextItem(
    target: SourceItem[],
    messageId: string,
    block: number,
    segmentIndex: number,
    title: SourceItem['role'],
    text: string,
    itemTurn: number,
    fingerprintKey: string,
    resource?: VisualResource
  ) {
    const chars = text.length;
    if (target.length >= MAX_ITEMS || totalChars + chars > MAX_TOTAL) {
      truncated = true;
      return false;
    }
    totalChars += chars;
    const visuals = materialClues(text, resource);
    const descriptor = resource ? describeResource(resource) : undefined;
    target.push({
      ref: `t${++counters.t}`,
      kind: 'text',
      role: title === '提问' ? '提问' : '回答',
      title,
      summary: excerptOf(text),
      text,
      ...(visuals.length ? { visuals } : {}),
      ...(descriptor ? { resource: descriptor } : {}),
      messageId,
      block,
      segment: segmentIndex,
      turn: itemTurn,
      fingerprint: shortHash(fingerprintKey),
      chars,
      selectable: true,
    });
    return true;
  }

  function appendText(
    target: SourceItem[],
    messageId: string,
    block: number,
    title: SourceItem['role'],
    text: string,
    itemTurn: number
  ) {
    const selected = scope.kind === 'selection';
    let segmentIndex = 0;
    for (const part of scanMarkdown(text)) {
      const structured = part.kind !== 'prose';
      const label = part.kind === 'table' ? '表格' : '代码块';
      if (structured && part.text.length > BLOCK_LIMIT) {
        throw new AgentServiceError(
          selected ? 'SELECTION_BLOCK_TOO_LARGE' : 'SOURCE_BLOCK_TOO_LARGE',
          `第 ${itemTurn} 轮的${label}有 ${part.text.length} 字，超过单项 ${BLOCK_LIMIT} 字上限，请拆分后再整理。`,
          400
        );
      }
      for (const segment of structured ? [part.text] : splitSegments(part.text)) {
        segmentIndex++;
        const key = selected
          ? [sessionId, structured ? 'selection-block' : 'selection', title, messageId, segmentIndex, segment]
          : [sessionId, messageId, block, segmentIndex, structured ? 'block' : 'text', segment];
        const added = pushTextItem(
          target,
          messageId,
          block,
          segmentIndex,
          title,
          segment,
          itemTurn,
          key.join('\u0001'),
          structured ? resourceFromMarkdown(segment) : undefined
        );
        if (added) continue;
        if (structured || selected) {
          throw new AgentServiceError(
            selected ? 'SELECTION_LIMIT' : 'SOURCE_LIMIT',
            `所选内容超过材料上限，请缩小范围后重试。`,
            400
          );
        }
        return;
      }
    }
  }

  function pushText(messageId: string, block: number, role: '提问' | '回答', text: string) {
    if (scope.kind === 'selection') return;
    const clean = cleanText(text);
    if (!clean || credentialsLike(clean)) return;
    appendText(items, messageId, block, role, clean, turn);
  }

  function pushImage(messageId: string, block: number, blob: string, role: '提问' | '图片') {
    if (!IMAGE_ID.test(blob)) return;
    if (scope.kind === 'selection') {
      if (selectedImages.has(blob)) {
        const owners = visibleImages.get(blob) ?? new Set<string>();
        owners.add(messageId);
        visibleImages.set(blob, owners);
      }
      return;
    }
    const number = items.filter((item) => item.kind === 'image').length + 1;
    addItem({
      ref: `i${++counters.i}`,
      kind: 'image',
      role,
      title: `图 ${number}`,
      summary: role === '提问' ? '用户上传的图片' : '对话中的生成图片',
      imageId: blob,
      messageId,
      block,
    });
  }

  function pushLink(messageId: string, block: number, url: string, title: string) {
    if (credentialsLike(title) || credentialsLike(url)) return;
    const safe = webUrl(url);
    if (!safe) return;
    const href = safe.href;
    if (scope.kind === 'selection' && !selectedLinks.has(href)) return;
    if (href.length > 500 || items.length >= MAX_ITEMS) {
      truncated = true;
      return;
    }
    if (publicSeen.has(href)) return;
    publicSeen.add(href);
    const ref = `l${++counters.l}`;
    const label = title.replace(/\s+/g, ' ').trim().slice(0, 120) || safe.hostname;
    publicSources.push({ title: label.slice(0, 200), url: href, ref });
    addItem({ ref, kind: 'link', role: '来源', title: label, summary: safe.hostname, url: href, messageId, block });
  }

  function collectMessage(message: InternalMessage) {
    const selected = !selectedIds || selectedIds.has(message.id);
    if (message.role === 'user') {
      const uploads = message.content.filter((b) => b.type === 'image');
      const text = message.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      if (!text.trim() && !uploads.length) return;
      turn++;
      if (!selected) return;
      pushText(message.id, 0, '提问', text);
      for (const block of uploads) {
        if (block.type === 'image' && block.blobId) pushImage(message.id, 0, block.blobId, '提问');
      }
      return;
    }
    if (!selected) return;
    if (message.role === 'tool') return collectToolOutput(message, pushImage, pushLink);
    if (message.role !== 'assistant') return;
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type === 'text') pushText(message.id, blockIndex, '回答', block.text);
    }
  }
  for (const message of path) collectMessage(message);
  const last = path.at(-1)?.id ?? null;
  function collectSelection(entries: Extract<ExportScope, { kind: 'selection' }>['entries']): SourceSet {
    if (selectedLinks.size !== publicSeen.size)
      throw new AgentServiceError('SOURCE_CHANGED', '部分网页来源无法使用，请重新选择。', 409);
    const selectionItems: SourceItem[] = [...items];
    totalChars = 0;
    truncated = false;
    counters.t = 0;
    counters.i = 0;
    let selectionTurn = 0;
    const byId = new Map(path.map((message) => [message.id, message]));
    const anchors = new Set(items.map((item) => item.messageId));
    let unmapped = false;
    for (const entry of entries) {
      if (selectionItems.length >= MAX_ITEMS) {
        truncated = true;
        break;
      }
      selectionTurn++;
      const original = entry.messageId ? byId.get(entry.messageId) : undefined;
      if (entry.messageId && !original) {
        throw new AgentServiceError('SOURCE_CHANGED', '选段已不在当前分支，请重新选择。', 409);
      }
      if (original) anchors.add(original.id);
      else unmapped = true;
      if (!last) throw new AgentServiceError('NO_MATERIAL', '当前分支没有已提交的材料。', 409);
      const messageId = original?.id ?? last;
      const clean = cleanText(entry.text);
      if (credentialsLike(clean))
        throw new AgentServiceError('SENSITIVE_SELECTION', '选段疑似包含凭据，请移除后再试。', 400);
      if (clean) appendText(selectionItems, messageId, 0, entry.role, clean, selectionTurn);
      for (const blob of entry.images) {
        const owners = visibleImages.get(blob);
        if (!owners?.size)
          throw new AgentServiceError('IMAGE_NOT_AVAILABLE', '所选图片不在当前分支，请重新选择。', 409);
        if (original && !owners.has(original.id)) unmapped = true;
        if (selectionItems.length >= MAX_ITEMS) {
          truncated = true;
          break;
        }
        selectionItems.push({
          ref: `i${++counters.i}`,
          kind: 'image',
          role: '图片',
          title: `图 ${selectionItems.filter((item) => item.kind === 'image').length + 1}`,
          summary: '选中的图片',
          imageId: blob,
          messageId,
          block: 0,
          segment: 0,
          turn: selectionTurn,
          fingerprint: shortHash([sessionId, 'selection-image', blob, messageId].join('\u0001')),
          chars: 0,
          selectable: true,
        });
      }
    }
    if (truncated) throw new AgentServiceError('SELECTION_LIMIT', '选段过长，请减少内容后再试。', 400);
    return {
      id: `s-${shortHash(sessionId + JSON.stringify(entries)).slice(0, 10)}`,
      sessionId,
      anchorMessageId: unmapped ? last : (path.findLast((message) => anchors.has(message.id))?.id ?? last),
      scope: 'selection',
      fingerprint: shortHash(JSON.stringify(selectionItems.map((item) => [item.ref, item.fingerprint])), 32),
      items: selectionItems,
      totalChars: selectionItems.reduce((sum, item) => sum + item.chars, 0),
      truncated: truncated || undefined,
      publicSources,
    };
  }
  if (scope.kind === 'selection') return collectSelection(scope.entries);

  const usedRefs = new Set(items.map((item) => item.ref));
  const anchor = selectedIds ? (path.findLast((m) => selectedIds.has(m.id))?.id ?? null) : last;
  return {
    id: `s-${shortHash(sessionId + JSON.stringify(items.map((item) => [item.ref, item.fingerprint]))).slice(0, 10)}`,
    sessionId,
    anchorMessageId: anchor,
    scope: scope.kind,
    fingerprint: shortHash(JSON.stringify(items.map((item) => [item.ref, item.fingerprint])), 32),
    items: items,
    totalChars: items.reduce((sum, item) => sum + item.chars, 0),
    truncated: truncated || undefined,
    note: truncated ? '内容较长，仅整理了可覆盖的部分。' : undefined,
    publicSources: publicSources.filter((source) => !source.ref || usedRefs.has(source.ref)),
  };
}
