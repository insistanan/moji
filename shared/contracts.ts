export const providers = {
  tavily: { name: 'Tavily', url: 'https://api.tavily.com', read: true },
  deepseek: { name: 'DeepSeek', url: 'https://api.deepseek.com', read: true },
  exa: { name: 'Exa', url: 'https://api.exa.ai', read: true },
  brave: { name: 'Brave Search', url: 'https://api.search.brave.com', read: false },
  searxng: { name: 'SearXNG', url: '', read: false },
} as const;
export type Provider = keyof typeof providers;
export type Kind = 'chat' | 'search' | 'image';
export const protocols = { chat: 'Chat Completions', messages: 'Messages', responses: 'Responses', gemini: 'Gemini' };
export type Protocol = keyof typeof protocols;
export type Channel = { id: string; name: string; url: string; provider: Provider };
export type ApprovalKind = 'search' | 'image';
export type ToolKind = ApprovalKind | 'export';
export type ToolAccess = Partial<Record<ApprovalKind, boolean>>;
export function toolKind(name: string): ToolKind {
  if (name === 'web_search' || name === 'web_read') return 'search';
  if (name === 'image_generate' || name === 'image_edit') return 'image';
  if (name === 'export_html') return 'export';
  throw new Error(`未知工具：${name}`);
}
export function isApprovalKind(kind: ToolKind): kind is ApprovalKind {
  return kind === 'search' || kind === 'image';
}
export type ChatChannel = { id: string; name: string; url: string; protocol: Protocol; models: string[] };
export type ChatChoice = { channelId: string; model: string };
export interface Settings {
  autoApprove: Record<ApprovalKind, boolean>;
  chatChannels: ChatChannel[];
  chat?: ChatChoice;
  image?: { url: string; model: string };
  channels: Channel[];
  searchId?: string;
  readId?: string;
}
export type Conversation = {
  id: string;
  title: string | null;
  sentAt: number;
  status: 'idle' | 'running' | 'waiting';
  forked: boolean;
  runId?: string;
};
export type Source = { title: string; url: string; snippet?: string; publishedAt?: string };
export const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const maxImageBytes = 10 * 1024 * 1024;
export const maxImages = 6;
export const imageId = /^[a-f0-9]{64}\.(png|jpg|webp|gif)$/;
export const imageSrc = (id: string) => `/api/images/${id}`;
export type WebImage = { src: string; alt: string; source?: string; thumbnail?: string };
export type UserMessage = {
  type: 'user'; text: string; images: string[]; messageId?: string;
  documents?: import('./documents.ts').DocumentHandle[];
  locations?: import('./documents.ts').DocumentLocation[];
};
export function messageLabel(message: Pick<UserMessage, 'text' | 'images'>) {
  return message.text || `图片 · ${message.images.length} 张`;
}
export type Reading = { title: string; url: string; content: string; truncated: boolean; node: string };
export type Part = { readings?: Reading[]; messageId?: string; createdAt?: number } & (
  | UserMessage
  | { type: 'error'; text: string }
  | { type: 'assistant'; text: string; searchStep?: boolean }
  | { type: 'sources'; items: Source[]; query?: string; images?: WebImage[] }
  | { type: 'image'; src: string; alt: string }
  | { type: 'export'; card: import('./export/protocol.ts').ExportCard });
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

export function needsSetup(tool: string, settings: Settings): ApprovalKind | undefined {
  if (tool === 'web_search' && !settings.searchId) return 'search';
  if (tool === 'web_read' && !settings.readId) return 'search';
  if (tool.startsWith('image_') && !settings.image) return 'image';
}
