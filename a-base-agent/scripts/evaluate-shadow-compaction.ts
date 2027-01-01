// 从仓库根目录运行 node --experimental-transform-types scripts/evaluate-shadow-compaction.ts。
// 实证测量压缩预计算（Shadow Cache）在多种会话形态下的命中率、废弃后台调用占比与正式压缩延迟收益。
import { z } from 'zod';
import { AgentService, SqliteSessionRepository, type ModelAdapter, type ModelStreamEvent } from '#agent/index.ts';
import { estimateModelRequestTokens, estimateTextTokens } from '#agent/evaluation.ts';

interface ScenarioMetrics {
  scenario: string;
  mode: 'precompute_on' | 'precompute_off';
  runs: number;
  shadowCalls: number;
  formalCompactions: number;
  shadowHits: number;
  wastedShadowCalls: number;
  shadowUtilization: string;
  formalHitRate: string;
  wastedShadowInputTokens: number;
  avgFormalDurationMs: number;
}

const SUMMARY_LATENCY_MS = 60;

/** 生成接近目标 token 数的纯英文文本（按 estimateTextTokens 实际估算校准）。 */
function makeText(targetTokens: number, tag: string): string {
  const unit = 'alpha ';
  const unitTokens = estimateTextTokens(unit);
  const repeats = Math.max(1, Math.floor(targetTokens / Math.max(1, unitTokens)));
  let text = `${tag} ${unit.repeat(repeats)}`;
  while (estimateTextTokens(text) > targetTokens && text.length > tag.length + 10) {
    text = text.slice(0, Math.floor(text.length * 0.92));
  }
  return text;
}

