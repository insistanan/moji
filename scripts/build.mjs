import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { artifact, host, version } from './package/target.mjs';
import { nodeRuntime } from './package/node.mjs';
import { windowsEntry } from './package/windows.mjs';
import { debian } from './package/debian.mjs';
import { build as buildWeb } from 'vite';
import { buildServer, stageRuntime } from './runtime.mjs';

process.chdir(resolve(import.meta.dirname, '..'));
const [server] = await Promise.all([
  buildServer(),
  buildWeb({ root: resolve('web'), build: { license: { fileName: 'THIRD-PARTY.md' } } }),
]);

async function portable(temp, target) {
  const { platform, arch } = target;
  const { windows, launcher, filename } = artifact(target);
  const root = join(temp, 'Moji');
  const runtime = join(root, 'runtime');
  const { binary, license } = await nodeRuntime(temp, target);
  stageRuntime(runtime, temp, target, server);
  copyFileSync(license, join(runtime, 'NODE-LICENSE.txt'));
  copyFileSync('scripts/portable.mjs', join(runtime, 'portable.mjs'));
  if (windows) {
    await windowsEntry(temp, binary, join(root, launcher));
  } else {
    copyFileSync(binary, join(runtime, 'node'));
    chmodSync(join(runtime, 'node'), 0o755);
    writeFileSync(join(root, launcher), '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\nexec ./runtime/node ./runtime/portable.mjs\n', { mode: 0o755 });
  }
  writeFileSync(join(root, 'README.txt'), `墨叽 ${version}

请完整解压到可写目录，运行 ${launcher}。
浏览器打开后请保留启动窗口，按 Ctrl+C 停止服务。
升级时先退出并备份 data，将整个 data 目录移到新解压的 Moji 目录中。
本地 data 包含对话、图片及明文密钥，请勿分享。
`);
  execFileSync(windows ? 'tar.exe' : 'tar', windows ? ['-a', '-cf', filename, 'Moji'] : ['-czf', filename, 'Moji'],
    { cwd: temp, stdio: 'inherit' });
  const products = [filename];
  if (platform === 'linux' && process.env.MOJI_INCLUDE_DEB === '1') products.push(debian(temp, runtime, arch));
  for (const name of products) {
    const path = resolve('release', name);
    renameSync(join(temp, name), path);
    console.log(path);
  }
}

if (process.argv.includes('--portable')) {
  const targets = [host];
  if (process.env.MOJI_INCLUDE_MACOS === '1') {
    if (host.platform !== 'linux') throw new Error('请在 Linux 上启用 MOJI_INCLUDE_MACOS。');
    targets.push({ platform: 'darwin', arch: 'arm64' }, { platform: 'darwin', arch: 'x64' });
  }
  mkdirSync('release', { recursive: true });
  for (const target of targets) {
    const temp = mkdtempSync(resolve('release', '.stage-'));
    try {
      await portable(temp, target);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
} else if (process.argv.includes('--container')) {
  mkdirSync('dist');
  stageRuntime(resolve('dist'), tmpdir(), host, server);
}
