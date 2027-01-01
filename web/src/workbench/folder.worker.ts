import ignore from 'ignore';
import { archive, documentsAccept, MB, raster, validPath } from '@shared/documents.ts';
import { gitFolder, type Directory } from './gitFolder.ts';

type Action = { path?: string; filename?: string; query?: string; view?: string; offset?: number };
type Rule = { prefix: string; match: ReturnType<typeof ignore> };
type Entry = { path: string; file?: Awaited<ReturnType<Directory['getFileHandle']>> };
const denied = /^(?:\.|node_modules$|__MACOSX$|__pycache__$|venv$|dist$|build$|target$|coverage$|out$|bower_components$|vendor$|id_(rsa|ed25519|dsa|ecdsa)(\.|$)|credentials?(\.|$)|secrets?(\.|$)|service[-_]?account.*\.json$)|\.(pem|p12|pfx|key|keystore|jks|kdbx|sqlite3?|db|exe|dll|so|dylib|bin|class|pyc|o|wasm)$/i;
const text = new Set(documentsAccept.split(',').filter((ext) => !archive.test(ext) && !/^\.(pdf|xlsx|pptx|docx)$/.test(ext)));
const extraText = /(^|\/)(readme|license|dockerfile|makefile|go\.mod|cargo\.lock)$|\.(mts|cts|cjs|gradle|kt|swift|dart|lua|r|bash|proto|properties|conf|cfg|graphql|yaml|hpp|cc|sql|scala|ex|exs|ps1|bat|less|sass|styl|pl|jl|mdx|jsonc|tsconfig)$/i;
const plain = (path: string) => text.has('.' + path.split('.').at(-1)?.toLowerCase()) || extraText.test(path);
function allowed(path: string, dir: boolean, rules: Rule[]) {
  if (!validPath(path) || denied.test(path.split('/').at(-1)!)) return false;
  for (const { prefix, match } of rules) {
    const decision = match.test(path.slice(prefix.length) + (dir ? '/' : ''));
    if (decision.ignored || decision.unignored) return !decision.ignored;
  }
  return true;
}
async function rulesFor(folder: Directory, prefix: string, rules: Rule[]) {
  let handle: NonNullable<Entry['file']>;
  try {
    handle = await folder.getFileHandle('.gitignore');
  } catch (e) {
    if (e instanceof DOMException && e.name === 'NotFoundError') return rules;
    throw e;
  }
  const file = await handle.getFile();
  if (file.size > 256 * 1024) throw new Error('忽略规则文件过大，请缩小选择范围。');
  return [{ prefix, match: ignore().add(await file.text()) }, ...rules];
}
async function locate(root: Directory, path: string, directory: boolean) {
  if (path && !validPath(path)) throw new Error('请使用文件夹内的相对路径。');
  let folder = root, prefix = '';
  let rules: Rule[] = [];
  const parts = path ? path.split('/') : [];
  const name = directory ? undefined : parts.pop();
  for (const part of parts) {
    rules = await rulesFor(folder, prefix, rules);
    if (!allowed(prefix + part, true, rules)) throw new Error('该目录已排除。');
    folder = await folder.getDirectoryHandle(part);
    prefix += part + '/';
  }
  if (name) {
    rules = await rulesFor(folder, prefix, rules);
    if (!allowed(path, false, rules)) throw new Error('该文件已排除。');
  }
  return { folder, prefix, rules, name };
}
async function* walk(folder: Directory, prefix: string, parents: Rule[], recursive: boolean): AsyncGenerator<Entry> {
  const rules = await rulesFor(folder, prefix, parents);
  for await (const child of folder.values()) {
    const path = prefix + child.name;
    if (!allowed(path, child.kind === 'directory', rules)) continue;
    if (child.kind === 'directory') {
      yield { path };
      if (recursive) yield* walk(await folder.getDirectoryHandle(child.name), path + '/', rules, true);
    } else yield { path, file: await folder.getFileHandle(child.name) };
  }
}

