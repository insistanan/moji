import {
  archive,
  documentsAccept,
  defaults,
  uploadPlan,
  validPath,
  validatePlan,
  volume,
  type DocumentHandle,
  type Limits,
  type UploadPlan,
} from '../../../shared/documents.ts';
import { ApiError, request } from '../api.ts';
export { documentsAccept } from '../../../shared/documents.ts';

type Group = { root: string; files: { file: File; path: string }[]; skipped?: boolean; volumes?: boolean };
export type InputFile = File | Group;
type Ticket = { id: string; ticket: string };
export type LocalDocument = {
  snapshot: { name: string; entries: UploadPlan['entries']; warnings: string[] };
  plan: UploadPlan;
  data: Blob;
  password?: string;
  upload?: Ticket;
  saved?: DocumentHandle;
  progress?: string;
  cancel?: () => void;
  listeners: Set<() => void>;
};
let config: Limits | undefined;
export async function documentLimits() {
  return (config ??= await request<Limits>('documents/limits'));
}
export function attachmentLimit() {
  return config?.attachments ?? defaults.attachments;
}
function checked(value: string) {
  const name = value.normalize('NFC');
  if (!validPath(name)) throw new Error(`无法导入此路径：${value.slice(0, 100)}`);
  return name;
}
function hidden(name: string) {
  return name.startsWith('.') || /^(?:node_modules|__MACOSX)$/i.test(name);
}
export function directory(files: File[]): Group {
  const root = files[0]?.webkitRelativePath.split('/')[0];
  if (!root) throw new Error('无法读取文件夹，请改用压缩包。');
  const entries = [];
  for (const file of files) {
    if (!file.webkitRelativePath.startsWith(root + '/')) throw new Error('请选择同一目录内的文件。');
    const path = file.webkitRelativePath.slice(root.length + 1);
    if (!path.split('/').some(hidden)) entries.push({ file, path: checked(path) });
  }
  return { root: checked(root), files: entries, skipped: files.length !== entries.length };
}
export async function dropped(data: DataTransfer): Promise<InputFile[]> {
  const roots = Array.from(data.items)
    .filter((i) => i.kind === 'file')
    .map((i) => i.webkitGetAsEntry?.());
  if (!roots.some((entry) => entry?.isDirectory)) return Array.from(data.files);
  const result: InputFile[] = [];
  const limits = await documentLimits();
  for (const root of roots) {
    if (!root) throw new Error('无法读取拖入的项目。');
    const rootPath = root.fullPath;
    const files: Group['files'] = [];
    let skipped = false;
    async function visit(item: FileSystemEntry, parent: string) {
      if (item !== root && item.fullPath !== rootPath + '/' + parent + item.name)
        throw new Error('文件不在所选目录中。');
      if (item !== root && hidden(item.name)) {
        skipped = true;
        return;
      }
      const path = checked(parent + item.name);
      if (item.isFile) {
        if (files.length >= limits.files) throw new Error(`一个文件夹最多 ${limits.files} 个文件。`);
        const file = await new Promise<File>((ok, fail) => (item as FileSystemFileEntry).file(ok, fail));
        files.push({ file, path });
      } else if (item.isDirectory) {
        const reader = (item as FileSystemDirectoryEntry).createReader();
        for (;;) {
          const entries = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
          if (!entries.length) break;
          for (const child of entries) await visit(child, item === root ? '' : path + '/');
        }
      } else throw new Error('仅支持普通文件和文件夹。');
    }
    await visit(root, '');
    if (!files.length) throw new Error('文件夹为空。');
    result.push(root.isDirectory ? { root: checked(root.name), files, skipped } : files[0].file);
  }
  return result;
}
export function groupVolumes(input: InputFile[]): InputFile[] {
  const groups = new Map<string, { file: File; index: number }[]>();
  const normal: InputFile[] = [];
  const names = new Set(input.filter((i): i is File => i instanceof File).map((f) => f.name.toLowerCase()));
  for (const item of input) {
    if (!(item instanceof File)) {
      normal.push(item);
      continue;
    }
    const name = item.name.toLowerCase();
    const match = /^(.*)\.(7z|zip)\.(\d+)$/.exec(name);
    const part = /^(.*)\.part(\d+)\.rar$/.exec(name);
    const old = /^(.*)\.([rz])(\d{2,})$/.exec(name);
    let key = '',
      index = 0;
    if (match) {
      key = match[1] + '.' + match[2];
      index = Number(match[3]);
    } else if (part) {
      key = part[1] + '.rar';
      index = Number(part[2]);
    } else if (old) {
      key = old[1] + (old[2] === 'r' ? '.rar' : '.zip');
      index = Number(old[3]) + (old[2] === 'r' ? 2 : 1);
    } else if (name.endsWith('.rar') && names.has(name.slice(0, -4) + '.r00')) {
      key = name;
      index = 1;
    } else if (name.endsWith('.zip') && names.has(name.slice(0, -4) + '.z01')) {
      key = name;
      index = Number.MAX_SAFE_INTEGER;
    } else {
      normal.push(item);
      continue;
    }
    const list = groups.get(key) ?? [];
    list.push({ file: item, index });
    groups.set(key, list);
  }
  for (const [root, items] of groups) {
    items.sort((a, b) => a.index - b.index);
    const last = items.at(-1)!;
    const zip = last.index === Number.MAX_SAFE_INTEGER;
    if (
      items.some((m, i) => m.index !== i + 1 && m.index !== Number.MAX_SAFE_INTEGER) ||
      (!zip && /\.z\d+$/i.test(items[0].file.name))
    )
      throw new Error(`${root} 的分卷不完整。`);
    if (zip) items.unshift(items.pop()!);
    normal.push({ root, volumes: true, files: items.map(({ file }) => ({ path: checked(file.name), file })) });
  }
  return normal;
}
export async function prepareDocument(input: InputFile): Promise<LocalDocument> {
  const limits = await documentLimits();
  const single = input instanceof File;
  if (
    single &&
    !archive.test(input.name) &&
    !documentsAccept.split(',').includes('.' + input.name.split('.').at(-1)?.toLowerCase())
  )
    throw new Error('暂不支持该文件格式。');
  const files = single ? [{ path: checked(input.name), file: input }] : input.files;
  if (!files.length) throw new Error('没有可导入的文件。');
  const plan = uploadPlan.parse({
    name: single ? input.name.normalize('NFC') : checked(input.root) + '.zip',
    kind: single ? 'file' : input.volumes ? 'volumes' : 'folder',
    skipped: !single && !!input.skipped,
    entries: files.map(({ file, path }) => ({ path, size: file.size })),
  });
  validatePlan(plan, limits);
  return {
    plan,
    data: single ? input : new Blob(files.map((f) => f.file)),
    listeners: new Set(),
    snapshot: { name: plan.name, entries: plan.entries, warnings: plan.skipped ? ['已跳过隐藏项目和依赖目录。'] : [] },
  };
}
export function canUnlock(doc: LocalDocument) {
  return (
    doc.plan.kind === 'volumes' ||
    (doc.plan.kind === 'file' && (archive.test(doc.plan.name) || volume.test(doc.plan.name)))
  );
}
export async function saveDocument(doc: LocalDocument) {
  if (doc.saved) return doc.saved;
  if (doc.cancel) throw new Error('附件正在上传。');
  const job = new AbortController();
  const signal = job.signal;
  const update = (progress?: string) => {
    doc.progress = progress;
    for (const notify of doc.listeners) notify();
  };
  doc.cancel = () => job.abort();
  update('准备上传…');
  try {
    const limits = await documentLimits();
    let offset = 0;
    if (doc.upload) {
      try {
        const status = await request<{ saved: DocumentHandle } | { offset: number }>(
          'documents/status',
          doc.upload,
          signal
        );
        if ('saved' in status) {
          doc.password = undefined;
          return (doc.saved = status.saved);
        }
        offset = status.offset;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) doc.upload = undefined;
        else throw e;
      }
    }
    const ticket = (doc.upload ??= await request<Ticket>('documents/start', doc.plan, signal));
    while (offset < doc.data.size) {
      update(`上传 ${Math.floor((offset / doc.data.size) * 100)}%`);
      const chunk = doc.data.slice(offset, offset + limits.chunk, 'application/octet-stream');
      const response = await fetch('/api/documents/chunk', {
        method: 'POST',
        body: chunk,
        headers: { 'X-Document': ticket.id, 'X-Ticket': ticket.ticket, 'X-Offset': String(offset) },
        signal,
      });
      if (!response.ok) throw new Error(`上传中断（${response.status}），请重试以继续上传。`);
      offset = (await response.json()).offset;
    }
    update('正在整理文件…');
    doc.saved = await request<DocumentHandle>('documents/finish', { ...ticket, password: doc.password }, signal);
    doc.password = undefined;
    return doc.saved;
  } catch (e) {
    if (signal.aborted) throw new Error('上传已暂停，重新发送可继续。');
    throw e;
  } finally {
    doc.cancel = undefined;
    update();
  }
}
