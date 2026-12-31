import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { build as bundle } from 'esbuild';
import { build as buildWeb } from 'vite';

process.chdir(resolve(import.meta.dirname, '..'));
const manifest = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const external = ['vite', ...new Set(['.', 'server', 'a-base-agent'].flatMap(dir => Object.keys(manifest(dir).dependencies)))];
await Promise.all([
  buildWeb({ root: resolve('web') }),
  bundle({
    entryPoints: ['server/main.ts', 'server/chat/reader.ts'], outdir: 'server/dist', entryNames: '[name]', outExtension: { '.js': '.mjs' },
    tsconfig: 'tsconfig.json', bundle: true, platform: 'node', format: 'esm', target: 'node24', external,
    logLevel: 'info',
  }),
]);

const host = { platform: process.platform, arch: process.arch };

// Vite 和 esbuild 在宿主机运行；只有隔离的生产依赖安装使用目标平台参数。
function stage(dest, { platform, arch }) {
  for (const file of ['package.json', 'package-lock.json', 'web/package.json', 'a-base-agent/package.json', 'server/package.json']) {
    mkdirSync(dirname(join(dest, file)), { recursive: true });
    copyFileSync(file, join(dest, file));
  }
  execFileSync(process.execPath, [process.env.npm_execpath, 'ci', '--omit=dev', '--include=optional',
    `--os=${platform}`, `--cpu=${arch}`, '--workspace=server', '--workspace=a-base-agent',
    '--include-workspace-root', '--no-bin-links', '--no-audit', '--no-fund', '--ignore-scripts'],
    { cwd: dest, stdio: 'inherit' });
  if (platform === 'darwin') {
    // npm 允许跳过可选依赖，但图片工具必须同时具备这两个原生包。
    for (const name of [`sharp-darwin-${arch}`, `sharp-libvips-darwin-${arch}`]) {
      if (!existsSync(join(dest, 'node_modules/@img', name, 'package.json'))) throw new Error(`缺少 @img/${name}`);
    }
  }
  // npm 的 workspace 链接在 Windows 上是指向构建机绝对路径的 junction。
  for (const name of ['a-base-agent', '@talk/server', '@talk/web']) {
    const link = join(dest, 'node_modules', name);
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(link, { recursive: true });
  }
  cpSync('web/dist', join(dest, 'web/dist'), { recursive: true });
  mkdirSync(join(dest, 'server/dist'), { recursive: true });
  for (const name of ['main.mjs', 'reader.mjs']) copyFileSync(join('server/dist',name), join(dest,'server/dist',name));
  const binaries = join(dest,'node_modules/7zip-bin-full',platform === 'win32' ? 'win' : platform === 'darwin' ? 'mac' : 'linux', arch);
  if (platform !== 'win32') chmodSync(join(binaries,'7zz'),0o755);
  copyFileSync(join(binaries,'License.txt'),join(dest,'7-Zip-License.txt'));
  writeFileSync(join(dest,'7-Zip-Source.txt'),'7-Zip 26.06 by Igor Pavlov. Source: https://github.com/ip7z/7zip/releases/tag/26.06 and https://www.7-zip.org/\n');
  if (!existsSync(join(binaries,platform==='win32'?'7z.exe':'7zz'))) throw new Error('缺少目标平台解码器');
}

function localRuntime() {
  const bin = dirname(process.execPath);
  const license = [join(bin, 'LICENSE'), join(bin, '../LICENSE'), join(bin, '../share/doc/node/LICENSE'),
    '/usr/share/doc/nodejs/copyright'].find(file => existsSync(file));
  return license ? { binary: process.execPath, license } : undefined;
}

