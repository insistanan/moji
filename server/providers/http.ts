import { webUrl } from '../../shared/urls.ts';

export class ProviderHttpError extends Error {}

export async function request(
  url: string,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  payload: FormData | Record<string, unknown> | undefined,
  signal: AbortSignal
): Promise<unknown> {
  const form = payload instanceof FormData;
  const response = await fetch(url, {
    method,
    signal,
    redirect: 'error',
    headers: { ...headers, ...(payload && !form && { 'Content-Type': 'application/json' }) },
    body: form ? payload : JSON.stringify(payload),
  });
  if (!response.ok) {
    await response.body?.cancel();
    const hint = [401, 403].includes(response.status) ? '请检查密钥与账户权限' : '请检查接口地址、参数和服务状态';
    throw new ProviderHttpError(`服务返回 HTTP ${response.status}，${hint}`);
  }
  return response.json();
}
export function isWebUrl(value: string) {
  return !!webUrl(value);
}
