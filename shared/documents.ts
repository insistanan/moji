import { z } from 'zod';

export const MB = 1024 * 1024;
export const defaults = {
  file: 256 * MB,
  bundle: 1024 * MB,
  expanded: 2048 * MB,
  files: 5000,
  attachments: 25,
  pages: 2500,
  depth: 2,
  chunk: 4 * MB,
};
export type Limits = typeof defaults;
export const archive = /\.(zip|7z|rar|tar|gz|xz|bz2|tgz|tbz2?|txz)$/i;
export const volume = /\.(?:7z|zip)\.\d{3,}|\.part\d+\.rar$|\.[rz]\d{2,}$/i;
export const documentsAccept =
  '.pdf,.docx,.xlsx,.pptx,.zip,.7z,.rar,.tar,.tgz,.gz,.xz,.bz2,.txz,.tbz,.tbz2,.html,.htm,.md,.markdown,.txt,.csv,.json,.jsonl,.tsv,.log,.py,.js,.ts,.jsx,.tsx,.css,.xml,.yaml,.yml,.java,.c,.cpp,.h,.rs,.go,.sql,.toml,.vue,.svelte,.svg,.mjs,.cs,.rb,.php,.sh,.scss,.ini,.tex,.rst,.ipynb';
export const raster = /\.(png|jpe?g|gif|webp|svg)$/i;

// 只用于虚拟目录；不拼接到宿主机路径。
export function validPath(path: string) {
  if (!path || path.length > 768 || path !== path.normalize('NFC')) return false;
  const components = path.split('/');
  return (
    components.length <= 32 &&
    components.every(
      (name) =>
        name.length > 0 &&
        name.length <= 255 &&
        !/[. ]$/.test(name) &&
        !/[\\:*?"<>|\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(name) &&
        !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name) &&
        !/%(?:2e|2f|5c|00|3a|25)/i.test(name)
    )
  );
}
export const entryPath = z.string().refine(validPath, '附件路径无效或超出所选目录。');
const name = entryPath.refine((s) => !s.includes('/'), '文件名不能包含路径。');
// Only live directory references have no uploaded members; saved packages are always non-empty.
export const documentRef = z.object({ id: z.uuid(), name, count: z.number().int().nonnegative() });
export const documentHandle = documentRef.extend({ ticket: z.uuid() });
export type DocumentRef = z.infer<typeof documentRef>;
export type DocumentHandle = z.infer<typeof documentHandle>;
export type DocumentLocation = {
  id: string; path: string; page: number; line?: number; source?: boolean;
  version?: string; excerpt?: string;
};
export const uploadPlan = z.object({
  name,
  kind: z.enum(['file', 'folder', 'volumes']),
  skipped: z.boolean().optional(),
  entries: z.array(z.object({ path: entryPath, size: z.number().int().nonnegative() })).min(1),
});
export type UploadPlan = z.infer<typeof uploadPlan>;
export function validatePlan(plan: UploadPlan, limits: Limits) {
  if (plan.entries.length > limits.files) throw new Error(`最多添加 ${limits.files} 个文件。`);
  const single = plan.kind === 'file';
  if (single && (plan.entries.length !== 1 || plan.entries[0].path !== plan.name)) throw new Error('原件名称不匹配。');
  if (!single && !/\.zip$/i.test(plan.name)) throw new Error('资料包需要 ZIP 文件名。');
  const bundle = !single || archive.test(plan.name);
  const seen = new Set<string>();
  let total = 0;
  for (const { path, size } of plan.entries) {
    if (seen.has(path.toLowerCase())) throw new Error(`文件名重复：${path}`);
    seen.add(path.toLowerCase());
    if (plan.kind === 'volumes' && path.includes('/')) throw new Error('分卷必须位于同一目录。');
    if ((plan.kind === 'folder' || !bundle) && size > limits.file)
      throw new Error(`单文件不能超过 ${limits.file / MB} MiB。`);
    total += size;
  }
  for (const path of seen) {
    const parts = path.split('/');
    while (parts.length > 1) {
      parts.pop();
      if (seen.has(parts.join('/'))) throw new Error('文件与文件夹同名。');
    }
  }
  if (!total) throw new Error('附件为空。');
  if (total > limits.bundle) throw new Error(`资料包不能超过 ${limits.bundle / MB} MiB。`);
  return total;
}
export type CatalogEntry = {
  path: string;
  pages: number;
  size: number;
  state: string;
  outline?: string;
  problem?: string;
};
export type Catalog = { entries: CatalogEntry[]; warnings: string[]; pending: number; total: number; error?: string };
export type Excerpt = {
  path: string;
  page: number;
  label: string;
  line: number;
  text: string;
  pictures: number;
  source: boolean;
  next?: number;
  pages: number;
};
export type Hit = { id: string; path: string; page: number; line: number; excerpt: string };
export type Matches = { hits: Hit[]; next?: number; incomplete: boolean };
