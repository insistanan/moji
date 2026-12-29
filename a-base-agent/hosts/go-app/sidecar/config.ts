import { existsSync, readFileSync } from 'node:fs';

const tokenFile = new URL('../.callback-token', import.meta.url);
export const HOST_CALLBACK_URL = (process.env.HOST_CALLBACK_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
export const HOST_CALLBACK_TOKEN =
  process.env.HOST_CALLBACK_TOKEN?.trim() || (existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '');
export const SIDECAR_HOST = process.env.AGENT_SIDECAR_HOST ?? '127.0.0.1';
export const SIDECAR_PORT = Number(process.env.AGENT_SIDECAR_PORT ?? process.env.PORT ?? 3000);

export function envInt(name: string): number | undefined;
export function envInt(name: string, fallback: number): number;
export function envInt(name: string, fallback?: number): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 2_147_483_647) {
    throw new Error(`${name} 必须为 0 或合法的正整数`);
  }
  return parsed;
}
