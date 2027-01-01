import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const read = (file) => readFileSync(file, 'utf8');
const manifest = (dir) => JSON.parse(read(join(dir, 'package.json')));

export async function buildServer() {
  const { metafile } = await build({
    entryPoints: { main: 'server/main.ts', reader: 'server/chat/reader.ts' },
    outdir: 'server/dist',
    outExtension: { '.js': '.mjs' },
    tsconfig: 'tsconfig.json',
    bundle: true,
    splitting: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    banner: { js: "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url);" },
    external: ['vite', 'pdfjs-dist', '@napi-rs/canvas', '@img/sharp-*'],
    metafile: true,
  });
  return { files: Object.keys(metafile.outputs), inputs: Object.keys(metafile.inputs) };
}

// 交叉组装只借用 npm 解析目标系统的原生包，不把安装目录当成发布目录。
function dependencies(temp, { platform, arch }) {
  if (platform === process.platform && arch === process.arch) return resolve('node_modules');
  const dir = join(temp, 'dependencies');
  for (const file of ['package.json', 'package-lock.json', 'web/package.json', 'server/package.json', 'a-base-agent/package.json']) {
    cpSync(file, join(dir, file));
  }
  execFileSync(process.execPath, [process.env.npm_execpath, 'ci', '--omit=dev', '--include=optional',
    `--os=${platform}`, `--cpu=${arch}`, '--workspace=server', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd: dir, stdio: 'inherit' });
  return join(dir, 'node_modules');
}

function notices(inputs) {
  const packages = new Set();
  for (const file of inputs) {
    const root = file.match(/^.*\bnode_modules\/(?:@[^/]+\/)?[^/]+/);
    if (root) packages.add(root[0]);
  }
  return [...packages].sort().map((root) => {
    const { name, version, license } = manifest(root);
    const texts = readdirSync(root).filter((name) => /^(licen[cs]e|notice|copying)(\.|$)/i.test(name));
    return [`${name}@${version} (${license})`, ...texts.map((file) => read(join(root, file)))].join('\n');
  }).join('\n\n');
}

// JS 包按入口与运行资源选取；平台原生包整包保留，避免拆散共享库、ICU 数据和许可。
function resources(source, { platform, arch }) {
  const windows = platform === 'win32';
  const suffix = { linux: '-gnu', win32: '-msvc', darwin: '' }[platform];
  const abi = `${platform}-${arch}`;
  const folder = { win32: 'win', linux: 'linux', darwin: 'mac' }[platform];
  const bin = `7zip-bin-full/${folder}/${arch}`;
  const canvas = '@napi-rs/canvas';
  const scripts = readdirSync(join(source, canvas)).filter(name => /\.[cm]?js$/.test(name));
  const files = [
    ...['package.json', 'LICENSE', ...scripts].map(name => `${canvas}/${name}`),
    `${canvas}-${abi}${suffix}`,
    `@img/sharp-${abi}`,
    ...(!windows ? [`@img/sharp-libvips-${abi}`] : []),
    // PDF.js 按相对 URL 读取 worker，openPdf 传入字体、CMap 和解码器目录。
    ...['package.json', 'LICENSE', 'legacy/build/pdf.mjs', 'legacy/build/pdf.worker.mjs',
      'cmaps', 'standard_fonts', 'wasm', 'iccs'].map(name => `pdfjs-dist/${name}`),
    '7zip-bin-full/package.json', '7zip-bin-full/index.js', '7zip-bin-full/LICENSE.txt',
    `${bin}/License.txt`,
    ...(windows ? [`${bin}/7z.exe`, `${bin}/7z.dll`] : [`${bin}/7zz`]),
  ];
  const history = read(join(source, bin, 'History.txt'));
  const release = history.match(/^(\d+\.\d+)\s+\d{4}-\d{2}-\d{2}/m)?.[1];
  if (!release) throw new Error(`无法确定 ${bin} 的 7-Zip 源码版本`);
  return { files, executable: windows ? undefined : `${bin}/7zz`, release };
}

export function stageRuntime(dest, temp, target, server) {
  const source = dependencies(temp, target);
  const modules = join(dest, 'node_modules');
  const { files, executable, release } = resources(source, target);
  for (const file of ['LICENSE', ...server.files]) cpSync(file, join(dest, file));
  cpSync('web/dist', join(dest, 'web/dist'), { recursive: true });
  for (const path of files) cpSync(join(source, path), join(modules, path), { recursive: true });
  if (executable) chmodSync(join(modules, executable), 0o755);
  writeFileSync(join(dest, 'THIRD-PARTY.txt'), notices(server.inputs));
  writeFileSync(join(dest, '7-Zip-Source.txt'),
    `7-Zip ${release} by Igor Pavlov. Source: https://github.com/ip7z/7zip/releases/tag/${release} and https://www.7-zip.org/\n`);
}
