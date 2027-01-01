import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
import type { SkillDefinition } from '#agent/protocol/types.ts';

const limit = 16 * 1024 * 1024;
const fields = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[\p{L}\p{N}_.-]+$/u),
  description: z.string().trim().min(1),
  category: z.string().optional(),
  tags: z.array(z.string()).optional(),
  conditions: z.string().optional(),
  triggers: z.array(z.string()).optional(),
  allowedModes: z.array(z.string()).optional(),
  recommendedTools: z.array(z.string()).optional(),
});
export type Files = Record<string, string>;
export function digest(definition: SkillDefinition, files: Files) {
  return createHash('sha256')
    .update(JSON.stringify([definition, Object.entries(files).sort(([a], [b]) => a.localeCompare(b))]))
    .digest('hex');
}

function valid(path: string) {
  if (
    !path ||
    path.includes('\\') ||
    path.includes(':') ||
    path.includes('\0') ||
    path.split('/').some((s) => !s || s === '..' || s === '.')
  ) {
    throw Error('非法包路径：' + path);
  }
}
async function unpack(files: Files) {
  const entries = new Map<string, Buffer>();
  let total = 0;
  function check(path: string, bytes: number) {
    valid(path);
    total += bytes;
    if (total > limit) {
      throw Error('技能包解压后不能超过 16 MiB');
    }
  }
  const names = Object.keys(files);
  if (names.length === 1 && names[0].toLowerCase().endsWith('.zip')) {
    const { unzipSync } = await import('fflate');
    const archive = unzipSync(Buffer.from(files[names[0]], 'base64'), {
      filter: (f) => {
        if (f.name.endsWith('/')) {
          return false;
        }
        check(f.name, f.originalSize);
        return true;
      },
    });
    for (const [path, bytes] of Object.entries(archive)) {
      entries.set(path, Buffer.from(bytes));
    }
  } else {
    for (const [path, data] of Object.entries(files)) {
      const buf = Buffer.from(data, 'base64');
      check(path, buf.byteLength);
      entries.set(path, buf);
    }
  }
  return entries;
}

export async function packages(files: Files) {
  const entries = await unpack(files);
  const roots = [...entries.keys()]
    .filter((n) => /(^|\/)SKILL\.md$/.test(n))
    .map((n) => n.slice(0, -8))
    .sort((a, b) => b.length - a.length);
  if (!roots.length) {
    throw Error('请选择 SKILL.md、技能目录或 ZIP');
  }
  const { parse } = await import('yaml');
  return roots.map((prefix) => {
    const text = new TextDecoder('utf-8', { fatal: true })
      .decode(entries.get(prefix + 'SKILL.md'))
      .replaceAll('\r\n', '\n');
    const header = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
    if (!header) {
      throw Error(prefix + 'SKILL.md 缺少 YAML 头');
    }
    const definition: SkillDefinition = {
      ...fields.parse(parse(header[1], { maxAliasCount: 0 })),
      instructions: text.slice(header[0].length).trim(),
      source: 'imported',
    };
    if (!definition.instructions) {
      throw Error(definition.name + ' 的正文为空');
    }
    const assets: Files = Object.create(null);
    for (const [path, bytes] of entries) {
      if (path !== prefix + 'SKILL.md' && roots.find((r) => path.startsWith(r)) === prefix) {
        assets[path.slice(prefix.length)] = bytes.toString('base64');
      }
    }
    return { definition, files: assets, prefix };
  });
}

export async function readPackage(path: string): Promise<Files> {
  if ((await stat(path)).isFile()) {
    return { [path.split(sep).at(-1)!]: (await readFile(path)).toString('base64') };
  }
  const files: Files = Object.create(null);
  let total = 0;
  async function visit(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(file);
      } else if (entry.isFile()) {
        total += (await stat(file)).size;
        if (total > limit) {
          throw Error('技能目录超过 16 MiB');
        }
        files[relative(path, file).split(sep).join('/')] = (await readFile(file)).toString('base64');
      }
    }
  }
  await visit(path);
  return files;
}