// A worker belongs to one grant. No searchable text is persisted outside that grant.
type Indexed = { size: number; time: number; lower: string; digest: string };
const index = new Map<string, Indexed>();
let weight = 0;
let lastRun = '';
let revision: Awaited<ReturnType<typeof gitFolder>> | undefined;
const versions = new Map<string, string>();
async function digest(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}
function pin(path: string, hash: string) {
  const prior = versions.get(path);
  if (prior && prior !== hash) throw new Error(`${path} 在本轮阅读中已修改，请重新发起分析。`);
  versions.set(path, hash);
}
function forget(path: string) {
  const prior = index.get(path);
  if (prior) weight -= prior.lower.length * 2;
  index.delete(path);
}
async function matchText(path: string, file: File, needle: string) {
  const previous = index.get(path);
  // Metadata can rule out unchanged negatives. Never return a cached hit without checking its bytes.
  if (previous && previous.size === file.size && previous.time === file.lastModified && !previous.lower.includes(needle)) {
    if (versions.has(path)) pin(path, previous.digest);
    return;
  }
  const bytes = await file.arrayBuffer();
  const content = new TextDecoder().decode(bytes);
  const lower = content.toLowerCase();
  const hash = await digest(bytes);
  if (versions.has(path)) pin(path, hash);
  forget(path);
  index.set(path, { size: file.size, time: file.lastModified, lower, digest: hash });
  weight += lower.length * 2;
  while (weight > 32 * MB || index.size > 12000) forget(index.keys().next().value!);
  if (content.includes('\0') || !lower.includes(needle)) return;
  pin(path, hash);
  return content;
}
async function run(root: Directory, { path = '', filename, query, view, offset = 0 }: Action) {
  const listing = !path || view === 'list' || !!filename;
  const { folder, prefix, rules, name } = await locate(root, path, listing);
  if (name && !query) {
    if (!plain(path) && !raster.test(path) && !/\.(pdf|docx|xlsx|pptx)$/i.test(path))
      throw new Error('工作区不支持读取此格式，请单独添加附件。');
    const file = await (await folder.getFileHandle(name)).getFile();
    if (file.size > 16 * MB) throw new Error('工作区单文件上限为 16 MiB，请单独添加大文件。');
    const bytes = await file.arrayBuffer();
    const hash = await digest(bytes);
    pin(path, hash);
    return { kind: 'file', hash, file: new File([bytes], name, { type: file.type, lastModified: file.lastModified }) };
  }
  const entries = name ? [{ path, file: await folder.getFileHandle(name) }] : walk(folder, prefix, rules, !!query || !!filename || view === 'snapshot');
  const files: ({ path: string } | { directory: string })[] = [];
  const snapshot: { file: File; path: string }[] = [];
  const hits: { path: string; line: number; excerpt: string }[] = [];
  const needle = query?.toLowerCase();
  let matched = 0, scanned = 0, bytes = 0, incomplete = false;
  for await (const item of entries) {
    if (filename && !item.path.toLowerCase().includes(filename.toLowerCase())) continue;
    if (view === 'snapshot') {
      if (item.file) snapshot.push({ path: item.path, file: await item.file.getFile() });
      continue;
    }
    if (!needle) {
      if (matched++ < offset) continue;
      if (files.length === 30) return { kind: 'list', files, next: offset + files.length };
      files.push(item.file ? { path: item.path } : { directory: item.path });
      continue;
    }
    if (!item.file) continue;
    if (!plain(item.path)) { incomplete = true; continue; }
    const file = await item.file.getFile();
    if (file.size > 2 * MB) { incomplete = true; continue; }
    bytes += file.size;
    if (++scanned > 3000 || bytes > 64 * MB) { incomplete = true; break; }
    const content = await matchText(item.path, file, needle);
    if (content === undefined) continue;
    for (const [i, line] of content.split(/\r?\n/).entries()) {
      const at = line.toLowerCase().indexOf(needle);
      if (at < 0 || matched++ < offset) continue;
      if (hits.length === 10) return { kind: 'search', hits, next: offset + hits.length, incomplete: true };
      hits.push({ path: item.path, line: i + 1, excerpt: line.slice(Math.max(0, at - 100), at + 300) });
    }
  }
  if (view === 'snapshot') return { kind: 'snapshot', files: snapshot };
  return query ? { kind: 'search', hits, incomplete } : { kind: 'list', files };
}
self.onmessage = async ({ data }) => {
  if (data.clearIndex) {
    index.clear();
    weight = 0;
    return;
  }
  try {
    if (data.action.view === 'bind') {
      revision = await gitFolder(data.root, data.action.revision);
      self.postMessage({ kind: 'bound', commit: revision.commit });
      return;
    }
    if (lastRun !== data.run) { versions.clear(); lastRun = data.run; }
    self.postMessage(await run(revision?.tree ?? data.root, data.action));
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    if (data.action.view === 'bind') message = '无法打开该提交，请选择含 .git 目录的仓库并检查提交编号。';
    else if (error instanceof DOMException) {
      if (error.name === 'NotFoundError') message = '文件或目录已删除或移动，历史引用不受影响。';
      else if (error.name === 'NotAllowedError') message = '目录读取权限已失效，请断开后重新授权。';
      else message = '无法访问文件，请检查目录权限和文件是否被修改。';
    }
    self.postMessage({ kind: 'error', message: message.slice(0, 480) });
  }
};
