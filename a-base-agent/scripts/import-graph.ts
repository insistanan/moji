import { isBuiltin } from 'node:module';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';

// 与 package.json#imports 保持一致；优先解析更具体的协议路径。
const aliases = {
  '#agent/protocol/': 'src/protocol/',
  '#agent/': 'src/agent/',
  '#server/': 'src/server/',
  '#tests/': 'tests/',
  '#examples/': 'examples/',
};
const ignored = new Set(['node_modules', 'dist', 'build', 'coverage', 'tmp']);

export function normalizePath(file: string): string {
  return posix.normalize(file.replaceAll('\\', '/'));
}

export function sourceFiles(root: string, directory: string): string[] {
  const path = resolve(root, directory);
  if (!existsSync(path)) {
    return [];
  }
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const file = posix.join(directory, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith('.') && !ignored.has(entry.name)) {
      return sourceFiles(root, file);
    }
    return entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name) ? [file] : [];
  });
}

export function resolveImport(file: string, specifier: string): string | undefined {
  if (specifier.startsWith('.')) {
    return normalizePath(posix.join(posix.dirname(file), specifier));
  }
  for (const [prefix, directory] of Object.entries(aliases)) {
    if (specifier.startsWith(prefix)) {
      return normalizePath(directory + specifier.slice(prefix.length));
    }
  }
}

export function codeTokens(source: string): RegExpMatchArray[] {
  const pattern =
    /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|\S/g;
  return [...source.matchAll(pattern)].filter((token) => !/^\/[*/]/.test(token[0]));
}

export type ModuleImportKind = 'type' | 'value' | 'reexport' | 'dynamic';

export interface ClassifiedImport {
  specifier: string;
  line: number;
  kind: ModuleImportKind;
}

function skipBindings(tokens: RegExpMatchArray[], j: number, keyword: 'import' | 'export') {
  const text = (index: number) => tokens[index]?.[0];
  if (keyword === 'import' && /^[\w$]+$/.test(text(j) ?? '')) {
    j++;
    if (text(j) === ',') {
      j++;
    }
  }
  if (text(j) === '*') {
    j += text(j + 1) === 'as' ? 3 : 1;
  } else if (text(j) === '{') {
    while (j < tokens.length && text(j) !== '}') {
      j++;
    }
    j++;
  } else if (keyword === 'export') {
    return;
  }
  return j;
}

