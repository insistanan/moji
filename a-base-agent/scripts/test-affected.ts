import { execFileSync, spawnSync } from 'node:child_process';
import { normalizePath, readImports, resolveImport, sourceFiles } from './import-graph.ts';

/** 全量测试的范围由目录决定，不再靠手工维护的入口文件——新增测试文件自动纳入。 */
export const testGlob = 'tests/agent/**/*.test.ts';

const fullSuite = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'biome.json',
  'tests/agent-fixtures.ts',
  'src/agent/protocol/types.ts',
  'src/agent/index.ts',
  'src/agent/client/index.ts',
  'src/agent/transport.ts',
  'src/server/index.ts',
]);

export function allTests(root: string): string[] {
  return sourceFiles(root, 'tests/agent')
    .filter((file) => file.endsWith('.test.ts'))
    .sort();
}

export function selectTests(root: string, changedFiles: string[]): string[] {
  const files = changedFiles.map(normalizePath).filter((file) => !/\.(md|mdx)$/i.test(file));
  if (!files.length) {
    return [];
  }
  if (files.some((file) => fullSuite.has(file))) {
    return allTests(root);
  }

  // 子进程入口无法从 import 图发现，显式连接到实际验证它们的测试模块。
  const dependents = new Map<string, Set<string>>([
    ['src/cli/main.ts', new Set(['tests/agent/transport.test.ts'])],
    ['scripts/check-boundaries.ts', new Set(['tests/agent/scripts-guard.test.ts'])],
  ]);
  for (const file of [
    'server.ts',
    ...['src', 'tests', 'examples', 'hosts', 'scripts'].flatMap((dir) => sourceFiles(root, dir)),
  ]) {
    for (const { specifier } of readImports(root, file)) {
      const dependency = resolveImport(file, specifier);
      if (!dependency) {
        continue;
      }
      const references = dependents.get(dependency) ?? new Set<string>();
      references.add(file);
      dependents.set(dependency, references);
    }
  }
  const affected = new Set(files);
  for (const dependency of affected) {
    for (const dependent of dependents.get(dependency) ?? []) {
      affected.add(dependent);
    }
  }
  return allTests(root).filter((file) => affected.has(file));
}

function gitFiles(args: string[]): string[] {
  return execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean);
}

function runNode(args: string[]): boolean {
  const result = spawnSync(process.execPath, ['--experimental-transform-types', ...args], { stdio: 'inherit' });
  if (result.error) {
    throw result.error;
  }
  process.exitCode = result.status ?? 1;
  return process.exitCode === 0;
}

function parseArguments(args: string[]) {
  let base: string | undefined;
  let files: string[] | undefined;
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--base' && args[i + 1] && !args[i + 1].startsWith('-')) {
      base = args[++i];
    } else if (arg === '--files' && args[i + 1] && !args[i + 1].startsWith('-')) {
      files = args[++i].split(',');
    } else {
      throw new Error(`Invalid argument: ${arg}`);
    }
  }
  return { base, files, dryRun };
}

function main(args: string[]): void {
  const { base, files, dryRun } = parseArguments(args);
  const changed = files ?? [
    ...gitFiles(['diff', '--name-only', '--no-renames', '-z', base ? `${base}...HEAD` : 'HEAD', '--']),
    ...(!base ? gitFiles(['ls-files', '--others', '--exclude-standard', '-z']) : []),
  ];
  if (changed.every((file) => /\.(md|mdx)$/i.test(file))) {
    return;
  }
  const tests = selectTests(process.cwd(), changed);
  // 增量选择已经落到全量时不再重复跑护栏子集。
  const fullRun = tests.length === allTests(process.cwd()).length;
  console.log(['check:boundaries', ...(fullRun ? [] : ['test:guardrails']), ...tests].join('\n'));
  if (dryRun || !runNode(['scripts/check-boundaries.ts'])) {
    return;
  }
  if (!fullRun && !runNode(['--test', '--test-name-pattern=@guardrail', testGlob])) {
    return;
  }
  if (tests.length) {
    runNode(['--test', ...tests]);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
