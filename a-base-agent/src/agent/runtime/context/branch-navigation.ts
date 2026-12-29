/**
 * 消息树分支导航纯函数：路径回溯、安全落点校验与离开分支消息收集。
 */
import type { InternalMessage } from '#agent/protocol/types.ts';
import { projectModelHistory, trackPendingToolCalls } from './context-window.ts';

type BranchTargetValidation =
  | { ok: true; path: InternalMessage[] }
  | { ok: false; code: 'BRANCH_TARGET_NOT_FOUND' | 'INVALID_BRANCH_TARGET'; message: string; status: number };

/** 从全量消息中回溯根到 leafId 的因果路径；leafId 为 null 返回空路径，不存在返回 null。 */
export function buildPathToMessage(
  messages: readonly InternalMessage[],
  leafId: string | null
): InternalMessage[] | null {
  if (leafId === null) {
    return [];
  }
  const byId = new Map<string, InternalMessage>();
  for (const message of messages) {
    byId.set(message.id, message);
  }
  const path: InternalMessage[] = [];
  const visited = new Set<string>();
  let cursor: string | null = leafId;
  while (cursor !== null) {
    if (visited.has(cursor)) {
      return null;
    }
    const node = byId.get(cursor);
    if (!node) {
      return null;
    }
    visited.add(cursor);
    path.push(node);
    cursor = node.parentId;
  }
  path.reverse();
  return path;
}

/** 收集路径上未闭合的 tool_call id（按模型投影口径，忽略已失败/取消的尝试）。 */
function findUnclosedToolCallIds(path: readonly InternalMessage[]): string[] {
  const projected = projectModelHistory([...path]);
  const pending = new Set<string>();
  for (const message of projected) {
    trackPendingToolCalls(message, pending);
  }
  return [...pending];
}

/** 校验目标节点是否可作为合法活动叶子：节点必须存在，且不能停留在未闭合工具调用上。 */
export function validateBranchTarget(
  allMessages: readonly InternalMessage[],
  leafId: string | null
): BranchTargetValidation {
  if (leafId === null) {
    return { ok: true, path: [] };
  }
  const path = buildPathToMessage(allMessages, leafId);
  if (!path) {
    return {
      ok: false,
      code: 'BRANCH_TARGET_NOT_FOUND',
      message: `目标分支节点不存在：${leafId}`,
      status: 404,
    };
  }
  if (findUnclosedToolCallIds(path).length > 0) {
    return {
      ok: false,
      code: 'INVALID_BRANCH_TARGET',
      message: '不能停留在尚未返回结果的工具调用节点上，请选择对应的工具结果或回复节点',
      status: 400,
    };
  }
  return { ok: true, path };
}

/**
 * 收集离开 oldLeafId、转向 targetLeafId 时被放弃的旧分支消息（不含公共祖先）。
 * 若目标本身是旧分支的后代或同一节点，则没有被放弃的消息。
 */
export function collectAbandonedBranchMessages(
  allMessages: readonly InternalMessage[],
  oldLeafId: string | null,
  targetLeafId: string | null
): { commonAncestorId: string | null; abandoned: InternalMessage[] } {
  if (!oldLeafId || oldLeafId === targetLeafId) {
    return { commonAncestorId: oldLeafId, abandoned: [] };
  }
  const oldPath = buildPathToMessage(allMessages, oldLeafId);
  const targetPath = buildPathToMessage(allMessages, targetLeafId);
  if (!oldPath || !targetPath) {
    return { commonAncestorId: null, abandoned: [] };
  }
  let commonLen = 0;
  while (
    commonLen < oldPath.length &&
    commonLen < targetPath.length &&
    oldPath[commonLen]!.id === targetPath[commonLen]!.id
  ) {
    commonLen++;
  }
  const commonAncestorId = commonLen > 0 ? oldPath[commonLen - 1]!.id : null;
  const abandoned = projectModelHistory(oldPath.slice(commonLen));
  return { commonAncestorId, abandoned };
}

/**
 * 为运行中快照分叉回退到最近的安全前缀：截掉尾部尚未闭合的工具调用消息，
 * 确保分叉出的子会话立即可向任意模型协议族继续对话。
 */
export function trimToSafeBranchPrefix(path: readonly InternalMessage[]): InternalMessage[] {
  const safe = [...path];
  while (safe.length > 0 && findUnclosedToolCallIds(safe).length > 0) {
    safe.pop();
  }
  return safe;
}
