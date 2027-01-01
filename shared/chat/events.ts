import type { Conversation, Part } from './messages.ts';
import type { ToolAccess } from './tools.ts';

export type Approval = {
  runId: string;
  toolCallId: string;
  toolName: string;
  summary: string;
  sourceImage?: { src: string; alt: string };
};
export type Recovery = { token: string; expiresAt: number };
export type Page = {
  id: string;
  access: ToolAccess;
  parts: Part[];
  run: string | null;
  text: string;
  tool?: string;
  leafId?: string | null;
  recovery?: Recovery;
  pending: Approval | null;
  error?: string;
};
export type PageEvent = { page: Page } | { delta: string } | { error: string };
export type HistoryEvent = { items: Conversation[] } | { item: Conversation } | { removed: string };
export type SendResult = { id: string; run: string; access: ToolAccess };
