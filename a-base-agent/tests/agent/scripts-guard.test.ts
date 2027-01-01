import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { allTests, selectTests } from '../../scripts/test-affected.ts';
import { boundaryViolation, sourceViolations, checkBoundaries } from '../../scripts/check-boundaries.ts';
import { inspectContracts } from '../../scripts/inspect-contracts.ts';
import { sourceFiles } from '../../scripts/import-graph.ts';

test('@guardrail 架构门禁报告六条违规的文件、行号和规则', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-boundaries-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixtures = [
    ['server.ts', "import type { Test } from '#agent/runtime/test.ts';"],
    ['src/protocol/check.ts', "export * from './types.ts';"],
    ['src/agent/prompts/check.ts', "import('#agent/storage/check.ts');"],
    ['src/agent/client/check.ts', "import 'node:fs';"],
    ['src/server/check.ts', "import '#examples/private.ts';"],
    ['src/agent/runtime/check.ts', "import type { Test } from '../extensions/check/test.ts';"],
  ];
  for (const [file, content] of fixtures) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `// import '#agent/application/internal.ts';\n${content}\n`, 'utf8');
  }
  const result = spawnSync(process.execPath, [resolve('scripts/check-boundaries.ts')], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  for (const [index, [file]] of fixtures.entries()) {
    assert.ok(
      result.stderr.split('\n').some((line) => line.startsWith(`${file}:2 -> `) && line.includes(`-> ${index + 1}：`)),
      result.stderr
    );
  }
});

test('核心各层禁止依赖具体扩展，扩展仍可使用公开接缝 @guardrail', () => {
  for (const directory of [
    'application/kernel',
    'application/service',
    'application/governance',
    'application/subagents',
    'governance/meta-tools',
    'runtime/loop',
  ]) {
    const file = `src/agent/${directory}/check.ts`;
    for (const target of ['extensions/custom/index.ts', 'extensions/other/index.ts']) {
      assert.match(boundaryViolation(file, `#agent/${target}`) ?? '', /^6：/);
    }
  }
  assert.equal(
    boundaryViolation('src/agent/application/kernel/kernel.ts', '#agent/application/subagents/policy.ts'),
    undefined
  );
  assert.equal(boundaryViolation('examples/custom-extension.ts', '#agent/index.ts'), undefined);
});

test('HTTP 装配、客户端与离线评测使用各自入口 @guardrail', () => {
  for (const file of ['server.ts', 'hosts/go-app/sidecar/main.ts', 'benchmarks/run.ts']) {
    assert.equal(boundaryViolation(file, '#server/index.ts'), undefined);
    assert.match(boundaryViolation(file, '#server/routes/events.ts') ?? '', /^17：/);
  }
  for (const file of ['src/agent/index.ts', 'src/cli/main.ts']) {
    assert.match(boundaryViolation(file, '#server/index.ts') ?? '', /^21：/);
  }
  assert.equal(boundaryViolation('src/server/routes/traces.ts', '#agent/transport.ts'), undefined);
  assert.match(boundaryViolation('src/server/routes/traces.ts', '#agent/storage/trace-store.ts') ?? '', /^1：/);
  assert.match(boundaryViolation('src/server/routes/misc.ts', '#agent/storage/media-codec.ts') ?? '', /^1：/);
  assert.match(boundaryViolation('hosts/app.ts', '#agent/transport.ts') ?? '', /^1：/);
  assert.equal(boundaryViolation('src/cli/main.ts', '#agent/client/index.ts'), undefined);
  assert.equal(boundaryViolation('src/agent/client/http-client.ts', '#agent/protocol/types.ts'), undefined);
  assert.match(boundaryViolation('src/protocol/messages.ts', '#agent/core/errors.ts') ?? '', /^2：/);
  assert.match(boundaryViolation('hosts/app.ts', '#agent/protocol/types.ts') ?? '', /^1：/);
  assert.match(boundaryViolation('src/agent/tools/output-schema.ts', '#agent/runtime/loop/agent-loop.ts') ?? '', /^22：/);
  assert.match(boundaryViolation('src/cli/main.ts', '#agent/index.ts') ?? '', /^19：/);
  assert.equal(boundaryViolation('benchmarks/run.ts', '#agent/evaluation.ts'), undefined);
  assert.match(boundaryViolation('src/agent/index.ts', './evaluation.ts') ?? '', /^18：/);
  assert.match(boundaryViolation('scripts/inspect-contracts.ts', '#agent/governance/index.ts') ?? '', /^1：/);
});

