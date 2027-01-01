/** 宿主处理对话分支、媒体和模型地址时使用的辅助接口，不装配 Agent 服务。 */
export { normalizeProtocolBaseURL } from './model/url-utils.ts';
export { buildPathToMessage } from './runtime/context/branch-navigation.ts';
export { validateImageBytes } from './runtime/context/model-images.ts';
export { mimeForExt } from './storage/media-codec.ts';
export type { BlobStore } from './storage/blob-store.ts';
export type { InternalMessage, SessionState } from '#agent/protocol/types.ts';