function staticImportAt(
  tokens: RegExpMatchArray[],
  keyword: 'import' | 'export',
  j: number
): Omit<ClassifiedImport, 'line'> | undefined {
  const text = (index: number) => tokens[index]?.[0];
  const isString = (index: number) => /^["']/.test(text(index) ?? '');
  // Node 24 擦除整条 import/export type；内联 { type T } 仍会加载模块。
  const typeOnly = text(j) === 'type' && !['as', 'from', ','].includes(text(j + 1));
  if (typeOnly) {
    j++;
  }
  if (keyword === 'import' && isString(j)) {
    return { specifier: text(j).slice(1, -1), kind: 'value' };
  }
  const from = skipBindings(tokens, j, keyword);
  if (from !== undefined && text(from) === 'from' && isString(from + 1)) {
    const kind = typeOnly ? 'type' : keyword === 'export' ? 'reexport' : 'value';
    return { specifier: text(from + 1).slice(1, -1), kind };
  }
}

/** 解析静态导入、导出边与动态导入；类型边不进入运行时依赖图。 */
export function classifiedImportsOf(source: string): ClassifiedImport[] {
  const tokens = codeTokens(source);
  const text = (index: number) => tokens[index]?.[0];
  const isString = (index: number) => /^["']/.test(text(index) ?? '');
  let line = 1;
  let newline = source.indexOf('\n');
  const imports: ClassifiedImport[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const keyword = text(i);
    if ((keyword !== 'import' && keyword !== 'export') || text(i - 1) === '.') {
      continue;
    }

    while (newline >= 0 && newline < tokens[i].index!) {
      line++;
      newline = source.indexOf('\n', newline + 1);
    }
    if (keyword === 'import' && text(i + 1) === '(') {
      if (isString(i + 2)) {
        imports.push({ specifier: text(i + 2)!.slice(1, -1), line, kind: 'dynamic' });
      }
      continue;
    }

    const binding = staticImportAt(tokens, keyword, i + 1);
    if (binding) {
      imports.push({ ...binding, line });
    }
  }
  return imports;
}

export function readImports(root: string, file: string) {
  return classifiedImportsOf(readFileSync(resolve(root, file), 'utf8'));
}

export const entryPaths = {
  total: 'src/agent/index.ts',
  errors: 'src/agent/errors.ts',
  host: 'src/agent/host.ts',
  tools: 'src/agent/tools/index.ts',
  client: 'src/agent/client/index.ts',
  cli: 'src/cli/main.ts',
  server: 'src/server/index.ts',
  generate: 'src/agent/application/kernel/generate.ts',
  loop: 'src/agent/runtime/loop/agent-loop.ts',
  kernel: 'src/agent/application/kernel/kernel.ts',
} as const;

function dependencyLabel(specifier: string): string {
  if (isBuiltin(specifier)) {
    return specifier;
  }
  if (specifier.startsWith('@')) {
    return specifier.split('/').slice(0, 2).join('/');
  }
  return specifier.split('/')[0] ?? specifier;
}

export function analyzeEntry(entry: string, importsOf: (file: string) => ClassifiedImport[]) {
  const paths = new Map<string, string[]>([[entry, [entry]]]);
  const queue = [entry];
  const edgeCounts: Record<ModuleImportKind, number> = { type: 0, value: 0, reexport: 0, dynamic: 0 };
  const external = new Map<string, { specifier: string; kind: ModuleImportKind; path: string[] }>();
  const dynamic: Array<{ specifier: string; path: string[]; kind: ModuleImportKind }> = [];
  const typeEdges: Array<{ specifier: string; path: string[] }> = [];

  for (const file of queue) {
    const filePath = paths.get(file)!;
    for (const item of importsOf(file)) {
      edgeCounts[item.kind]++;
      const path = [...filePath, item.specifier];
      if (item.kind === 'type') {
        typeEdges.push({ specifier: item.specifier, path });
        if (!item.specifier.startsWith('.') && !item.specifier.startsWith('#')) {
          external.set(`type:${item.specifier}`, { specifier: item.specifier, kind: item.kind, path });
        }
        continue;
      }
      if (item.kind === 'dynamic') {
        dynamic.push({ specifier: item.specifier, path, kind: item.kind });
        if (!item.specifier.startsWith('.') && !item.specifier.startsWith('#')) {
          external.set(`dynamic:${item.specifier}`, { specifier: item.specifier, kind: item.kind, path });
        }
        continue;
      }
      const target = resolveImport(file, item.specifier);
      if (target) {
        if (!paths.has(target)) {
          paths.set(target, [...filePath, target]);
          queue.push(target);
        }
        continue;
      }

      const key = dependencyLabel(item.specifier);
      if (!external.has(key)) {
        external.set(key, { specifier: item.specifier, kind: item.kind, path });
      }
    }
  }

  const sortedFiles = [...paths.keys()].sort();
  return {
    entry,
    staticFilesCount: sortedFiles.length,
    staticFiles: sortedFiles,
    paths: Object.fromEntries(paths),
    edgeCounts,
    externalDependencies: [...external.values()].sort((a, b) => a.specifier.localeCompare(b.specifier)),
    dynamicImports: dynamic.sort((a, b) => a.specifier.localeCompare(b.specifier)),
    typeDependencies: typeEdges.sort((a, b) => a.specifier.localeCompare(b.specifier)),
  };
}
