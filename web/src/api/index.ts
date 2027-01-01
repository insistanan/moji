import type { ApprovalKind, Settings } from '@shared/settings/channels.ts';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { SendResult } from '@shared/chat/events.ts';
import type { ToolAccess } from '@shared/chat/tools.ts';
import type { ApprovalRequest, MessageAction, SendRequest } from '@shared/chat/requests.ts';
import type { Credentials, SettingsEdit } from '@shared/settings/schema.ts';
import type {
  CompiledRequest,
  ConfirmRequest,
  ExportRecord,
  ExportSummary,
  PatchRequest,
  PrepareRequest,
  ReproposeRequest,
  RestoreRequest,
  ReviseRequest,
} from '@shared/export/protocol.ts';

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
  exportPrepare: (input: PrepareRequest, signal?: AbortSignal) => request<ExportSummary>('exports/prepare', input, signal),
  exportRecord: (id: string) => request<{ record: ExportRecord }>(`exports/${encodeURIComponent(id)}`),
  exportSession: (session: string) => request<ExportSummary[]>(`exports/session/${encodeURIComponent(session)}`),
  exportConfirm: (id: string, input: ConfirmRequest, signal?: AbortSignal) =>
    request<{ record: ExportSummary; duplicate: boolean }>(`exports/${encodeURIComponent(id)}/confirm`, input, signal),
  exportRevise: (id: string, input: ReviseRequest) => request<ExportSummary>(`exports/${encodeURIComponent(id)}/revise`, input),
  exportPatch: (id: string, input: PatchRequest) => request<ExportSummary>(`exports/${encodeURIComponent(id)}/patch`, input),
  exportRepropose: (id: string, input: ReproposeRequest, signal?: AbortSignal) =>
    request<ExportSummary>(`exports/${encodeURIComponent(id)}/repropose`, input, signal),
  exportCancel: (id: string) => request<ExportSummary>(`exports/${encodeURIComponent(id)}/cancel`, {}),
  exportRestore: (id: string, input: RestoreRequest) => request<ExportSummary>(`exports/${encodeURIComponent(id)}/restore`, input),
  exportCompiled: (id: string, input: CompiledRequest) => request<ExportSummary>(`exports/${encodeURIComponent(id)}/compiled`, input),
  exportClientError: (id: string, input: { version: number; message: string }) =>
    request<ExportSummary>(`exports/${encodeURIComponent(id)}/client-error`, input),
  exportRemove: (id: string) => request<{ ok: true }>(`exports/${encodeURIComponent(id)}/remove`, {}),
  exportEvents: (session: string) => new EventSource(`/api/exports/events/${encodeURIComponent(session)}`),
  exportAsset: (id: string, version: number, asset: string) =>
    `/api/exports/${encodeURIComponent(id)}/assets/${version}/${encodeURIComponent(asset)}`,
};
