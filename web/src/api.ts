import type { ApprovalKind, ChatChoice, SendResult, Settings, ToolAccess } from '../../shared/contracts.ts';
import type { ApprovalRequest, Credentials, MessageAction, SendRequest, SettingsEdit } from '../../shared/requests.ts';

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function describe(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const options: RequestInit = { signal };
  if (body) {
    options.method = 'POST';
    if (body instanceof File) options.body = body;
    else {
      options.headers = { 'Content-Type': 'application/json' };
      options.body = JSON.stringify(body);
    }
  }
  const response = await fetch(`/api/${path}`, options);
  if (!response.headers.get('content-type')?.includes('application/json'))
    throw new Error(`服务响应异常 (${response.status})`);
  const data = await response.json();
  if (!response.ok) throw new ApiError(response.status, data.error ?? `请求失败 (${response.status})`);
  return data;
}

const draft = (id: string) => `drafts/${encodeURIComponent(id)}`;
export const api = {
  settings: () => request<Settings>('settings'),
  saveSettings: (edit: SettingsEdit) => request<Settings>('settings', edit),
  models: (credentials: Credentials, signal: AbortSignal) => request<string[]>('models', credentials, signal),
  upload: (file: File) => request<{ blobId: string }>('images', file),
  title: (chat: ChatChoice, text: string, signal: AbortSignal) =>
    request<{ title: string }>('export/title', { chat, text }, signal),
  send: (input: SendRequest) => request<SendResult>('send', input),
  stop: (run: string) => request<{ ok: true }>('stop', { run }),
  approve: (input: ApprovalRequest) => request<ToolAccess>('approval', input),
  access: (id: string, tool: ApprovalKind, enabled: boolean) =>
    request<ToolAccess>(`${draft(id)}/access`, { tool, enabled }),
  message: (id: string, input: MessageAction) => request<{ id: string }>(`${draft(id)}/message`, input),
  history: () => new EventSource('/api/drafts/events'),
  page: (id: string) => new EventSource(`/api/${draft(id)}/events`),
};