async function download(name) {
  const url = `https://nodejs.org/dist/${process.version}/${name}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`下载失败：${url} (${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

async function officialRuntime(temp, { platform, arch }) {
  const windows = platform === 'win32';
  const dir = `node-${process.version}-${windows ? 'win' : platform}-${arch}`;
  const filename = `${dir}.${windows ? 'zip' : 'tar.gz'}`;
  console.log(`获取官方 Node.js 运行时和许可证：${filename}`);
  const [checksums, archive] = await Promise.all([download('SHASUMS256.txt'), download(filename)]);
  const digest = createHash('sha256').update(archive).digest('hex');
  const verified = checksums.toString('utf8').split(/\r?\n/).some(line => {
    const [hash, file] = line.trim().split(/\s+/);
    return file === filename && hash === digest;
  });
  if (!verified) throw new Error(`${filename} 与 Node.js 官方 SHA-256 清单不符`);
  const executable = windows ? 'node.exe' : 'bin/node';
  writeFileSync(join(temp, filename), archive);
  execFileSync(windows ? 'tar.exe' : 'tar', ['-xf', filename, `${dir}/${executable}`, `${dir}/LICENSE`], { cwd: temp });
  return { binary: join(temp, dir, executable), license: join(temp, dir, 'LICENSE') };
}

async function portable(temp, target) {
  const { platform, arch } = target;
  const os = { win32: 'windows', darwin: 'macos', linux: 'linux' }[platform];
  if (!os) throw new Error(`不支持的平台：${platform}`);
  const windows = os === 'windows';
  const version = process.env.MOJI_VERSION ?? 'local';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version)) throw new Error('版本号格式不正确');
  const filename = `Moji-${version}-${os}-${arch}.${windows ? 'zip' : 'tar.gz'}`;
  const root = join(temp, 'Moji');
  const app = join(root, 'app');
  const local = platform === host.platform && arch === host.arch ? localRuntime() : undefined;
  const runtime = local ?? await officialRuntime(temp, target);
  stage(app, target);
  const node = join(app, windows ? 'node.exe' : 'node');
  copyFileSync(runtime.binary, node);
  chmodSync(node, 0o755);
  copyFileSync(runtime.license, join(app, 'NODE-LICENSE.txt'));
  copyFileSync('scripts/portable.mjs', join(app, 'portable.mjs'));
  const launcher = windows ? 'Moji.cmd' : os === 'macos' ? 'Moji.command' : 'moji';
  const script = windows
    ? '@echo off\r\nsetlocal\r\n"%~dp0app\\node.exe" "%~dp0app\\portable.mjs"\r\nif errorlevel 1 pause\r\n'
    : '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\nexec ./app/node ./app/portable.mjs\n';
  writeFileSync(join(root, launcher), script, { mode: 0o755 });
  writeFileSync(join(root, 'README.txt'), `墨叽 ${version}\n\n请完整解压到可写目录，运行 ${launcher}。\n浏览器打开后请保留启动窗口，按 Ctrl+C 停止服务。\n更新前先退出，在原目录替换 app 和启动脚本，保留 data。\n本地 data 包含对话、图片及明文密钥，请勿分享。\n`);
  mkdirSync('release', { recursive: true });
  const archive = resolve('release', filename);
  execFileSync(windows ? 'tar.exe' : 'tar', windows ? ['-a', '-cf', archive, 'Moji'] : ['-czf', archive, 'Moji'],
    { cwd: temp, stdio: 'inherit' });
  console.log(archive);
}

if (process.argv.includes('--portable')) {
  const targets = [host];
  if (process.env.MOJI_INCLUDE_MACOS === '1') {
    if (host.platform !== 'linux') throw new Error('请在 Linux 上启用 MOJI_INCLUDE_MACOS。');
    targets.push({ platform: 'darwin', arch: 'arm64' }, { platform: 'darwin', arch: 'x64' });
  }
  for (const target of targets) {
    const temp = mkdtempSync(join(tmpdir(), 'moji-package-'));
    try {
      await portable(temp, target);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
} else if (process.argv.includes('--container')) {
  mkdirSync('dist');
  stage(resolve('dist'), host);
}
