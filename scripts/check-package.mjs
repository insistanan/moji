import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { zipSync } from 'fflate';
import sharp from 'sharp';

import { artifact, host } from './package/target.mjs';

const { windows, launcher } = artifact(host);
const env = { ...process.env, MOJI_OPEN: '0' };
for (const key of ['PORT', 'MOJI_ORIGIN', 'MOJI_PROXY_SECRET', 'MOJI_CONTAINER', 'NODE_OPTIONS', 'NODE_PATH']) delete env[key];

// 生成带一个矢量矩形的单页 PDF，避免依赖外部样本或系统字体。
function pdf() {
  const stream = '0 0 64 64 re f\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 64 64] /Resources << >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ];
  let text = '%PDF-1.4\n';
  let xref = 'xref\n0 5\n0000000000 65535 f \n';
  for (const [i, obj] of objects.entries()) {
    xref += `${String(text.length).padStart(10, '0')} 00000 n \n`;
    text += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  }
  return Buffer.from(`${text}${xref}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${text.length}\n%%EOF\n`);
}

// 极小的 Office 结构样本，只覆盖各格式的 XML 入口、关系与文本读取。
function officeSamples() {
  const text = '<p><t>Moji sample</t></p>';
  const rel = path => Buffer.from(`<Relationships><Relationship Id="a" Target="${path}"/></Relationships>`);
  return {
    'word.docx': zipSync({ 'word/document.xml': Buffer.from(`<document><body>${text}</body></document>`) }),
    'book.xlsx': zipSync({
      'xl/workbook.xml': Buffer.from('<workbook xmlns:r="urn:rels"><sheets><sheet r:id="a" name="Sheet1"/></sheets></workbook>'),
      'xl/_rels/workbook.xml.rels': rel('worksheets/sheet1.xml'),
      'xl/worksheets/sheet1.xml': Buffer.from('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Moji sample</t></is></c></row></sheetData></worksheet>'),
    }),
    'slides.pptx': zipSync({
      'ppt/presentation.xml': Buffer.from('<presentation xmlns:r="urn:rels"><sldIdLst><sldId r:id="a"/></sldIdLst></presentation>'),
      'ppt/_rels/presentation.xml.rels': rel('slides/slide1.xml'),
      'ppt/slides/slide1.xml': Buffer.from(`<sld>${text}</sld>`),
    }),
  };
}