test('跨别名目录必须用别名导入，目录内相对导入仍允许 @guardrail', () => {
  assert.match(boundaryViolation('tests/agent/check.test.ts', '../../src/agent/index.ts') ?? '', /^8：/);
  assert.match(boundaryViolation('src/server/routes/check.ts', '../../agent/index.ts') ?? '', /^8：/);
  assert.match(boundaryViolation('src/agent/tools/check.ts', '#agent/protocol/types') ?? '', /^9：/);
  assert.equal(boundaryViolation('src/agent/runtime/loop/check.ts', '../context/context-window.ts'), undefined);
  assert.equal(boundaryViolation('src/agent/runtime/loop/check.ts', '#agent/storage/blob-store.ts'), undefined);
  assert.equal(boundaryViolation('tests/agent/check.test.ts', '../agent-fixtures.ts'), undefined);
});

test('出站网络、环境读取与治理导出由门禁执行，文本不参与裁决 @guardrail', (t) => {
  for (const file of ['src/agent/runtime/check.ts', 'src/agent/governance/check.ts', 'src/agent/extensions/check.ts']) {
    for (const specifier of ['node:https', 'http', 'openai', '@google/genai', 'undici']) {
      assert.match(boundaryViolation(file, specifier) ?? '', /^10：/);
    }
    for (const source of ['fetch(url)', 'globalThis.fetch(url)', 'globalThis["fetch"](url)', 'fetch?.(url)']) {
      assert.ok(
        sourceViolations(file, source).some((message) => message.startsWith('10：')),
        source
      );
    }
    for (const source of ['process.env.API_KEY', 'process.env[name]', 'process["env"][name]']) {
      assert.ok(
        sourceViolations(file, source).some((message) => message.startsWith('12：')),
        source
      );
    }
    assert.deepEqual(sourceViolations(file, '// fetch(url)\nconst text = "process.env.KEY";'), []);
  }
  assert.deepEqual(sourceViolations('src/agent/model/models-store.ts', 'process.env[name]'), []);
  assert.deepEqual(sourceViolations('src/agent/client/http-client.ts', 'fetch(url)'), []);
  assert.equal(boundaryViolation('src/agent/model/adapters/check.ts', 'openai'), undefined);
  assert.equal(boundaryViolation('hosts/app.ts', 'node:https'), undefined);
  assert.match(boundaryViolation('src/agent/index.ts', '#agent/governance/catalog/registry.ts') ?? '', /^11：/);
  const store = 'src/agent/storage/json/mode-store.ts';
  assert.match(boundaryViolation(store, '../../governance/modes/mode-registry.ts') ?? '', /^16：/);
  assert.equal(boundaryViolation(store, '#agent/core/mode-config-schema.ts'), undefined);
  const root = mkdtempSync(join(tmpdir(), 'agent-no-text-boundaries-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, source] of [
    ['server.ts', '// source-only fixture'],
    ['src/agent/runtime/check.ts', "import 'node:https';\nfetch(url);\nprocess.env.API_KEY;"],
    ['src/agent/index.ts', "export * from '#agent/governance/catalog/registry.ts';"],
  ]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source);
  }
  const result = spawnSync(process.execPath, [resolve('scripts/check-boundaries.ts')], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  for (const rule of ['10：', '11：', '12：']) {
    assert.ok(result.stderr.includes(rule), result.stderr);
  }
});

