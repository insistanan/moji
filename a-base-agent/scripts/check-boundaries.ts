import { isBuiltin } from 'node:module';
import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import {
  codeTokens,
  analyzeEntry,
  entryPaths,
  type ClassifiedImport,
  classifiedImportsOf,
  resolveImport,
  sourceFiles,
} from './import-graph.ts';

const agent = 'src/agent/';
const protocol = 'src/protocol/';
const server = 'src/server/';
const hostEntries = new Set<string>([entryPaths.errors, entryPaths.host, entryPaths.tools]);
const publicEntries = new Set<string>([entryPaths.total, entryPaths.client, ...hostEntries]);
const transportEntry = 'src/agent/transport.ts';
const evaluationEntry = 'src/agent/evaluation.ts';
const evaluators = new Set([
  'benchmarks/run.ts',
  'scripts/evaluate-go-catalog.ts',
  'scripts/evaluate-shadow-compaction.ts',
]);
/** 有 `package.json#imports` 别名的顶层目录：跨别名目录必须走别名，目录内可用相对路径。 */
const aliasRoots = [agent, protocol, server, 'tests/', 'examples/'];
const addons = /^src\/agent\/(?:extensions\/|application\/(?:subagents|remote-tools|tasks)\/|listeners\/)/;
const app = /^(?:hosts|examples)\//;

function restrictsNetwork(file: string) {
  return file.startsWith(protocol) ||
    (file.startsWith(agent) && !file.startsWith(`${agent}client/`) && !file.startsWith(`${agent}model/`));
}

function entryViolation(file: string, specifier: string, target: string | undefined): string | undefined {
  if (
    restrictsNetwork(file) &&
    /^(?:node:)?(?:https?|https?2|net|tls)$|^(?:@anthropic-ai\/sdk|@google\/genai|openai|axios|undici)(?:\/|$)/.test(
      specifier
    )
  ) {
    return '10：核心出站网络只属于模型层，HTTP 客户端独立于引擎';
  }
  if (
    publicEntries.has(file) &&
    target?.startsWith(`${agent}governance/`) &&
    target !== `${agent}governance/modes/builtin-modes.ts`
  ) {
    return '11：公共入口不导出治理实现';
  }
  if (!target || file.startsWith('tests/')) {
    return;
  }
  if (target.startsWith(server) && !file.startsWith(server)) {
    return serverEntryViolation(file, target);
  }
  if (target.startsWith(agent) || target.startsWith(protocol)) {
    return agentEntryViolation(file, target);
  }
}

function serverEntryViolation(file: string, target: string): string | undefined {
  if (file.startsWith(agent) || file.startsWith(protocol) || file.startsWith('src/cli/')) {
    return '21：引擎和 CLI 不依赖 HTTP 服务端';
  }
  if (target !== entryPaths.server) {
    return '17：宿主与评测通过 HTTP 装配入口使用路由';
  }
}

function agentEntryViolation(file: string, target: string): string | undefined {
  if (target === evaluationEntry) {
    return evaluators.has(file) ? undefined : '18：评测入口只供离线评测使用';
  }
  if (file.startsWith(agent) || file.startsWith(protocol)) {
    return;
  }
  if (file.startsWith('src/cli/') && target !== entryPaths.client) {
    return '19：CLI 只依赖浏览器安全的客户端入口';
  }
  if (file.startsWith(server) && hostEntries.has(target)) {
    return '1：传输层使用专用入口，不加载宿主工具或上下文';
  }
  if (!publicEntries.has(target) && !(target === transportEntry && file.startsWith(server))) {
    return '1：宿主和传输层只使用公开入口';
  }
}

function aliasViolation(file: string, specifier: string, target: string | undefined): string | undefined {
  // 目录内允许相对路径，跨别名目录时由别名表确定边界。
  if (specifier.startsWith('.')) {
    const own = aliasRoots.find((directory) => file.startsWith(directory));
    if (own && target && aliasRoots.some((directory) => target.startsWith(directory) && directory !== own)) {
      return '8：跨别名目录用别名导入，目录内用相对导入';
    }
  }
  // biome 的 useImportExtensions 只覆盖相对导入，别名导入的扩展名在这里补上。
  if (/^#(?:agent|server|tests|examples)\//.test(specifier) && !specifier.endsWith('.ts')) {
    return '9：别名导入必须带 .ts 扩展名';
  }
}

function protocolDependency(file: string, specifier: string, target: string | undefined) {
  return (
    specifier === 'zod' ||
    (specifier.startsWith('./') &&
      target &&
      posix.dirname(target) === posix.dirname(file) &&
      !target.endsWith('/types.ts'))
  );
}

function layerViolation(file: string, specifier: string, target: string | undefined): string | undefined {
  if (file.startsWith(protocol) && !protocolDependency(file, specifier, target)) {
    return '2：协议只引用同目录定义，不反向依赖汇总入口';
  }
  if (
    file.startsWith(`${agent}prompts/`) &&
    !(target?.startsWith(`${agent}prompts/`) || target?.startsWith(protocol))
  ) {
    return '3：提示词只引用提示词和协议';
  }
  if (
    file.startsWith(`${agent}client/`) &&
    (isBuiltin(specifier) ||
      (target && !target.startsWith(`${agent}client/`) && !target.startsWith(protocol)))
  ) {
    return '4：浏览器 SDK 只引用浏览器安全模块';
  }
}

