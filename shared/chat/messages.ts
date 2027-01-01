import type { DocumentHandle, DocumentLocation } from '../documents.ts';
import type { ExportCard } from '../export/protocol.ts';
import type { WebImage } from '../media/images.ts';

export type Conversation = {
  id: string;
  title: string | null;
  sentAt: number;
  status: 'idle' | 'running' | 'waiting';
  forked: boolean;
  runId?: string;
};
export type Source = { title: string; url: string; snippet?: string; publishedAt?: string };
export type Reading = { title: string; url: string; content: string; truncated: boolean; node: string };

export type UserMessage = {
  type: 'user';
  text: string;
  images: string[];
  messageId?: string;
  documents?: DocumentHandle[];
  locations?: DocumentLocation[];
};
export function messageLabel(message: Pick<UserMessage, 'text' | 'images'>) {
  return message.text || `图片 · ${message.images.length} 张`;
}

export type Part = { readings?: Reading[]; messageId?: string; createdAt?: number } & (
  | UserMessage
  | { type: 'error'; text: string }
  | { type: 'assistant'; text: string; searchStep?: boolean }
  | { type: 'sources'; items: Source[]; query?: string; images?: WebImage[] }
  | { type: 'image'; src: string; alt: string }
  | { type: 'export'; card: ExportCard }
);
