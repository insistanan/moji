import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { host } from './target.mjs';

async function download(name) {
  const url = `https://nodejs.org/dist/${process.version}/${name}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`下载失败：${url} (${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

export async function nodeRuntime(temp, { platform, arch }) {
  if (platform === host.platform && arch === host.arch) {
    const bin = dirname(process.execPath);
    const license = [join(bin, 'LICENSE'), join(bin, '../LICENSE'), join(bin, '../share/doc/node/LICENSE'),
      '/usr/share/doc/nodejs/copyright'].find(file => existsSync(file));
    if (license) return { binary: process.execPath, license };
  }
  const windows = platform === 'win32';
  const dir = `node-${process.version}-${windows ? 'win' : platform}-${arch}`;
  const filename = `${dir}.${windows ? 'zip' : 'tar.gz'}`;
  const [checksums, archive] = await Promise.all([download('SHASUMS256.txt'), download(filename)]);
  const digest = createHash('sha256').update(archive).digest('hex');
  if (!checksums.toString('utf8').split(/\r?\n/).some(line => line.trim() === `${digest}  ${filename}`))
    throw new Error(`${filename} 与 Node.js 官方 SHA-256 清单不符`);
  const executable = windows ? 'node.exe' : 'bin/node';
  writeFileSync(join(temp, filename), archive);
  execFileSync(windows ? 'tar.exe' : 'tar', ['-xf', filename, `${dir}/${executable}`, `${dir}/LICENSE`], { cwd: temp });
  return { binary: join(temp, dir, executable), license: join(temp, dir, 'LICENSE') };
}
