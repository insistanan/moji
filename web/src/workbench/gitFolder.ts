import { Buffer } from 'buffer/index.js';
import { readBlob, readCommit, readTree, resolveRef } from 'isomorphic-git';
import { MB, validPath } from '@shared/documents.ts';

// isomorphic-git expects the Node buffer API. This module is only used in the folder worker.
Object.assign(globalThis, { Buffer });
export type Directory = {
  values(): AsyncIterable<{ name: string; kind: 'file' | 'directory' }>;
  getDirectoryHandle(name: string): Promise<Directory>;
  getFileHandle(name: string): Promise<{ getFile(): Promise<File> }>;
};
const missing = () => Object.assign(new Error('找不到 Git 对象。'), { code: 'ENOENT' });
function readonly() { throw new Error('Git 工作区仅支持读取。'); }

// Only the object store and ref metadata are visible to the Git reader, never the working tree or config.
function repository(root: FileSystemDirectoryHandle) {
  async function locate(path: string) {
    if (!path || !/^\.git(?:\/(?:HEAD|packed-refs|refs(?:\/.*)?|objects(?:\/.*)?))?$/.test(path) || !validPath(path))
      throw missing();
    const parts = path.split('/');
    const name = parts.pop()!;
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part);
    return { dir, name };
  }
  async function disk<T>(fn: () => Promise<T>) {
    try { return await fn(); }
    catch (e) {
      if (e instanceof DOMException && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError')) throw missing();
      throw e;
    }
  }
  async function readFile(path: string, options?: string | { encoding?: string }) {
    return disk(async () => {
      const { dir, name } = await locate(path);
      const file = await (await dir.getFileHandle(name)).getFile();
      if (file.size > 128 * MB) throw new Error('Git 对象包过大，请改用工作目录。');
      return (typeof options === 'string' ? options : options?.encoding) ? file.text() : Buffer.from(await file.arrayBuffer());
    });
  }
  async function readdir(path: string) {
    return disk(async () => {
      const { dir, name } = await locate(path);
      const folder = await dir.getDirectoryHandle(name) as FileSystemDirectoryHandle & Directory;
      const names: string[] = [];
      for await (const item of folder.values()) names.push(item.name);
      return names;
    });
  }
  async function stat(path: string) {
    return disk(async () => {
      const { dir, name } = await locate(path);
      let file: File | undefined;
      try { await dir.getDirectoryHandle(name); }
      catch (e) {
        if (!(e instanceof DOMException && e.name === 'TypeMismatchError')) throw e;
        file = await (await dir.getFileHandle(name)).getFile();
      }
      return { isDirectory: () => !file, isFile: () => !!file, isSymbolicLink: () => false,
        size: file?.size ?? 0, mtimeMs: file?.lastModified ?? 0 };
    });
  }
  const promises = { readFile, readdir, stat, lstat: stat, writeFile: readonly, mkdir: readonly, rmdir: readonly,
    unlink: readonly, symlink: readonly, readlink: readonly };
  return { fs: { promises }, gitdir: '.git', cache: {} };
}

export async function gitFolder(root: FileSystemDirectoryHandle, revision: string) {
  const repo = repository(root);
  if (revision !== 'HEAD' && !/^[a-f0-9]{40}$/.test(revision)) throw new Error('请输入完整的 40 位提交编号或 HEAD。');
  await root.getDirectoryHandle('.git');
  const commit = revision === 'HEAD' ? await resolveRef({ ...repo, ref: 'HEAD' }) : revision;
  const info = await readCommit({ ...repo, oid: commit });
  function directory(oid: string): Directory {
    const entries = readTree({ ...repo, oid }).then(({ tree }) => new Map(tree.filter((entry) =>
      (entry.mode === '100644' || entry.mode === '100755' || entry.type === 'tree') &&
      !entry.path.includes('/') && validPath(entry.path)
    ).map((entry) => [entry.path, entry])));
    return {
      async *values() {
        for (const entry of (await entries).values()) {
          yield { name: entry.path, kind: entry.type === 'tree' ? 'directory' : 'file' };
        }
      },
      async getDirectoryHandle(name) {
        const child = (await entries).get(name);
        if (child?.type !== 'tree') throw new DOMException('目录不存在', 'NotFoundError');
        return directory(child.oid);
      },
      async getFileHandle(name) {
        const child = (await entries).get(name);
        if (child?.type !== 'blob') throw new DOMException('文件不存在', 'NotFoundError');
        return { async getFile() {
          const { blob } = await readBlob({ ...repo, oid: child.oid });
          return new File([Uint8Array.from(blob)], name, { lastModified: info.commit.committer.timestamp * 1000 });
        } };
      },
    };
  }
  return { commit, tree: directory(info.commit.tree) };
}
