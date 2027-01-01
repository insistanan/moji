import { randomUUID } from 'node:crypto';
import { AgentServiceError } from '@agent/errors.ts';
import { mimeForExt } from '@agent/host.ts';
import { messageLabel } from '@shared/chat/messages.ts';
import { needsSetup, toolKind } from '@shared/chat/tools.ts';
import type { ApprovalKind } from '@shared/settings/channels.ts';
import type { SendResult } from '@shared/chat/events.ts';
import type { ApprovalRequest, MessageAction, SendRequest } from '@shared/chat/requests.ts';
import { blobs, type Service } from '../agent.ts';
import { connections, selectedChat } from '../config.ts';
import type { Conversations } from './conversations.ts';
import type { MessageState } from './messageState.ts';
import { beforeAttachments } from './documents.ts';
import { userContent } from './parts.ts';

const titleOf = (text: string) => Array.from(text.trim().replace(/\s+/g, ' ')).slice(0, 32).join('');
export function createChatActions(service: Service, messages: MessageState, conversations: Conversations) {
  const changing = new Set<string>();
  function assertIdle(id: string) {
    if (changing.has(id)) throw new AgentServiceError('SESSION_BUSY', '对话正在更新，请稍后再试。', 409);
  }
  async function change<T>(id: string, action: () => Promise<T>) {
    assertIdle(id);
    changing.add(id);
    try {
      return await action();
    } finally {
      changing.delete(id);
    }
  }

  function message(id: string, input: MessageAction) {
    return change(id, async () => {
      const state = await service.getSessionState(id);
      const leaf = state.session.activeLeafId;
      if (input.action !== 'fork' && (state.activeRunId || state.pendingApproval)) {
        throw new AgentServiceError('SESSION_BUSY', '请先停止当前回复，再操作消息。', 409);
      }
      if (input.action === 'undo') {
        const previous = messages.undoTarget(id, input.token, leaf);
        if (!previous) throw new AgentServiceError('UNDO_EXPIRED', '对话已更新或撤销时间已过。', 409);
        await service.switchBranch(id, previous);
        messages.forget(id, input.token);
        return { id };
      }
      const message = state.activeBranch.find((m) => m.id === input.messageId && m.role === 'user' && !m.reference);
      if (!message) throw new AgentServiceError('MESSAGE_MISSING', '这条消息已不在当前对话中，请刷新后重试。', 409);
      if (input.action === 'fork') {
        const base = titleOf(messageLabel(userContent(message)));
        const titles = new Set(
          conversations
            .list()
            .filter((item) => item.forked)
            .map((item) => item.title)
        );
        let title = base;
        for (let n = 2; titles.has(title); n++) title = `${base} · ${n}`;
        const { session } = await service.forkSession(id, {
          id: `fork-${randomUUID()}`,
          title,
          kind: 'standalone',
          leafMessageId: message.id,
        });
        messages.documents.remember(session.id, (await service.getSessionState(session.id)).activeBranch);
        return { id: session.id };
      }
      if (leaf !== input.leafId)
        throw new AgentServiceError('STALE_BRANCH', '对话已更新，请重新选择要撤回的消息。', 409);
      const target = beforeAttachments(state.activeBranch, message);
      const rollback = messages.prepare(id, input.token, leaf, message, target);
      try {
        await service.switchBranch(id, target);
      } catch (error) {
        rollback();
        throw error;
      }
      return { id };
    });
  }

  function setAccess(id: string, tool: ApprovalKind, enabled: boolean) {
    if (conversations.leaf(id) === undefined) throw new AgentServiceError('SESSION_MISSING', '未找到此对话。', 404);
    if (enabled && needsSetup(tool === 'image' ? 'image_generate' : 'web_search', connections())) {
      throw new AgentServiceError('SETUP_REQUIRED', '请先配置对应服务。', 409);
    }
    assertIdle(id);
    messages.grant(id, { [tool]: enabled });
    return messages.access(id);
  }

  async function send({ id, leafId, text: question, access, images, documents, chat: choice }: SendRequest): Promise<SendResult> {
    const chat = selectedChat(choice);
    const references = messages.documents.references(documents);
    const text = question || (references.length ? '请阅读附件。' : '');
    const attachments = images.map((blobId) => {
      const mimeType = mimeForExt(blobId.split('.')[1]);
      if (!mimeType || !blobs.has(blobId)) throw new AgentServiceError('IMAGE_MISSING', '未找到图片，请重新添加。');
      return { blobId, mimeType };
    });
    const context = images.length
      ? `本轮上传图片的 imageId（按顺序，仅供改图工具使用）：${images.join('、')}`
      : undefined;
    const title = titleOf(messageLabel({ text, images }));
    const sessionId = id ?? (await service.createSession(title)).id;
    return change(sessionId, async () => {
      if (id && (leafId === undefined || conversations.leaf(id) !== leafId)) {
        throw new AgentServiceError('STALE_BRANCH', '对话已更新，请确认当前内容后再发送。', 409);
      }
      if (id && leafId === null) await service.updateSession(id, { title });
      if (!id && access && Object.keys(access).length) messages.grant(sessionId, access);
      const run = await service.startRun(sessionId, {
        input: text,
        references,
        attachments,
        context,
        modelKey: chat.channelId,
        model: chat.model,
        contextWindow: 200000,
        reasoningEffort: 'high',
      });
      run.completion.catch((error) => console.error('对话运行异常', error));
      return { id: sessionId, run: run.runId, access: messages.access(sessionId) };
    });
  }

  async function approve({ runId, toolCallId, allow }: ApprovalRequest) {
    const { run, pendingApproval } = await service.getRunState(runId);
    if (!pendingApproval || pendingApproval.toolCallId !== toolCallId) {
      throw new AgentServiceError('APPROVAL_CHANGED', '这项请求已处理或已过期。', 409);
    }
    if (pendingApproval.toolName === 'read') throw new AgentServiceError('READ_ONLY', '附件阅读无需单独授权。', 409);
    const tool = toolKind(pendingApproval.toolName);
    if (tool !== 'search' && tool !== 'image') throw new AgentServiceError('READ_ONLY', '这项操作不需要单独授权。', 409);
    if (allow && needsSetup(pendingApproval.toolName, connections())) {
      throw new AgentServiceError('SETUP_REQUIRED', '请先配置对应服务。', 409);
    }
    await change(run.sessionId, async () => {
      if (!allow)
        return service.approveTool(runId, toolCallId, {
          decision: 'deny',
          feedback: tool === 'image' ? '本轮不要再生成或编辑图片。' : '本轮不要再搜索或读取网页。',
        });
      // 仅在内核确认本次请求获批后开启，超时、取消和重复提交均不授权。
      let approved = false;
      let saveError: unknown;
      const unsubscribe = service.events.on('tool_approval_resolved', (event) => {
        if (event.runId !== runId || event.toolCallId !== toolCallId || event.decision !== 'approved') return;
        approved = true;
        try {
          messages.grant(run.sessionId, { [tool]: true });
        } catch (error) {
          saveError = error;
        }
      });
      try {
        await service.approveTool(runId, toolCallId, true);
      } finally {
        unsubscribe();
      }
      if (saveError) throw saveError;
      if (!approved) throw new AgentServiceError('APPROVAL_EXPIRED', '请求已过期，未开启自动通过。', 409);
    });
    return messages.access(run.sessionId);
  }
  return { message, send, setAccess, approve };
}
