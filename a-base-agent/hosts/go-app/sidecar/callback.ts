import { HOST_CALLBACK_TOKEN, HOST_CALLBACK_URL } from './config.ts';
import type { ToolContext, ToolResultHelpers } from '#agent/index.ts';

type HostToolResult = { ok: true; data: Record<string, unknown> } | { ok: false; error: string };

async function requestHost(
  method: 'GET' | 'POST',
  path: string,
  payload: Record<string, unknown> | undefined,
  signal?: AbortSignal
): Promise<HostToolResult> {
  let response: Response;
  try {
    const headers: Record<string, string> = {};
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (HOST_CALLBACK_TOKEN) {
      headers.Authorization = `Bearer ${HOST_CALLBACK_TOKEN}`;
    }
    response = await fetch(`${HOST_CALLBACK_URL}${path}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      signal,
    });
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    return {
      ok: false,
      error: `无法连接宿主回调：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return parseHostResponse(response, await response.text(), path);
}

export function fetchHostCallback(path: string, signal?: AbortSignal): Promise<HostToolResult> {
  return requestHost('GET', path, undefined, signal);
}

export function callHostTool(
  path: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal
): Promise<HostToolResult> {
  return requestHost('POST', path, payload, signal);
}

function parseHostResponse(response: Response, rawText: string, path: string): HostToolResult {
  const invalidResponse = response.ok
    ? `宿主回调返回无效 JSON 对象：${path}`
    : rawText || `宿主返回 HTTP ${response.status}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: invalidResponse };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: invalidResponse };
  }
  if (!response.ok) {
    const message = 'error' in parsed && typeof parsed.error === 'string' ? parsed.error : '';
    return { ok: false, error: message || invalidResponse };
  }
  return { ok: true, data: parsed as Record<string, unknown> };
}

export function forwardToolResult(res: HostToolResult, ctx: ToolContext & { result: ToolResultHelpers }) {
  return res.ok ? ctx.result.json(res.data) : ctx.result.error(res.error);
}
