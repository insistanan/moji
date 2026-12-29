import type { ContextPolicy, ImageAttachment, InternalMessage } from '#agent/protocol/types.ts';
import type { PreparedImage } from './model-images.ts';

const DEFAULTS = {
  maxImages: 10,
  maxImageBytes: 15 * 1024 * 1024,
  maxImageTokens: 24_576,
  recentUserTurns: 2,
  recentResponses: 4,
};

/** 以 32×32 像素块估算模型副本。未知尺寸只用于预估，不能据此放行图片。 */
export function estimateImageTokens(image: ImageAttachment): number {
  if (image.displayOnly) {
    return 12;
  }
  const { width, height } = image;
  return width && height ? 85 + Math.ceil(width / 32) * Math.ceil(height / 32) : 1200;
}

export function isImageUsageSpike(input: {
  imageCount: number;
  inputTokens?: number;
  contextWindow?: number;
  estimatedInputTokens: number;
}): boolean {
  const { imageCount, inputTokens, contextWindow, estimatedInputTokens } = input;
  return (
    imageCount > 0 &&
    inputTokens !== undefined &&
    (inputTokens > (contextWindow ?? Infinity) || inputTokens > Math.max(65_536, estimatedInputTokens * 4))
  );
}

/** 历史消息没有图片统计时，只依据上游实际输入超过窗口判定。 */
function stopsImageReplay(message: InternalMessage, contextWindow = 256_000): boolean {
  const measured = message.contextMeasurement;
  return (
    measured?.imageUsageSpike === true ||
    (measured?.imageCount === undefined && (message.usage?.inputTokens ?? 0) > contextWindow)
  );
}

export function latestReplayStop(branch: InternalMessage[], contextWindow?: number): string | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const message = branch[i];
    if (message.role === 'assistant' && message.usage) {
      return stopsImageReplay(message, contextWindow) ? message.id : undefined;
    }
  }
}

/** 每个请求独立计算，消息从新到旧经过；未选中的图片不能占用剩余额度。 */
export class ImageBudget {
  private slots: number;
  private bytes: number;
  private tokens: number;
  private userTurns = 0;
  private responses = 0;
  private spike = false;

  constructor(policy: ContextPolicy = {}) {
    this.slots = policy.maxImages ?? DEFAULTS.maxImages;
    this.bytes = policy.maxImageBytes ?? DEFAULTS.maxImageBytes;
    this.tokens = policy.maxImageTokens ?? DEFAULTS.maxImageTokens;
  }

  passResponse(message: InternalMessage, contextWindow?: number) {
    this.responses++;
    this.spike ||= stopsImageReplay(message, contextWindow);
  }

  passUserInput() {
    this.userTurns++;
  }

  get isHistory() {
    return this.userTurns > 0;
  }

  omission(): string | undefined {
    if (this.spike) {
      return '[上游用量异常，已停止回放此图]';
    }
    if (this.userTurns >= DEFAULTS.recentUserTurns || this.responses >= DEFAULTS.recentResponses) {
      return '[历史图片已省略]';
    }
    if (!this.slots || !this.bytes || this.tokens < 86) {
      return IMAGE_OVER_BUDGET;
    }
  }

  consume(image: PreparedImage): boolean {
    const cost = estimateImageTokens(image);
    if (!this.slots || image.sizeBytes > this.bytes || cost > this.tokens) {
      return false;
    }
    this.slots--;
    this.bytes -= image.sizeBytes;
    this.tokens -= cost;
    return true;
  }
}

export const IMAGE_OVER_BUDGET = '[超出本次图片预算，已省略]';