function coreViolation(file: string, target: string): string | undefined {
  if (file.startsWith(`${agent}tools/`) && target.startsWith(`${agent}runtime/`)) {
    return '22：工具 SDK 不依赖运行时实现，共用校验放在 core';
  }
  if (file.startsWith(`${agent}storage/`) && target.startsWith(`${agent}governance/`)) {
    return '16：存储层不依赖治理实现，共享配置校验放在 core';
  }
  if ((file.startsWith(agent) || file.startsWith('src/server/') || file === 'server.ts') && app.test(target)) {
    return '5：底座不依赖宿主、示例或业务代码';
  }
  const extensionConsumer =
    /^src\/agent\/(?:application\/(?:kernel|service|governance|subagents)\/|governance\/|runtime\/)/.test(file);
  const extensionImplementation = /^src\/agent\/extensions\//;
  if (
    (extensionConsumer && extensionImplementation.test(target)) ||
    ((file.startsWith(`${agent}runtime/`) || file.startsWith(`${agent}governance/catalog/`)) && addons.test(target))
  ) {
    return '6：核心通过装配契约使用可选模块';
  }
}

export function boundaryViolation(file: string, specifier: string): string | undefined {
  const target = resolveImport(file, specifier);
  return (
    entryViolation(file, specifier, target) ??
    aliasViolation(file, specifier, target) ??
    layerViolation(file, specifier, target) ??
    (target ? coreViolation(file, target) : undefined)
  );
}

export function sourceViolations(file: string, source: string): string[] {
  if (!file.startsWith(agent) && !file.startsWith(protocol)) {
    return [];
  }
  const tokens = codeTokens(source).map((token) => token[0]);
  const violations = new Set<string>();
  const checkNetwork = restrictsNetwork(file);
  for (let i = 0; i < tokens.length; i++) {
    if (checkNetwork && isNetworkCall(tokens, i)) {
      violations.add('10：核心出站网络只属于模型层，HTTP 客户端独立于引擎');
    }
    if (
      file !== `${agent}model/models-store.ts` &&
      ((tokens[i] === 'process' && tokens[i + 1] === '.' && tokens[i + 2] === 'env') ||
        (tokens[i] === 'process' && tokens[i + 1] === '[' && ["'env'", '"env"'].includes(tokens[i + 2])))
    ) {
      violations.add('12：底座环境配置只在 ModelsStore 解析，其余配置由装配传入');
    }
  }
  return [...violations];
}

function isNetworkCall(tokens: string[], i: number): boolean {
  return (
    (tokens[i] === 'fetch' && ['(', '?'].includes(tokens[i + 1])) ||
    (['globalThis', 'window'].includes(tokens[i]) &&
      tokens[i + 1] === '[' &&
      ["'fetch'", '"fetch"'].includes(tokens[i + 2]) &&
      tokens[i + 3] === ']')
  );
}

export function checkBoundaries(root = process.cwd()): string[] {
  const files = [
    'server.ts',
    ...['src', 'tests', 'hosts', 'examples', 'scripts', 'benchmarks'].flatMap((directory) =>
      sourceFiles(root, directory)
    ),
  ];
  const graph = new Map<string, ClassifiedImport[]>();
  const violations = files.flatMap((file) => {
    const source = readFileSync(resolve(root, file), 'utf8');
    const imports = classifiedImportsOf(source);
    graph.set(file, imports);
    const found = imports.flatMap(({ specifier, line }) => {
      const rule = boundaryViolation(file, specifier);
      return rule ? [`${file}:${line} -> ${specifier} -> ${rule}`] : [];
    });
    return [...found, ...sourceViolations(file, source).map((message) => `${file} -> ${message}`)];
  });
  return [...violations, ...entryViolations(graph)];
}

function entryViolations(graph: Map<string, ClassifiedImport[]>) {
  const violations: string[] = [];
  const budgets = { client: 12, generate: 30, loop: 45 };
  for (const [name, entry] of Object.entries(entryPaths)) {
    if (!graph.has(entry)) {
      continue;
    }
    const report = analyzeEntry(entry, (file) => graph.get(file) ?? []);
    for (const edge of report.externalDependencies) {
      if (
        (edge.kind === 'value' || edge.kind === 'reexport') &&
        /^(?:@anthropic-ai\/sdk|@google\/genai|openai)(?:\/|$)/.test(edge.specifier)
      ) {
        violations.push(`${edge.path.join(' -> ')} -> 13：厂商 SDK 只能在首次实际调用时动态加载`);
      }
    }
    violations.push(...lightweightViolations(name, report.paths));
    const limit = budgets[name as keyof typeof budgets];
    if (limit && report.staticFilesCount > limit) {
      violations.push(
        `${entry} -> 15：静态依赖 ${report.staticFilesCount} 超过预算 ${limit}`
      );
    }
  }
  return violations;
}

function lightweightViolations(name: string, paths: Record<string, string[]>): string[] {
  const violations: string[] = [];
  if (!['generate', 'loop', 'server', 'cli', 'errors', 'tools', 'host'].includes(name)) {
    return violations;
  }
  for (const [file, path] of Object.entries(paths)) {
    if (/^src\/agent\/(?:storage\/(?:sqlite|postgres)\/|extensions\/|application\/service\/)/.test(file)) {
      violations.push(`${path.join(' -> ')} -> 14：轻量路径禁止加载具体仓储、会话服务和扩展`);
    }
    if ((name === 'server' || name === 'cli') && file === entryPaths.total) {
      violations.push(`${path.join(' -> ')} -> 20：HTTP 路由与 CLI 不加载进程内 SDK`);
    }
  }
  return violations;
}

if (import.meta.main) {
  const violations = checkBoundaries();
  if (violations.length) {
    console.error(violations.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('Architecture boundaries OK');
  }
}