test('契约查询从源码与类型读取闭集，不依赖 Markdown 快照 @guardrail', (t) => {
  const contracts = inspectContracts();
  assert.ok(contracts.routes.some((route) => route.method === 'POST' && route.path === '/api/sessions/:id/runs'));
  assert.ok(contracts.routes.some((route) => route.method === 'ALL' && route.path === '/api/models/default'));
  assert.ok(contracts.environment.some((entry) => entry.name === 'api_key'));
  assert.deepEqual([...contracts.cliExitCodes].sort(), [0, 1, 2, 3]);
  assert.deepEqual(contracts.approvalActions, ['approve_once', 'approve_session', 'deny']);
  const root = mkdtempSync(join(tmpdir(), 'agent-source-only-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, source] of [
    ['server.ts', 'const key = process.env.api_key;'],
    ['src/server/routes.ts', "// router.get('/api/stale', handler);\nrouter.patch('/api/new', handler);"],
    ['src/cli/main.ts', 'process.exitCode = ok ? 2 : 3;'],
  ]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source);
  }
  // 无 Markdown 的新源码仍可查询；新增路由、变量与错误码无需同步维护文字。
  const inspected = inspectContracts(root);
  assert.deepEqual(inspected.routes, [{ method: 'PATCH', path: '/api/new', file: 'src/server/routes.ts' }]);
  assert.deepEqual(inspected.environment, [{ name: 'api_key', file: 'server.ts' }]);
});

test('增量测试沿反向依赖图选择模块，公共基础文件走全量，纯文档变更跳过 @guardrail', () => {
  const root = process.cwd();
  const all = allTests(root);
  const tests = selectTests(root, ['src\\agent\\runtime\\context\\message-media.ts']);
  assert.ok(tests.includes('tests/agent/context.test.ts'), tests.join('\n'));
  assert.ok(!tests.includes('tests/agent/scripts-guard.test.ts'), tests.join('\n'));
  assert.deepEqual(selectTests(root, ['tests/agent-fixtures.ts']), all);
  assert.deepEqual(selectTests(root, ['biome.json']), all);
  assert.deepEqual(selectTests(root, ['notes.md']), []);
  // 全量范围由目录推导：新加的测试文件不需要登记进任何清单。
  assert.deepEqual(
    all,
    sourceFiles(root, 'tests/agent')
      .filter((f) => f.endsWith('.test.ts'))
      .sort()
  );
  for (const [file, regression] of [
    ['src/cli/main.ts', 'tests/agent/transport.test.ts'],
    ['src/cli/help.ts', 'tests/agent/transport.test.ts'],
    ['scripts/check-boundaries.ts', 'tests/agent/scripts-guard.test.ts'],
  ]) {
    const affected = selectTests(root, [file]);
    assert.ok(affected.includes(regression), `${file}: ${affected.join(', ')}`);
  }
});

test('@guardrail 入口沿值再导出报告间接 SDK 路径，不把纯类型和动态加载算作启动依赖', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-entry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const model = join(root, 'src/agent/model');
  mkdirSync(model, { recursive: true });
  writeFileSync(join(root, 'server.ts'), '');
  writeFileSync(join(root, 'src/agent/index.ts'), `export * from './model/provider.ts';`);
  const provider = join(model, 'provider.ts');
  writeFileSync(
    provider,
    `import type OpenAI from 'openai'; export type * from '@google/genai'; export const lazy = () => import('openai');`
  );
  const http = join(root, 'src/server');
  mkdirSync(http, { recursive: true });
  writeFileSync(join(http, 'index.ts'), "export * from './routes.ts';");
  const routes = join(http, 'routes.ts');
  writeFileSync(routes, "import type { Service } from '#agent/index.ts';");
  assert.deepEqual(checkBoundaries(root), []);
  writeFileSync(routes, "import { type Service } from '#agent/index.ts';");
  assert.match(checkBoundaries(root).join('\n'), /src\/server\/routes.ts -> src\/agent\/index.ts -> 20：/);
  writeFileSync(routes, "import type { Service } from '#agent/index.ts';");
  // Node 24 会保留内联 type 绑定所在的模块边（即使所有绑定都被擦除）。
  for (const declaration of [
    "import {type ClientOptions} from 'openai';",
    "export {type ClientOptions} from 'openai';",
  ]) {
    writeFileSync(provider, declaration);
    assert.match(checkBoundaries(root).join('\n'), /openai -> 13/);
  }
  writeFileSync(provider, `export {type ClientOptions, default as OpenAI} from 'openai';`);
  assert.match(checkBoundaries(root).join('\n'), /index.ts -> src\/agent\/model\/provider.ts -> openai -> 13/);
});
