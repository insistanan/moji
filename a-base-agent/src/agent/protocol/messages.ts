/**
 * 消息树节点、内容块、工具调用与结果块、附件，以及随内容块回放的供应商签名。
 */
import type { ProtocolFamily } from './model-config.ts';
import type { ReferenceMetadata } from './reference.ts';
import type { ContextMeasurement, TokenUsage } from './usage.ts';

/**
 * 供应商专有的不透明元数据（如思考签名、加密推理内容），只用于同协议回放。
 * 跨协议族回放时从模型请求副本中移除不兼容的签名，保留原始消息。
 */
export interface BlockOpaqueMeta {
  /** 产生该元数据的协议族。 */
  protocol: ProtocolFamily;
  /** 思考签名：Anthropic 的 thinking signature，或 Gemini 的 thoughtSignature。 */
  signature?: string;
  /** Responses 推理项的加密内容，需原样回传。 */
  encryptedContent?: string;
  /** Responses 输出项的 id，需原样回传。 */
  itemId?: string;
}

/** assistant 消息中的一次工具调用。id 与后续 tool_result 的 toolCallId 一一配对。 */
export interface ToolCallBlock {
  type: 'tool_call';
  /** 调用 id，由模型侧生成。 */
  id: string;
  /** 工具名称，对应 ToolDefinition.name。 */
  name: string;
  /** 已解析的参数对象。 */
  input: Record<string, unknown>;
  /** 上游返回的工具参数无法解析成对象时的原因；存在时不得执行工具。 */
  inputParseError?: string;
  opaque?: BlockOpaqueMeta;
}

/** 工具结果中的一个内容片段：文本，或图片（内联 base64 data 或外部化 blobId）。 */
export type ToolResultPart = { type: 'text'; text: string } | ({ type: 'image' } & ImageAttachment);

/** 内核提交的分支治理状态变更，与模型可见的工具正文分离。 */
export interface GovernanceDeltaPayload {
  loadedTools?: string[];
  loadedSkills?: Array<{ name: string; category: string; mutexGroup?: string }>;
  activeModeId?: string;
  overrideMutex?: boolean;
  seenCatalogVersion?: number;
  /** 审计字段（不参与权限归约）：模式切换事实，由消息提交后处理发布 mode_switched。技能导入为全局提交，事实即时发布、不经过此载荷。 */
  modeSwitch?: { fromModeId: string | null; toModeId: string; reason: string };
}

/**
 * 消息内容块的统一表示。
 * - text：普通文本，可带供应商元数据；
 * - thinking：模型思考内容，明文可能为空（只有加密签名），前端对空思考不渲染折叠框；
 * - tool_call：模型发起的工具调用；
 * - tool_result：工具执行结果，isError 表示失败、被拒绝或被取消；
 * - image：图片附件，支持内联 data 或外部化存储引用 blobId。
 */
export type ContentBlock =
  | { type: 'text'; text: string; opaque?: BlockOpaqueMeta }
  | { type: 'thinking'; thinking: string; opaque?: BlockOpaqueMeta }
  | ToolCallBlock
  | {
      type: 'tool_result';
      toolCallId: string;
      toolName: string;
      content: ToolResultPart[];
      isError: boolean;
      /** 仅进程重启补写的结果携带，供宿主区分是否可安全重试。 */
      recoveryKind?: 'not_started' | 'read_only_interrupted' | 'write_side_effect_unknown';
      governanceDelta?: GovernanceDeltaPayload;
    }
  | ({ type: 'image' } & ImageAttachment);

/**
 * 消息树中的一个节点。id 唯一，parentId 指向父节点（根节点为 null），
 * 会话的 active_leaf_id 决定当前激活分支。
 */
export interface InternalMessage {
  id: string;
  parentId: string | null;
  sessionId: string;
  /** 所属运行的 id。 */
  runId?: string;
  /** user 包括真实输入与参考资料，assistant 为模型输出，tool 为工具结果（一条消息可含多个 tool_result）。 */
  role: 'user' | 'assistant' | 'tool';
  content: ContentBlock[];
  /** 创建时间（毫秒时间戳）。 */
  createdAt: number;
  /** 仅 assistant 消息记录所用模型。 */
  model?: string;
  /** 仅 assistant 消息记录所用协议。 */
  protocol?: ProtocolFamily;
  /** 仅 assistant 消息记录本轮用量。 */
  usage?: TokenUsage;
  /** 只有正常结束的响应才携带可验证的输入测量。 */
  contextMeasurement?: ContextMeasurement;
  /** 失败/取消的尝试保留在消息树中，模型投影会省略其内容及配对结果。 */
  modelOutcome?: 'complete' | 'failed' | 'cancelled' | 'truncated';
  /**
   * 参考消息的来源元信息。带此字段的 user 节点是外部资料，不是用户说的话：
   * 模型投影时用 wrapReferenceData() 包装，不能被当作新要求或新授权。
   */
  reference?: ReferenceMetadata;
  /** 分支切换时生成的旧分支交接摘要元信息。 */
  branchSummary?: BranchSummaryMetadata;
}

/** 切分支时对被离开旧分支生成的交接摘要元信息。 */
export interface BranchSummaryMetadata {
  /** 离开前的活动分支叶子 id。 */
  fromLeafId: string | null;
  /** 旧分支与目标节点的最近公共祖先 id，null 表示从根分叉。 */
  commonAncestorId: string | null;
  /** 本次总结覆盖的旧分支有效消息条数。 */
  messageCount: number;
}

/** 图片附件。支持内联 base64 data 或外部化引用 blobId。 */
export interface ImageAttachment {
  mimeType: string;
  data?: string;
  blobId?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  /** 仅供宿主展示，模型只收到文字说明。 */
  displayOnly?: boolean;
}
