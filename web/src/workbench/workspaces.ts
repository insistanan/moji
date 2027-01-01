import { createStore, del, entries, get, set } from 'idb-keyval';
import { MB, validatePlan, type DocumentHandle, type UploadPlan } from '@shared/documents.ts';
import { describe, request } from '../api/index.ts';
import { documentLimits, saveDocument, type InputFile, type LocalDocument } from './documents.ts';

type Job = {
  key: string; id: string; run: string;
  action: { path?: string; query?: string; filename?: string; offset?: number; view?: string };
};
type Result =
  | { kind: 'file'; file: File; hash: string }
  | { kind: 'list' | 'search' }
  | { kind: 'bound'; commit: string }
  | { kind: 'snapshot'; files: { path: string; file: File }[] }
  | { kind: 'error'; message: string };

type Saved = { root: FileSystemDirectoryHandle; commit?: string };
type Permission = { requestPermission: (options: { mode: 'read' }) => Promise<PermissionState> };
const picker = (window as Window & {
  showDirectoryPicker?: (options: { mode: 'read' }) => Promise<FileSystemDirectoryHandle>;
}).showDirectoryPicker;
export const chooseDirectory = picker?.bind(window);
let store: ReturnType<typeof createStore> | undefined;
const handles = () => store ??= createStore('moji-directory-handles', 'folders');
export async function recentFolders() {
  return (await entries<string, Saved>(handles())).map(([id, value]) => ({ id, ...value }));
}
export async function permit(root: FileSystemDirectoryHandle) {
  const access = await (root as FileSystemDirectoryHandle & Permission).requestPermission({ mode: 'read' });
  if (access !== 'granted') throw new Error('未获得只读权限，请重新选择文件夹。');
  return root;
}
export async function forgetFolder(id: string) { await del(id, handles()); }
function createWorker() {
  return new Worker(new URL('./folder.worker.ts', import.meta.url), { type: 'module' });
}
function execute(worker: Worker, root: FileSystemDirectoryHandle, run: string, action: Job['action'] & { revision?: string }, signal: AbortSignal) {
  return new Promise<Result>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      worker.terminate();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.onerror = () => {
      signal.removeEventListener('abort', abort);
      worker.terminate();
      reject(new Error('无法读取文件夹，请重新关联。'));
    };
    worker.onmessage = ({ data }) => {
      signal.removeEventListener('abort', abort);
      resolve(data);
    };
    worker.postMessage({ root, run, action });
  });
}
export async function snapshot(root: FileSystemDirectoryHandle, signal: AbortSignal): Promise<InputFile> {
  const worker = createWorker();
  try {
    const result = await execute(worker, root, '', { view: 'snapshot' }, signal);
    if (result.kind === 'error') throw new Error(result.message);
    if (result.kind !== 'snapshot') throw new Error('未能创建快照。');
    return { root: root.name, files: result.files };
  } finally {
    worker.terminate();
  }
}

