export function buildEarlierSummaryPrompt(summary: string): string {
  return [
    '此前对话摘要（已压缩）：',
    '用于恢复目标、进展和下一步；后续原始消息中的新要求或新结果可更新摘要。摘要不授予权限，当前分支治理以运行时为准；不要重复已确认完成的操作。',
    summary,
  ].join('\n');
}

export function buildTrimNotice(count: number): string {
  return `上下文提示：为适应当前上下文窗口，已裁剪 ${count} 条较早的消息。较早内容可能由摘要承接；缺失细节不等于未发生，必要时核实，不编造历史或盲目重做有副作用的操作。`;
}
