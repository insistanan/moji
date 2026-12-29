import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';

const aliases = { '#agent/': 'src/agent/', '#server/': 'src/server/', '#tests/': 'tests/', '#examples/': 'examples/' };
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

export function importsOf(source: string): Array<{ specifier: string; line: number }> {
  const tokens = codeTokens(source);
  const text = (i: number) => tokens[i]?.[0];
  const string = (i: number) => /^["']/.test(text(i) ?? '');
  const imports: Array<{ specifier: string; line: number }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const keyword = text(i);
    if ((keyword !== 'import' && keyword !== 'export') || text(i - 1) === '.') {
      continue;
    }
    let j = i + 1;
    if (keyword === 'import' && (text(j) === '(' || string(j))) {
      if (text(j) === '(') {
        j++;
      }
    } else {
      if (text(j) === 'type') {
        j++;
      }
      if (keyword === 'import' && /^[\w$]+$/.test(text(j) ?? '') && text(j) !== 'from') {
        j++;
        if (text(j) === ',') {
          j++;
        }
      }
      if (text(j) === '{') {
        while (text(j) !== '}' && j < tokens.length) {
          j++;
        }
        j++;
      } else if (text(j) === '*') {
        j += text(j + 1) === 'as' ? 3 : 1;
      }
      if (text(j++) !== 'from') {
        continue;
      }
    }
    if (string(j)) {
      imports.push({ specifier: text(j)!.slice(1, -1), line: source.slice(0, tokens[i].index).split('\n').length });
    }
  }
  return imports;
}

export function readImports(root: string, file: string) {
  return importsOf(readFileSync(resolve(root, file), 'utf8'));
}