type Mount = Saved & {
  worker: Worker;
  controller: AbortController;
  run: string;
  bytes: number;
  calls: number;
  copies: Map<string, DocumentHandle>;
};
const mounts = new Map<string, Mount>();
const listeners = new Set<() => void>();
export function observeFolders(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function connected(id: string) { return mounts.has(id); }
let token: string;
let polling = false;
function remove(id: string) {
  const mount = mounts.get(id);
  if (!mount) return;
  mount.controller.abort();
  mount.worker.terminate();
  mounts.delete(id);
  for (const notify of listeners) notify();
}
export async function disconnect(id: string) {
  if (!mounts.has(id)) return;
  remove(id);
  await request('workspaces/close', { token, id });
}
async function upload(file: File, signal: AbortSignal) {
  const plan: UploadPlan = { kind: 'file', name: file.name, entries: [{ path: file.name, size: file.size }] };
  validatePlan(plan, await documentLimits());
  const doc: LocalDocument = { plan, data: file, snapshot: { ...plan, warnings: [] }, listeners: new Set() };
  const cancel = () => doc.cancel?.();
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await saveDocument(doc);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
async function respond({ id, run, action }: Job) {
  const mount = mounts.get(id);
  if (!mount) throw new Error('工作区已断开。');
  if (mount.run !== run) {
    mount.run = run;
    mount.bytes = mount.calls = 0;
    mount.copies.clear();
  }
  if (++mount.calls > 80) throw new Error('本轮读取次数已达上限，请缩小分析范围。');
  if (action.view && !['list', 'outline', 'text', 'source', 'visual'].includes(action.view))
    throw new Error('此操作不在授权范围内。');
  const signal = AbortSignal.any([mount.controller.signal, AbortSignal.timeout(55000)]);
  const result = await execute(mount.worker, mount.root, run, action, signal).catch((error) => {
    remove(id);
    throw error;
  });
  signal.throwIfAborted();
  if (result.kind === 'snapshot' || result.kind === 'bound') throw new Error('此操作不在授权范围内。');
  if (result.kind !== 'file') return result;
  const path = action.path!;
  let doc = mount.copies.get(path);
  if (!doc) {
    mount.bytes += result.file.size;
    if (mount.bytes > 32 * MB || mount.copies.size >= 30) throw new Error('本轮文件读取额度已用完，请缩小分析范围。');
    doc = await upload(result.file, signal);
    mount.copies.set(path, doc);
  }
  return { kind: 'file', doc };
}
const busy = new Set<string>();
async function answer(job: Job) {
  const mount = mounts.get(job.id);
  busy.add(job.id);
  try {
    const result = await respond(job).catch((e) => ({ kind: 'error', message: describe(e).slice(0, 480) }));
    if (mounts.get(job.id) === mount || result.kind === 'error') {
      await request('workspaces/reply', { token, key: job.key, result }, AbortSignal.timeout(10000));
    }
  } catch (error) {
    console.error('工作区回复失败', error);
    if (mounts.get(job.id) === mount) remove(job.id);
  } finally {
    busy.delete(job.id);
  }
}
async function listen() {
  if (polling) return;
  polling = true;
  try {
    while (mounts.size) {
      const job = await request<Job | { closed: string[] } | null>('workspaces/next', {
        token, ids: [...mounts.keys()], busy: [...busy],
      }, AbortSignal.timeout(35000));
      if (!job) continue;
      if ('closed' in job) {
        for (const id of job.closed) remove(id);
      } else {
        void answer(job);
      }
    }
  } catch (error) {
    console.error('工作区连接中断', error);
    for (const id of mounts.keys()) remove(id);
  } finally {
    polling = false;
  }
}
export function clearSearchCache(id: string) {
  const mount = mounts.get(id);
  if (!mount) throw new Error('工作区已断开。');
  mount.worker.postMessage({ clearIndex: true });
}
export async function connectFolder(root: FileSystemDirectoryHandle, signal: AbortSignal,
  options: { revision?: string; remember?: boolean; reconnect?: DocumentHandle; session?: string } = {}) {
  const { revision, remember, reconnect, session } = options;
  token ??= crypto.randomUUID();
  const worker = createWorker();
  let commit: string | undefined;
  try {
    if (reconnect) {
      const saved = await get<Saved>(reconnect.id, handles());
      if (saved && !await saved.root.isSameEntry(root)) throw new Error('这不是原来的目录，请作为新工作区添加。');
    }
    if (revision) {
      const result = await execute(worker, root, '', { view: 'bind', revision }, AbortSignal.any([signal, AbortSignal.timeout(30000)]));
      if (result.kind !== 'bound') throw new Error(result.kind === 'error' ? result.message : '无法打开 Git 仓库。');
      commit = result.commit;
    }
    const doc = await request<DocumentHandle>('workspaces/open', {
      name: root.name.normalize('NFC'), token, commit, reconnect, session,
    }, signal);
    mounts.set(doc.id, {
      root, worker, commit, controller: new AbortController(), run: '', bytes: 0, calls: 0, copies: new Map(),
    });
    try {
      if (remember) await set(doc.id, { root, commit }, handles());
      signal.throwIfAborted();
    } catch (error) {
      await disconnect(doc.id);
      throw error;
    }
    for (const notify of listeners) notify();
    void listen();
    return doc;
  } catch (error) {
    worker.terminate();
    throw error;
  }
}
export async function currentFile(id: string, path: string, signal: AbortSignal) {
  const mount = mounts.get(id);
  if (!mount) throw new Error('请先重新连接文件夹。');
  // Comparison is local, separate from the model's pinned run and Git tree.
  const worker = createWorker();
  try {
    const result = await execute(worker, mount.root, '', { path }, AbortSignal.any([signal, mount.controller.signal]));
    if (result.kind !== 'file') throw new Error(result.kind === 'error' ? result.message : '无法读取本地文件。');
    return result.file;
  } finally { worker.terminate(); }
}
