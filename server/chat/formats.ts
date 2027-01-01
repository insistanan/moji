import { createReadStream, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import type { Element as XmlElement, Document as XmlDocument } from '@xmldom/xmldom';
import { MB, validPath, raster } from '@shared/documents.ts';
import { objectPath, previews, unpack, type Budget, type Member } from './archive.ts';

export function decode(bytes: Uint8Array) {
  const type =
    bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf8';
  try {
    return new TextDecoder(type, { fatal: true }).decode(bytes);
  } catch (error) {
    if (type !== 'utf8' || !(error instanceof TypeError)) throw error;
    return new TextDecoder('gb18030', { fatal: true }).decode(bytes);
  }
}
export async function* textStream(file: string, encoding: string) {
  const decoder = new TextDecoder(encoding, { fatal: true });
  let tail = '';
  for await (const bytes of createReadStream(file)) {
    let value = tail + decoder.decode(bytes, { stream: true });
    tail = value.endsWith('\r') ? '\r' : '';
    if (tail) value = value.slice(0, -1);
    if (value.includes('\0')) throw new Error('文件不是可阅读的文本。');
    yield value.replace(/\r\n?/g, '\n');
  }
  yield (tail + decoder.decode()).replace(/\r\n?/g, '\n');
}
function relative(path: string, url: string) {
  if (!url || /^(?:[a-z][\w+.-]*:|[\\/])/i.test(url)) return;
  const parts = path.split('/').slice(0, -1);
  let target: string;
  try {
    target = decodeURIComponent(url.split(/[?#]/)[0]);
  } catch (error) {
    if (error instanceof URIError) return;
    throw error;
  }
  for (const part of target.split('/')) {
    if (part === '.') continue;
    if (part === '..') {
      if (!parts.length) return;
      parts.pop();
    } else parts.push(part);
  }
  const key = parts.join('/').normalize('NFC');
  return validPath(key) ? key : undefined;
}

const pdfRoot = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
export async function openPdf(hash: string, max: number) {
  const pdf = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdf.getDocument({
    url: pathToFileURL(objectPath(hash)),
    useWorkerFetch: false,
    maxImageSize: 24_000_000,
    cMapUrl: join(pdfRoot, 'cmaps') + '/',
    cMapPacked: true,
    standardFontDataUrl: join(pdfRoot, 'standard_fonts') + '/',
    wasmUrl: join(pdfRoot, 'wasm') + '/',
    enableXfa: false,
  });
  try {
    const doc = await task.promise;
    if (doc.numPages > max) throw new Error(`PDF 超过 ${max} 页。`);
    return { doc, close: () => task.destroy() };
  } catch (e) {
    await task.destroy();
    throw e;
  }
}
type Pdf = Awaited<ReturnType<typeof openPdf>>['doc'];
export async function bookmarks(doc: Pdf) {
  const nodes = [...((await doc.getOutline()) ?? [])].slice(0, 300);
  const result: string[] = [];
  for (let i = 0; i < nodes.length && i < 300; i++) {
    const node = nodes[i];
    nodes.splice(i + 1, 0, ...node.items.slice(0, 300));
    const dest = typeof node.dest === 'string' ? await doc.getDestination(node.dest) : node.dest;
    if (!dest?.[0] && dest?.[0] !== 0) continue;
    const index = typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0]);
    result.push(`${index + 1} · ${node.title.slice(0, 120)}`);
  }
  return result.join('\n');
}
export async function pdfText(doc: Pdf, n: number) {
  const page = await doc.getPage(n);
  try {
    const { items } = await page.getTextContent();
    return items
      .map((it) => ('str' in it ? it.str + (it.hasEOL ? '\n' : ' ') : ''))
      .join('')
      .trim();
  } finally {
    page.cleanup();
  }
}
export async function visual(hash: string, page: number, pdf: boolean, max: number, region?: number[]) {
  const cached = join(previews, `${hash}-${pdf ? page : 0}.jpg`);
  if (!region) {
    try {
      return await readFile(cached);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  let bytes: Buffer;
  if (pdf) {
    const job = await openPdf(hash, max);
    try {
      const p = await job.doc.getPage(page);
      const base = p.getViewport({ scale: 1 });
      const [x, y, w, h] = region ?? [0, 0, 1, 1];
      const viewport = p.getViewport({ scale: Math.min(5, 1800 / Math.max(base.width * w, base.height * h)) });
      const { createCanvas } = await import('@napi-rs/canvas');
      const canvas = createCanvas(
        Math.max(1, Math.round(viewport.width * w)),
        Math.max(1, Math.round(viewport.height * h))
      );
      await p.render({
        canvas: canvas as unknown as HTMLCanvasElement,
        viewport,
        transform: [1, 0, 0, 1, -x * viewport.width, -y * viewport.height],
      }).promise;
      bytes = await canvas.encode('jpeg', 84);
    } finally {
      await job.close();
    }
  } else {
    const { default: sharp } = await import('sharp');
    const img = sharp(await readFile(objectPath(hash)), { limitInputPixels: 40_000_000 });
    if (region) {
      const { width, height } = await img.metadata();
      const [x, y, w, h] = region;
      img.extract({
        left: Math.floor(x * width),
        top: Math.floor(y * height),
        width: Math.max(1, Math.floor(w * width)),
        height: Math.max(1, Math.floor(h * height)),
      });
    }
    bytes = await img
      .rotate()
      .resize(1800, 1800, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: 'white' })
      .jpeg({ quality: 84 })
      .toBuffer();
  }
  if (!region) await writeFile(cached, bytes, { mode: 0o600 });
  return bytes;
}
export async function markup(
  file: Member,
  lookup: (path: string) => string | undefined,
  save: (data: Buffer) => string,
  warn: (msg: string) => void
) {
  if (file.size > 24 * MB) throw new Error('结构化文档过大，请拆分或转为纯文本。');
  const source = decode(readFileSync(objectPath(file.hash))).replace(/\r\n?/g, '\n');
  const pictures: string[] = [];
  function image(url: string, alt: string) {
    const path = relative(file.path, url);
    let hash = path && raster.test(path) ? lookup(path) : undefined;
    if (/^data:image\/(?:png|jpeg|gif|webp|svg\+xml)(?:;[^,]*)?,/i.test(url)) {
      const comma = url.indexOf(',');
      const data = url.slice(comma + 1);
      hash = save(
        /;base64$/i.test(url.slice(0, comma)) ? Buffer.from(data, 'base64') : Buffer.from(decodeURIComponent(data))
      );
    }
    if (!hash) {
      warn(`${file.path}：插图未随附或为外链。`);
      return `〔未读取插图：${alt}〕`;
    }
    if (pictures.length >= 5000) throw new Error('文档插图数量过多。');
    return `〔图 ${pictures.push(hash)}：${alt}${path ? ' ' + path : ''}〕`;
  }
  let text: string;
  if (/\.html?$/i.test(file.path)) {
    const { parseHTML } = await import('linkedom');
    const { document } = parseHTML(source);
    document
      .querySelectorAll('script,style,iframe,object,embed,noscript,template,link,base,.moji-seal')
      .forEach((n) => n.remove());
    document.querySelectorAll('[data-tex]').forEach((n) => n.replaceWith(n.getAttribute('data-tex')!));
    document.querySelectorAll('math').forEach((n) => {
      const tex = n.querySelector('annotation')?.textContent;
      if (tex) n.replaceWith('$' + tex + '$');
    });
    document
      .querySelectorAll('section.question,section.answer')
      .forEach((n) => n.prepend(n.matches('.question') ? '提问：' : '回答：'));
    document
      .querySelectorAll('img')
      .forEach((n) => n.replaceWith(image(n.getAttribute('src') ?? '', n.getAttribute('alt') ?? '')));
    document
      .querySelectorAll('svg')
      .forEach((n) => n.replaceWith(`〔图 ${pictures.push(save(Buffer.from(n.outerHTML)))}：${n.textContent}〕`));
    document.querySelectorAll('br,p,section,li,div,tr,h1,h2,h3,h4,h5,h6,pre').forEach((n) => n.after('\n'));
    document.querySelectorAll('td,th').forEach((n) => n.after('\t'));
    text = Array.from(document.childNodes, (n) => n.textContent)
      .join('')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } else
    text = source.replace(/!\[([^\]\n]*)\]\((?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\)/g, (_, alt, full, src) =>
      image(full ?? src, alt)
    );
  return { text, source: source === text ? undefined : source, pictures };
}

function elements(node: XmlDocument | XmlElement, tag: string) {
  return Array.from(node.getElementsByTagNameNS('*', tag));
}
export async function* office(file: Member, budget: Budget, warn: (s: string) => void) {
  // esbuild 将此 CommonJS 包的 module.exports 放在动态导入的 default 上。
  const { DOMParser } = (await import('@xmldom/xmldom')).default;
  const files = new Map((await unpack(file, budget, true)).map((m) => [m.path, m]));
  function xml(path: string) {
    const item = files.get(path);
    if (!item || item.size > 48 * MB) throw new Error(`Office 内容缺失或单个 XML 超过 48 MiB：${path}`);
    const text = decode(readFileSync(objectPath(item.hash)));
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('文档包含不支持的外部声明。');
    return new DOMParser({
      onError(level, message) {
        if (level !== 'warning') throw new Error(message);
      },
    }).parseFromString(text, 'application/xml');
  }
  function links(path: string) {
    const key = path.replace(/([^/]+)$/, '_rels/$1.rels');
    const map = new Map<string, string>();
    if (files.has(key))
      for (const rel of elements(xml(key), 'Relationship')) {
        if (rel.getAttribute('TargetMode') === 'External') continue;
        const target = rel.getAttribute('Target') ?? '';
        const name = target.startsWith('/') ? target.slice(1) : relative(path, target);
        if (name && files.has(name)) map.set(rel.getAttribute('Id')!, name);
      }
    return map;
  }
  const strings = (node: XmlElement) =>
    elements(node, 't')
      .map((t) => t.textContent)
      .join('');
  const shared = files.has('xl/sharedStrings.xml') ? elements(xml('xl/sharedStrings.xml'), 'si').map(strings) : [];
  const sheets = new Map<string, string>();
  const workbook = /\.xlsx$/i.test(file.path);
  if (workbook || /\.pptx$/i.test(file.path)) {
    const main = workbook ? 'xl/workbook.xml' : 'ppt/presentation.xml';
    const targets = links(main);
    for (const sheet of elements(xml(main), workbook ? 'sheet' : 'sldId')) {
      const name = targets.get(sheet.getAttribute('r:id')!);
      if (name) sheets.set(name, sheet.getAttribute('name') || `幻灯片 ${sheets.size + 1}`);
    }
  } else sheets.set('word/document.xml', '正文');
  if (!sheets.size) throw new Error('文档没有可阅读的页面。');
  for (const [path, label] of sheets) {
    const doc = xml(path),
      targets = links(path);
    const images = new Map<string, string>();
    function media(name: string) {
      if (raster.test(name)) images.set(name, files.get(name)!.hash);
      else if (/\/(charts|media)\//.test(name)) warn(`${file.path}：部分图表或插图仅保留在原件中。`);
    }
    for (const name of targets.values()) {
      media(name);
      if (name.includes('/drawings/')) for (const nested of links(name).values()) media(nested);
    }
    const pictures = [...images.values()];
    if (workbook) {
      function* rows() {
        let last = 0,
          total = 0;
        for (const row of elements(doc, 'row')) {
          budget.signal.throwIfAborted();
          const n = Number(row.getAttribute('r') ?? last + 1);
          if (!Number.isInteger(n) || n <= last || n > 1048576) throw new Error('工作表行号无效。');
          const cells: string[] = [];
          let length = 0;
          for (const cell of elements(row, 'c')) {
            const ref = cell.getAttribute('r')?.match(/^[A-Z]+/)?.[0];
            const col = ref ? [...ref].reduce((v, c) => v * 26 + c.charCodeAt(0) - 64, 0) - 1 : cells.length;
            if (col > 16383) throw new Error('工作表列号超出范围。');
            const raw = elements(cell, 'v')[0]?.textContent ?? '';
            const formula = elements(cell, 'f')[0]?.textContent;
            const kind = cell.getAttribute('t');
            const value = kind === 's' ? shared[Number(raw)] : kind === 'inlineStr' ? strings(cell) : raw;
            if (value === undefined) throw new Error('工作表文字引用无效。');
            length += value.length + (formula ? formula.length + 4 : 0);
            if (length > 16 * MB) throw new Error('工作表单行内容过大。');
            cells[col] = (formula ? `${value} (=${formula})` : value).replace(/[\r\n\t]/g, ' ');
          }
          const chunk = '\n'.repeat(n - last - 1) + cells.join('\t') + '\n';
          const bytes = Buffer.byteLength(chunk);
          total += bytes;
          budget.left -= bytes;
          if (total > budget.limits.file || budget.left < 0) throw new Error('工作表展开内容过大。');
          yield chunk;
          last = n;
        }
      }
      yield {
        label,
        pictures,
        text: rows(),
        total: sheets.size,
        dimension: elements(doc, 'dimension')[0]?.getAttribute('ref'),
      };
    } else {
      const keys = [...images.keys()];
      let text = elements(doc, 'p')
        .map(
          (p) =>
            strings(p) +
            elements(p, 'blip')
              .map((b) => {
                const i = keys.indexOf(targets.get(b.getAttribute('r:embed')!)!);
                return i < 0 ? '〔未解析插图〕' : `〔图 ${i + 1}〕`;
              })
              .join('')
        )
        .join('\n');
      for (const name of targets.values())
        if (name.includes('/notesSlides/')) text += '\n备注：' + elements(xml(name), 'p').map(strings).join('\n');
      yield { label, pictures, text: [text], total: sheets.size, dimension: undefined };
    }
  }
}
