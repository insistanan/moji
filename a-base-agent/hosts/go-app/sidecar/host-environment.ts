import { fetchHostCallback } from './callback.ts';

export interface HostEnvironment {
  os: string;
  arch: string;
  defaultShell: string;
  workspaceDir: string;
  webOnly?: boolean;
}

export async function hostEnvironment(sessionId: string, runId: string) {
  const params = new URLSearchParams({ sessionId, runId });
  const res = await fetchHostCallback(`/internal/host-info?${params}`, AbortSignal.timeout(5000));
  if (!res.ok) {
    throw new Error(res.error);
  }
  return res.data as unknown as HostEnvironment;
}