async function runScenario(
  name: string,
  precomputeEnabled: boolean,
  options: {
    contextWindow: number;
    turns: Array<{ userTokens: number; assistantTokens: number; toolTokens?: number }>;
    actionAtEnd?: 'none' | 'manual_compact' | 'branch_switch_then_compact';
    trace?: boolean;
  }
): Promise<ScenarioMetrics> {
  const repo = new SqliteSessionRepository<Record<string, unknown>>(':memory:');
  let shadowCalls = 0;
  let formalCompactions = 0;
  let shadowHits = 0;
  let totalShadowInputTokens = 0;
  const hitShadowTokens: number[] = [];
  const formalDurations: number[] = [];
  let lastShadowInputTokens = 0;
  let turnIndex = 0;

  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(req): AsyncIterable<ModelStreamEvent> {
      const sysText = req.systemPrompts.map((s) => s.text).join('\n');
      const isSummary = sysText.includes('## 目标');
      const approxInput = estimateModelRequestTokens(req);
      if (isSummary) {
        await new Promise((r) => setTimeout(r, SUMMARY_LATENCY_MS));
        yield { type: 'text_delta', delta: '## 目标\n压缩摘要内容\n## 关键事实\n已记录' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: approxInput, outputTokens: 200 } };
        return;
      }
      const turn = options.turns[Math.min(turnIndex, options.turns.length - 1)]!;
      if (turn.toolTokens && req.messages.at(-1)?.role === 'user') {
        yield { type: 'tool_call_done', id: `lookup-${turnIndex}`, name: 'lookup', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: approxInput, outputTokens: 15 } };
        return;
      }
      const reply = makeText(turn.assistantTokens, `reply-${turnIndex}`);
      const approxOutput = estimateTextTokens(reply);
      yield { type: 'text_delta', delta: reply };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: approxInput, outputTokens: approxOutput } };
    },
  };

  const service = new AgentService({
    repo,
    createInitialState: () => ({}),
    autoCompact: {
      enabled: true,
      defaultContextWindow: options.contextWindow,
      defaultThreshold: 0.85,
      precompute: precomputeEnabled,
      precomputeRatio: 0.75,
      precomputeMinTokens: Math.floor(options.contextWindow * 0.5),
    },
    resolveModel: () => ({
      adapter,
      model: 'eval-model',
      reasoningEffort: 'off',
      contextWindow: options.contextWindow,
      maxOutputTokens: 4096,
      autoCompactThreshold: 0.85,
    }),
    runtime: {
      tools: options.turns.some((t) => t.toolTokens)
        ? [
            {
              name: 'lookup',
              description: '评测用检索',
              inputSchema: z.object({}),
              readOnly: true,
              async execute() {
                return {
                  content: [
                    { type: 'text', text: makeText(options.turns[turnIndex].toolTokens!, 'result-' + turnIndex) },
                  ],
                };
              },
            },
          ]
        : [],
      buildSystemPrompts: () => [{ text: 'system prompt' }],
    },
  });

  observeCompactions();
  function observeCompactions() {
    service.events.on('model_call_finished', (ev) => {
      if (ev.call.kind === 'shadow_compaction') {
        shadowCalls++;
        const inTok = ev.call.usage?.inputTokens ?? 0;
        totalShadowInputTokens += inTok;
        lastShadowInputTokens = inTok;
        if (options.trace) {
          console.log(`  [trace] shadow_call #${shadowCalls} inTok=${inTok}`);
        }
      }
    });
    service.events.on('compaction_precomputed', (ev) => {
      if (options.trace) {
        console.log(`  [trace] precomputed until=${ev.untilMessageId} compacted=${ev.compactedCount}`);
      }
    });
    service.events.on('compaction_finished', (ev) => {
      formalCompactions++;
      formalDurations.push(ev.result.durationMs ?? 0);
      if (ev.result.usedShadowCache) {
        shadowHits++;
        hitShadowTokens.push(lastShadowInputTokens);
      }
      if (options.trace) {
        console.log(
          `  [trace] formal #${formalCompactions} until=${ev.result.untilMessageId} usedShadow=${ev.result.usedShadowCache} ms=${ev.result.durationMs}`
        );
      }
    });
  }

  try {
    const session = await service.createSession(name);
    let forkAnchorId: string | undefined;

    for (let i = 0; i < options.turns.length; i++) {
      turnIndex = i;
      const turn = options.turns[i]!;
      const result = await (await service.startRun(session.id, { input: makeText(turn.userTokens, `user-${i}`) }))
        .completion;
      if (result.status !== 'completed') {
        throw new Error(`Scenario ${name} turn ${i} failed: ${result.status}`);
      }
      // 模拟用户阅读与输入间隔，让后台预计算有时间完成
      await new Promise((r) => setTimeout(r, SUMMARY_LATENCY_MS + 30));
      if (i === Math.floor(options.turns.length / 2)) {
        forkAnchorId = (await service.getSnapshot(session.id)).session.activeLeafId ?? undefined;
      }
    }

    if (options.actionAtEnd === 'manual_compact') {
      await service.compact(session.id);
    } else if (options.actionAtEnd === 'branch_switch_then_compact' && forkAnchorId) {
      await service.switchBranch(session.id, forkAnchorId);
      const last = options.turns[options.turns.length - 1]!;
      await (await service.startRun(session.id, { input: makeText(last.userTokens, 'branch-alt') })).completion;
      await service.compact(session.id);
    }

    await new Promise((r) => setTimeout(r, SUMMARY_LATENCY_MS + 20));
  } finally {
    await service.close();
    await repo.close();
  }

  return summarizeScenario();
  function summarizeScenario(): ScenarioMetrics {
    const wastedShadowCalls = Math.max(0, shadowCalls - shadowHits);
    const usedShadowTokens = hitShadowTokens.reduce((a, b) => a + b, 0);
    const avgFormalDurationMs =
      formalDurations.length > 0 ? Math.round(formalDurations.reduce((a, b) => a + b, 0) / formalDurations.length) : 0;

    return {
      scenario: name,
      mode: precomputeEnabled ? 'precompute_on' : 'precompute_off',
      runs: options.turns.length,
      shadowCalls,
      formalCompactions,
      shadowHits,
      wastedShadowCalls,
      shadowUtilization: shadowCalls > 0 ? `${((shadowHits / shadowCalls) * 100).toFixed(1)}%` : 'N/A',
      formalHitRate: formalCompactions > 0 ? `${((shadowHits / formalCompactions) * 100).toFixed(1)}%` : 'N/A',
      wastedShadowInputTokens: Math.max(0, totalShadowInputTokens - usedShadowTokens),
      avgFormalDurationMs,
    };
  }
}