async function attachments(url) {
  async function post(endpoint, input, headers) {
    const response = await fetch(`${url}/api/documents/${endpoint}`, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: headers ?? { 'Content-Type': 'application/json' },
      body: headers ? input : JSON.stringify(input),
    });
    if (!response.ok) throw new Error(`${endpoint}: ${response.status} ${await response.text()}`);
    return response.json();
  }
  const png = await sharp({ create: { width: 16, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  const samples = { 'image.png': png, 'box.pdf': pdf(), 'doc.html': Buffer.from('<p>Moji sample</p>'), ...officeSamples() };
  const bytes = zipSync(samples);
  const name = 'sample.zip';
  const { id, ticket } = await post('start', { name, kind: 'file', entries: [{ path: name, size: bytes.length }] });
  await post('chunk', bytes, {
    'Content-Type': 'application/octet-stream', 'x-document': id, 'x-ticket': ticket, 'x-offset': '0',
  });
  await post('finish', { id, ticket });
  for (const path of Object.keys(samples)) {
    const view = path === 'image.png' || path === 'box.pdf' ? 'visual' : 'text';
    const deadline = Date.now() + 20000;
    let page;
    do {
      page = await post('page', { id, ticket, path, view, page: 1 });
      if (page.pending) await delay(100);
    } while (page.pending && Date.now() < deadline);
    assert.ok(!page.pending, `${path} indexing timed out`);
    if (view === 'text') assert.match(page.text, /Moji sample/);
    else assert.equal((await sharp(Buffer.from(page.data, 'base64')).metadata()).format, 'jpeg');
  }
}

function unpack(temp, target) {
  const { filename, launcher } = artifact(target);
  const archive = resolve('release', filename);
  const root = join(temp, 'Moji');
  execFileSync(windows ? 'tar.exe' : 'tar', ['-xf', archive, '-C', temp]);
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(f => f.isFile());
  const size = files.reduce((sum, f) => sum + statSync(join(f.parentPath, f.name)).size, 0);
  console.log(`${files.length} files, ${(size / 2 ** 20).toFixed(2)} MiB unpacked, ${(statSync(archive).size / 2 ** 20).toFixed(2)} MiB archive`);
  assert.ok(!existsSync(join(root, 'data')));
  assert.ok(files.length < 650 && !files.some(f => /\.(map|[mc]?ts)$/.test(f.name)));
  const runtime = join(root, 'runtime');
  for (const file of ['portable.mjs', 'server/dist/main.mjs', 'server/dist/reader.mjs', 'web/dist/index.html',
    'LICENSE', 'NODE-LICENSE.txt', 'THIRD-PARTY.txt', 'web/dist/THIRD-PARTY.md', '7-Zip-Source.txt',
    'node_modules/pdfjs-dist/cmaps/Adobe-GB1-UCS2.bcmap', 'node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf']) {
    assert.ok(statSync(join(runtime, file)).size > 0, file);
  }
  assert.ok(files.some(f => f.name.endsWith('.wasm')));
  if (target.platform === 'darwin') {
    const cpu = target.arch === 'x64' ? 'x86_64' : 'arm64';
    const binaries = files.filter(f => f.name.endsWith('.node'));
    assert.ok(binaries.length >= 2);
    for (const file of [join(runtime, 'node'), ...binaries.map(f => join(f.parentPath, f.name))]) {
      assert.ok(execFileSync('file', ['-b', file], { encoding: 'utf8' }).includes(cpu), file);
    }
    for (const path of [launcher, 'runtime/node', `runtime/node_modules/7zip-bin-full/mac/${target.arch}/7zz`]) {
      assert.ok(statSync(join(root, path)).mode & 0o111, path);
    }
  }
  return root;
}

async function launch(temp, executable, address, full) {
  const start = performance.now();
  const child = spawn(executable, [], { cwd: temp, env, stdio: 'inherit' });
  const closed = once(child, 'close');
  try {
    await once(child, 'spawn');
    while (!existsSync(address) || !statSync(address).size) {
      assert.equal(child.exitCode, null, 'Moji exited during startup');
      assert.ok(performance.now() - start < 30000, 'Moji startup timed out');
      await delay(20);
    }
    const url = readFileSync(address, 'utf8');
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    for (const path of ['/', '/api/drafts', '/api/settings']) {
      const response = await fetch(url + path, { signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200, path);
      if (path === '/') {
        const html = await response.text();
        const assets = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"?]+)"/g), match => match[1]);
        assert.ok(assets.some(asset => asset.endsWith('.js')));
        for (const asset of assets) {
          const file = await fetch(url + asset, { signal: AbortSignal.timeout(5000) });
          assert.equal(file.status, 200, asset);
          assert.ok((await file.arrayBuffer()).byteLength > 0);
        }
      } else await response.json();
    }
    console.log(`HTTP ready in ${Math.round(performance.now() - start)} ms`);
    execFileSync(executable, [], { cwd: temp, env, timeout: 10000 });
    assert.equal(readFileSync(address, 'utf8'), url);
    if (full) await attachments(url);
  } finally {
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10000);
    child.kill('SIGTERM');
    const [code] = await closed;
    clearTimeout(timeout);
    if (!windows) assert.equal(code, 0, 'Moji did not stop cleanly');
  }
}

async function check(temp) {
  const installed = process.argv.includes('--installed');
  const root = installed ? join(temp, 'moji') : unpack(temp, host);
  if (installed) env.XDG_DATA_HOME = temp;
  const executable = installed ? '/usr/bin/moji' : join(root, launcher);
  const address = join(root, 'data', 'instance.url');
  await launch(temp, executable, address, true);
  assert.ok(statSync(join(root, 'data', 'drafts.db')).size > 0);
  // Windows 强制停止不会执行 exit 回调，不能把残留地址当作下一轮启动成功。
  if (windows && existsSync(address)) unlinkSync(address);
  assert.ok(!existsSync(address), 'Stale instance address before restart');
  await launch(temp, executable, address, false);
  console.log('Entry, restart, single instance, web assets, ZIP, Office, HTML, Sharp and PDF OK');
}

const temp = mkdtempSync(join(tmpdir(), 'Moji 验收-'));
try {
  if (process.argv.includes('--macos')) {
    for (const arch of ['arm64', 'x64']) {
      unpack(mkdtempSync(join(temp, arch)), { platform: 'darwin', arch });
    }
  } else await check(temp);
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
