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
const publicEntries = new Set([`${agent}index.ts`, `${agent}client/index.ts`]);
/** 有 `package.json#imports` 别名的顶层目录：跨别名目录必须走别名，目录内可用相对路径。 */
const aliasRoots = ['src/agent/', 'src/server/', 'tests/', 'examples/'];
// HTTP-only bridges: attachment ID validation, and reads of the optional JSONL trace store.
const bridges = new Map([
  ['src/server/routes/misc.ts', `${agent}storage/media-codec.ts`],
  ['src/server/routes/traces.ts', `${agent}storage/trace-store.ts`],
]);
const addons = /^src\/agent\/(?:extensions\/|application\/(?:subagents|remote-tools|tasks)\/|listeners\/)/;
const app = /^(?:hosts|examples)\//;

export function boundaryViolation(file: string, specifier: string): string | undefined {
  const target = resolveImport(file, specifier);
  const server = file.startsWith('src/server/');
  if (
    file.startsWith(agent) &&
    !file.startsWith(`${agent}client/`) &&
    !file.startsWith(`${agent}model/`) &&
    /^(?:node:)?(?:https?|https?2|net|tls)$|^(?:@anthropic-ai\/sdk|@google\/genai|openai|axios|undici)(?:\/|$)/.test(
      specifier
    )
  ) {
    return '10：核心出站网络只属于模型层，HTTP 客户端独立于引擎';
  }
  if (
    publicEntries.has(file) &&
    target?.startsWith(`${agent}governance/`) &&
    !['modes/builtin-modes.ts', 'modes/mode-store.ts'].some((entry) => target === `${agent}governance/${entry}`)
  ) {
    return '11：公共入口不导出治理实现';
  }
  if (
    (file === 'server.ts' || server || file.startsWith('src/cli/') || app.test(file)) &&
    target?.startsWith(agent) &&
    !publicEntries.has(target) &&
    bridges.get(file) !== target
  ) {
    return '1：宿主和传输层只使用公开入口';
  }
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
  if (
    file.startsWith(`${agent}protocol/`) &&
    !(
      specifier === 'zod' ||
      (specifier.startsWith('./') &&
        target &&
        posix.dirname(target) === posix.dirname(file) &&
        !target.endsWith('/types.ts'))
    )
  ) {
    return '2：协议只引用同目录定义，不反向依赖汇总入口';
  }
  if (
    file.startsWith(`${agent}prompts/`) &&
    !(target?.startsWith(`${agent}prompts/`) || target?.startsWith(`${agent}protocol/`))
  ) {
    return '3：提示词只引用提示词和协议';
  }
  if (
    file.startsWith(`${agent}client/`) &&
    (isBuiltin(specifier) ||
      (target && !target.startsWith(`${agent}client/`) && !target.startsWith(`${agent}protocol/`)))
  ) {
    return '4：浏览器 SDK 只引用浏览器安全模块';
  }
  if ((file.startsWith(agent) || server || file === 'server.ts') && target && app.test(target)) {
    return '5：底座不依赖宿主、示例或业务代码';
  }
  const extensionConsumer =
    /^src\/agent\/(?:application\/(?:kernel|service|governance|subagents)\/|governance\/|runtime\/)/.test(file);
  const extensionImplementation = /^src\/agent\/extensions\//;
  if (
    target &&
    ((extensionConsumer && extensionImplementation.test(target)) ||
      ((file.startsWith(`${agent}runtime/`) || file.startsWith(`${agent}governance/catalog/`)) && addons.test(target)))
  ) {
    return '6：核心通过装配契约使用可选模块';
  }
}

export function sourceViolations(file: string, source: string): string[] {
  if (!file.startsWith(agent)) {
    return [];
  }
  const tokens = codeTokens(source).map((token) => token[0]);
  const violations = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    if (
      !file.startsWith(`${agent}model/`) &&
      !file.startsWith(`${agent}client/`) &&
      ((tokens[i] === 'fetch' && ['(', '?'].includes(tokens[i + 1])) ||
        (['globalThis', 'window'].includes(tokens[i]) &&
          tokens[i + 1] === '[' &&
          ["'fetch'", '"fetch"'].includes(tokens[i + 2]) &&
          tokens[i + 3] === ']'))
    ) {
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

export function checkBoundaries(root = process.cwd()): string[] {
  const files = [
    'server.ts',
    ...['src', 'tests', 'hosts', 'examples'].flatMap((directory) => sourceFiles(root, directory)),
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
    if (name === 'generate' || name === 'loop') {
      for (const [file, path] of Object.entries(report.paths)) {
        if (/^src\/agent\/(?:storage\/(?:sqlite|postgres)\/|extensions\/|application\/service\/)/.test(file)) {
          violations.push(`${path.join(' -> ')} -> 14：轻量路径禁止加载具体仓储、会话服务和扩展`);
        }
      }
    }
    const limit = budgets[name as keyof typeof budgets];
    if (limit && report.staticFilesCount > limit) {
      violations.push(
        `${entry} -> 15：静态依赖 ${report.staticFilesCount} 超过预算 ${limit}`
      );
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