// 128k 窗口：precompute = 96k (75%)，formal = 108.8k (85%)，差带 12.8k；keepTail = 20k
const scenarios: Array<{
  name: string;
  contextWindow: number;
  turns: Array<{ userTokens: number; assistantTokens: number; toolTokens?: number }>;
  actionAtEnd?: 'none' | 'manual_compact' | 'branch_switch_then_compact';
  trace?: boolean;
}> = [
  {
    name: '1. 常规顺序长对话 (128k, 每轮 8k, 16轮)',
    contextWindow: 128_000,
    turns: Array.from({ length: 16 }, () => ({ userTokens: 3_500, assistantTokens: 4_500 })),
    trace: true,
  },
  {
    name: '2. 中小步长高频对话 (128k, 每轮 3.5k, 34轮)',
    contextWindow: 128_000,
    turns: Array.from({ length: 34 }, () => ({ userTokens: 1_500, assistantTokens: 2_000 })),
    trace: true,
  },
  {
    name: '3. 突发大输出跃迁 (128k, 78%水位后突然 +18k)',
    contextWindow: 128_000,
    turns: [
      ...Array.from({ length: 13 }, () => ({ userTokens: 3_500, assistantTokens: 4_500 })),
      { userTokens: 14_000, assistantTokens: 4_000 },
    ],
    trace: true,
  },
  {
    name: '4. 小窗口顺序对话 (32k, 每轮 2.2k, 14轮)',
    contextWindow: 32_000,
    turns: Array.from({ length: 14 }, () => ({ userTokens: 1_000, assistantTokens: 1_200 })),
    trace: true,
  },
  {
    name: '5. 停在80%水位后用户手动压缩 (Manual Compact)',
    contextWindow: 128_000,
    turns: Array.from({ length: 13 }, () => ({ userTokens: 3_500, assistantTokens: 4_500 })),
    actionAtEnd: 'manual_compact',
  },
  {
    name: '6. 停在80%水位后直接结束会话 (Early Exit)',
    contextWindow: 128_000,
    turns: Array.from({ length: 13 }, () => ({ userTokens: 3_500, assistantTokens: 4_500 })),
    actionAtEnd: 'none',
  },
  {
    name: '7. 停在80%水位后切分支并压缩 (Branch Switch)',
    contextWindow: 128_000,
    turns: Array.from({ length: 13 }, () => ({ userTokens: 3_500, assistantTokens: 4_500 })),
    actionAtEnd: 'branch_switch_then_compact',
  },
  {
    name: '8. 工具循环 (32k)',
    contextWindow: 32000,
    turns: Array.from({ length: 12 }, () => ({ userTokens: 400, toolTokens: 2400, assistantTokens: 500 })),
  },
];

const verbose = process.argv.includes('--trace');
const results: ScenarioMetrics[] = [];
for (const scenario of scenarios) {
  const trace = verbose && Boolean(scenario.trace);
  if (trace) {
    console.log(`\n=== ${scenario.name} (precompute_on) ===`);
  }
  results.push(await runScenario(scenario.name, true, { ...scenario, trace }));
  results.push(await runScenario(scenario.name, false, { ...scenario, trace: false }));
}

console.table(
  results.map((r) => ({
    scenario: r.scenario,
    mode: r.mode,
    shadowCalls: r.shadowCalls,
    formal: r.formalCompactions,
    hits: r.shadowHits,
    wasted: r.wastedShadowCalls,
    util: r.shadowUtilization,
    hitRate: r.formalHitRate,
    wastedInTok: r.wastedShadowInputTokens,
    formalMs: r.avgFormalDurationMs,
  }))
);
