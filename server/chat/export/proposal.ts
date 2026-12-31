import {
  proposalDataSchema,
  type ApprovedBrief,
  type ExportSelection,
  type ProposalData,
  type SourceSet,
} from '@shared/export/protocol.ts';
export const PROPOSAL_SYSTEM = `你是墨叽的网页编辑。根据提供的材料目录，提出一份“想让谁看懂什么”的要点清单，供用户确认。
要求：
- 先提要点，通常 3–7 项，短内容可以只有 1 项；标题写成具体发现，不用“背景／正文／总结”这类空栏目。
- 每个要点必须引用材料编号（refs），不能引用不存在的编号，不能编造事实或数字。
- 推荐项设 suggested=true，用户可取消、改名、排序、补选。
- 冲突结论、保密片段、未证实数字单列到 cautions，不偷偷合并。
- 只问一个真正会改变成品的问题（如给朋友体验还是给开发者讲原理）；已有明确读者时问内容取舍。
- direction 用一句话写出读者、唯一主张、最强证据、贯穿页面的视觉对象、读者要完成的动作与结尾；不从“要几个 section、几张卡片”开始。
只输出一个 JSON 对象，不要输出 Markdown 代码块或其他文字。`;

export function proposalPrompt(set: SourceSet, input: { audience?: string; instruction?: string }) {
  const catalog = set.items.map((item) => ({
    ref: item.ref,
    kind: item.kind,
    role: item.role,
    title: item.title,
    summary: item.summary,
    ...(item.width && item.height ? { size: `${item.width}×${item.height}` } : {}),
  }));
  return JSON.stringify({
    材料目录: catalog,
    范围: {
      kind: set.scope,
      条目数: set.items.length,
      总字数: set.totalChars,
      是否截断: !!set.truncated,
      提示: set.note,
    },
    已有读者: input.audience || undefined,
    用户补充: input.instruction || undefined,
    可用来源链接: set.publicSources.map((s) => ({ ref: s.ref, title: s.title, url: s.url })),
    输出格式: {
      audience: '目标读者（一句话）',
      question: '只问一个会改变成品的问题',
      points: [{ id: 'p1', title: '具体发现', refs: ['t1'], suggested: true, note: '可选说明' }],
      direction: '一句设计建议：读者、主张、证据、视觉对象、动作、结尾',
      cautions: [{ kind: 'conflict|sensitive|unverified', text: '需要单列的事项', refs: ['t2'] }],
    },
    编号规则: '要点依次使用 p1、p2 等编号；材料编号只能来自目录。',
  });
}

export function validateProposal(raw: unknown, set: SourceSet): ProposalData {
  const parsed = proposalDataSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`提案格式不完整：${parsed.error.issues[0]?.message ?? '未知字段'}`);
  }
  const data = parsed.data;
  const available = new Map(set.items.map((item) => [item.ref, item]));
  const used = new Set<string>();
  for (const point of data.points) {
    if (new Set(point.refs).size !== point.refs.length) throw new Error('同一要点不能重复引用相同材料。');
    for (const ref of point.refs) {
      if (!available.has(ref)) throw new Error(`要点「${point.title}」引用了不存在的材料 ${ref}。`);
      used.add(ref);
    }
  }
  for (const caution of data.cautions ?? []) {
    for (const ref of caution.refs ?? []) {
      if (!available.has(ref)) throw new Error(`注意事项引用了不存在的材料 ${ref}。`);
    }
  }
  if (!used.size) throw new Error('提案没有引用任何材料。');
  if (data.points.filter((p) => p.suggested).length === 0) data.points[0].suggested = true;
  // 已删除或未选中的要点不进入提案。
  return data;
}

export function parseProposal(raw: unknown, set: SourceSet): ProposalData {
  if (!raw || typeof raw !== 'object' || !('points' in raw) || !Array.isArray(raw.points)) {
    throw new Error('提案缺少要点。');
  }
  return validateProposal({ ...raw, points: raw.points.map((point, i) => ({ ...point, id: 'p' + (i + 1) })) }, set);
}

export function briefFromSelection(
  exportId: string,
  set: SourceSet,
  selection: ExportSelection,
  cautions: ProposalData['cautions'],
  anchorMessageId: string | null
): ApprovedBrief {
  const available = new Map(set.items.map((item) => [item.ref, item]));
  const enabled = selection.points.filter((point) => point.enabled);
  if (!enabled.length) throw new Error('请至少保留一个要点。');
  const points = enabled.map((point) => {
    const materials = point.refs
      .map((ref) => available.get(ref))
      .filter((item): item is SourceSet['items'][number] => !!item && item.kind !== 'attachment')
      .map((item) => ({
        ref: item.ref,
        kind: item.kind === 'image' ? ('image' as const) : item.kind === 'link' ? ('link' as const) : ('text' as const),
        role:
          item.role === '提问'
            ? ('提问' as const)
            : item.role === '回答'
              ? ('回答' as const)
              : item.role === '图片'
                ? ('图片' as const)
                : ('来源' as const),
        title: item.title,
        ...(item.text ? { text: item.text } : {}),
        ...(item.imageId ? { imageId: item.imageId } : {}),
        ...(item.width ? { width: item.width } : {}),
        ...(item.height ? { height: item.height } : {}),
        ...(item.url ? { url: item.url } : {}),
      }));
    if (!materials.length) throw new Error(`要点「${point.title}」没有可用的材料。`);
    return { id: point.id, title: point.title.slice(0, 80), materials };
  });
  // 只保留仍被选中要点引用的注意事项、来源与说明，清除未选内容。
  const usedRefs = new Set(points.flatMap((point) => point.materials.map((item) => item.ref)));
  const keptCautions = (cautions ?? []).filter(
    (item) => item.refs?.length && item.refs.every((ref) => usedRefs.has(ref))
  );
  const publicSources = set.publicSources.filter((source) => !source.ref || usedRefs.has(source.ref));
  const totalChars = points.reduce(
    (sum, point) => sum + point.materials.reduce((inner, item) => inner + (item.text?.length ?? 0), 0),
    0
  );
  return {
    exportId,
    anchorMessageId,
    audience: selection.audience.slice(0, 80),
    question: selection.question.slice(0, 120),
    direction: selection.direction.slice(0, 300),
    instruction: selection.instruction.slice(0, 400),
    points,
    ...(keptCautions.length ? { cautions: keptCautions } : {}),
    publicSources,
    totalChars,
  };
}
