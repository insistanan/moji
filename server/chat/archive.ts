import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, existsSync, constants } from 'node:fs';
import { copyFile, link, mkdtemp, open, rm, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { crc32 } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import yazl from 'yazl';
import { archive, validPath, MB, type Limits, type UploadPlan } from '@shared/documents.ts';

export const root = resolve('data/documents');
export const stage = join(root, 'staging');
export const objects = join(root, 'objects');
export const previews = join(root, 'previews');
for (const dir of [stage, objects, previews]) mkdirSync(dir, { recursive: true, mode: 0o700 });
export function objectPath(hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('附件存储标识无效。');
  return join(objects, hash);
}
export type Member = { path: string; hash: string; size: number };
export type Budget = { left: number; count: number; limits: Limits; password?: string; signal: AbortSignal };
const binRoot = dirname(createRequire(import.meta.url).resolve('7zip-bin-full'));
const platform = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
const decoder = join(binRoot, platform, process.arch, platform === 'win' ? '7z.exe' : '7zz');

async function share(file: string, dest: string) {
  try {
    await link(file, dest);
  } catch (e) {
    if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'ENOSYS'].includes((e as NodeJS.ErrnoException).code ?? ''))
      throw e;
    await copyFile(file, dest, constants.COPYFILE_EXCL);
  }
}
async function install(file: string, hash: string) {
  const dest = objectPath(hash);
  try {
    await share(file, dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    if ((await stat(file)).size !== (await stat(dest)).size) throw new Error('已有原件大小异常。');
  }
  return hash;
}
export async function store(file: string, signal: AbortSignal) {
  const sum = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) sum.update(chunk);
  return install(file, sum.digest('hex'));
}

// 参数中的路径全由服务生成。只允许列目录及输出字节，不允许解码器创建任何归档成员。
async function* decode(file: string, format: string, list: boolean, budget: Budget) {
  if (!existsSync(decoder)) throw new Error('当前安装缺少压缩包解码组件。');
  budget.signal.throwIfAborted();
  const signal = AbortSignal.any([budget.signal, AbortSignal.timeout(300_000)]);
  const args = [
    list ? 'l' : 'x',
    ...(list ? ['-ba', '-slt'] : ['-so']),
    '-bd',
    '-y',
    '-mmt=1',
    '-sccUTF-8',
    '-bsp0',
    '-bse2',
  ];
  if (format) args.push('-t' + format);
  const child = spawn(decoder, [...args, '--', file], {
    cwd: dirname(file),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { LANG: 'C.UTF-8', ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
  });
  const stop = () => child.kill('SIGKILL');
  signal.addEventListener('abort', stop, { once: true });
  let diagnostic = '',
    failure: Error | undefined;
  child.stderr.on('data', (data) => {
    if (diagnostic.length < 4096) diagnostic += data.toString();
  });
  child.stdin.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code !== 'EPIPE') failure = e;
  });
  const exit = new Promise<number | null>((done) => {
    child.once('error', (e) => {
      failure = e;
    });
    child.once('close', done);
  });
  child.stdin.end((budget.password ?? '') + '\n');
  try {
    signal.throwIfAborted();
    for await (const chunk of child.stdout) yield chunk as Buffer;
    const code = await exit;
    signal.throwIfAborted();
    if (failure) throw new Error(`无法启动压缩包解码器：${failure.message}`);
    if (code !== 0)
      throw new Error(
        /password|encrypted/i.test(diagnostic) ? '压缩包需要正确的密码。' : '压缩包损坏、缺少分卷或不支持此压缩方式。'
      );
  } finally {
    signal.removeEventListener('abort', stop);
    if (child.exitCode === null) stop();
    await exit;
  }
}
function type(path: string) {
  const ext = path.split('.').at(-1)!.toLowerCase();
  if (['docx', 'xlsx', 'pptx', 'zip'].includes(ext)) return 'zip';
  if (['gz', 'tgz'].includes(ext)) return 'gzip';
  if (['bz2', 'tbz', 'tbz2'].includes(ext)) return 'bzip2';
  if (ext === 'txz') return 'xz';
  if (['tar', '7z', 'xz'].includes(ext)) return ext;
  return '';
}
async function archiveFormat(file: string, logical: string) {
  let format = type(logical);
  if (/\.rar$/i.test(logical)) {
    const header = Buffer.alloc(8);
    const input = await open(file, 'r');
    try {
      await input.read(header);
    } finally {
      await input.close();
    }
    if (header.toString('hex', 0, 6) !== '526172211a07' || ![0, 1].includes(header[6]))
      throw new Error('RAR 文件头无效，请从首卷开始选择。');
    format = header[6] === 1 ? 'rar5' : 'rar';
  }
  if (!format) throw new Error('无法识别归档格式。');
  return format;
}

type ArchiveRecord = { path: string; size?: number; crc?: string };
function directoryFields(block: string) {
  const fields = new Map<string, string>();
  for (const line of block.split('\n')) {
    if (!line) continue;
    const at = line.indexOf(' = ');
    if (/^Enter password[^=]*:/.test(line)) continue;
    if (at < 1 || fields.has(line.slice(0, at))) throw new Error('压缩目录含有不明确的条目。');
    fields.set(line.slice(0, at), line.slice(at + 3));
  }
  return fields;
}

function directoryEntry(fields: Map<string, string>, paths: Set<string>, budget: Budget) {
  const path = (fields.get('Path') ?? '')
    .replaceAll('\\', '/')
    .replace(/\/$/, '')
    .replace(/^(?:\.\/)+/, '')
    .normalize('NFC');
  const attr = fields.get('Attributes') ?? '';
  const mode = fields.get('Mode') ?? '';
  const folder = fields.get('Folder') === '+' || attr.startsWith('D') || mode.startsWith('d');
  if (folder && path === '.') return;
  if (
    !validPath(path) ||
    paths.has(path.toLowerCase()) ||
    /(?:^|\s)[lbcps][rwx-]{9}/.test(attr + ' ' + mode) ||
    ['Symbolic Link', 'Hard Link', 'Alternate Stream', 'Reparse Point', 'Link'].some(
      (k) => fields.get(k) && fields.get(k) !== '-'
    )
  )
    throw new Error('压缩包存在无效路径、重名、链接或特殊条目。');
  paths.add(path.toLowerCase());
  if (paths.size > budget.limits.files * 3) throw new Error('归档条目过多。');
  if (folder) return;
  return path;
}

function parseDirectory(listing: string, budget: Budget) {
  const records: ArchiveRecord[] = [];
  const paths = new Set<string>();
  let declared = 0;
  for (const block of listing.split(/\n\n+/)) {
    if (!block.trim()) continue;
    const fields = directoryFields(block);
    const path = directoryEntry(fields, paths, budget);
    if (path === undefined) continue;
    const size = Number(fields.get('Size'));
    if (!Number.isSafeInteger(size) || size < 0 || size > budget.limits.file || (declared += size) > budget.left)
      throw new Error('归档条目过大或累计展开量超过限制。');
    if (fields.get('Anti') === '+' || fields.get('Is Alt Stream') === '+') throw new Error('不支持特殊归档条目。');
    if (fields.get('Encrypted') === '+' && !budget.password) throw new Error('压缩包需要正确的密码。');
    records.push({ path, size, crc: fields.get('CRC') });
  }
  return records;
}

async function archiveRecords(
  file: string,
  logical: string,
  format: string,
  single: boolean,
  budget: Budget
): Promise<ArchiveRecord[]> {
  if (single) {
    return [{ path: logical.replace(/\.(tgz|tbz2?|txz)$/i, '.tar').replace(/\.(gz|bz2|xz)$/i, '') }];
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const data of decode(file, format, true, budget)) {
    if ((length += data.length) > 16 * MB) throw new Error('归档目录过大。');
    chunks.push(data);
  }
  const listing = new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)).replaceAll('\r\n', '\n');
  return parseDirectory(listing, budget);
}

async function extract(file: string, logical: string, budget: Budget, internal = false) {
  const format = await archiveFormat(file, logical);
  const single = ['gzip', 'bzip2', 'xz'].includes(format);
  const records = await archiveRecords(file, logical, format, single, budget);
  if (!internal) budget.count += records.length;
  if (budget.count > budget.limits.files || records.length > (internal ? 20000 : budget.limits.files))
    throw new Error('压缩包文件数量超过限制。');
  const stream = decode(file, format, false, budget);
  const members: Member[] = [];
  let pending: Buffer = Buffer.alloc(0);
  async function extractMember(record: ArchiveRecord): Promise<Member> {
    const tmp = join(stage, randomUUID());
    const out = await open(tmp, 'wx', 0o600);
    const sum = createHash('sha256');
    let size = 0,
      crc = 0;
    try {
      while (record.size === undefined || size < record.size) {
        if (!pending.length) {
          const next = await stream.next();
          if (next.done) break;
          pending = next.value;
        }
        const data = pending.subarray(0, record.size === undefined ? pending.length : record.size - size);
        size += data.length;
        budget.left -= data.length;
        if (
          budget.left < 0 ||
          size > (single && /\.tar$/i.test(record.path) ? budget.limits.expanded : budget.limits.file)
        )
          throw new Error('压缩包实际展开量超过限制。');
        sum.update(data);
        crc = crc32(data, crc);
        await out.writeFile(data);
        pending = pending.subarray(data.length);
      }
      if (
        (record.size !== undefined && size !== record.size) ||
        (record.crc && /^[\da-f]{8}$/i.test(record.crc) && crc !== parseInt(record.crc, 16))
      )
        throw new Error('压缩包条目长度或校验值不符。');
      return { path: record.path, size, hash: await install(tmp, sum.digest('hex')) };
    } finally {
      await out.close();
      await unlink(tmp);
    }
  }
  try {
    for (const record of records) members.push(await extractMember(record));
    if (pending.length || !(await stream.next()).done) throw new Error('归档包含未声明的数据。');
  } finally {
    await stream.return(undefined);
  }
  return members;
}

export async function unpack(item: Member, budget: Budget, internal = false, volumes?: Member[]) {
  const dir = await mkdtemp(join(stage, 'decode-'));
  try {
    const list = volumes ?? [item];
    const names = list.map((part) => {
      if (!volumes) return 'input.' + (item.path.match(/\.(zip|7z|rar|tar|gz|xz|bz2)$/i)?.[1] ?? 'zip');
      const suffix = part.path.match(/\.(?:part\d+\.rar|rar|[rz]\d+|zip|(?:zip|7z)\.\d+)$/i)?.[0];
      if (!suffix) throw new Error('无法识别分卷名称。');
      return 'input' + suffix.toLowerCase();
    });
    if (new Set(names).size !== names.length) throw new Error('存在重复分卷。');
    for (const [i, part] of list.entries()) await share(objectPath(part.hash), join(dir, names[i]));
    const members = await extract(join(dir, names[0]), item.path.split('/').at(-1)!, budget, internal);
    if (members.length === 1 && /\.(tgz|tbz2?|txz|tar\.(gz|xz|bz2))$/i.test(item.path)) {
      budget.count--;
      return unpack(members[0], budget);
    }
    return members;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function originals(file: string, plan: UploadPlan, budget: Budget) {
  const dir = await mkdtemp(join(stage, 'package-'));
  try {
    const parts: Member[] = [];
    let position = 0;
    for (const item of plan.entries) {
      const path = join(dir, String(parts.length));
      if (plan.kind !== 'file') {
        const input = item.size
          ? createReadStream(file, { start: position, end: position + item.size - 1 })
          : Readable.from([]);
        await pipeline(input, createWriteStream(path, { flags: 'wx' }), { signal: budget.signal });
      }
      parts.push({ ...item, hash: await store(plan.kind === 'file' ? file : path, budget.signal) });
      position += item.size;
    }
    let original = parts[0].hash;
    if (plan.kind !== 'file') {
      const out = join(dir, 'original');
      const zip = new yazl.ZipFile();
      const stream = zip.outputStream as Readable;
      zip.on('error', (e) => stream.destroy(e));
      const writing = pipeline(stream, createWriteStream(out), { signal: budget.signal });
      for (const part of parts)
        zip.addReadStreamLazy(part.path, { compress: false, size: part.size, mtime: new Date(2000, 0, 1) }, (cb) =>
          cb(null, createReadStream(objectPath(part.hash)))
        );
      zip.end();
      await writing;
      original = await store(out, budget.signal);
    }
    const compressed = plan.kind === 'volumes' || (plan.kind === 'file' && archive.test(plan.name));
    let members = parts;
    if (plan.kind === 'volumes') {
      const first = parts[0].path.toLowerCase();
      const numbered = /^(.*\.(?:7z|zip))\.(\d+)$/.exec(first);
      const rar = /^(.*\.part)(\d+)\.rar$/.exec(first);
      const zip = first.endsWith('.zip');
      const expected = (i: number) => {
        if (numbered) return numbered[1] + '.' + String(i + 1).padStart(numbered[2].length, '0');
        if (rar) return rar[1] + String(i + 1).padStart(rar[2].length, '0') + '.rar';
        if (!i) return first;
        return first.slice(0, -4) + (zip ? '.z' : '.r') + String(zip ? i : i - 1).padStart(2, '0');
      };
      if (
        (!numbered && !zip && !first.endsWith('.rar')) ||
        parts.some((part, i) => part.path.toLowerCase() !== expected(i))
      )
        throw new Error('分卷缺失、顺序不正确或名称不匹配。');
      // 数字分卷是连续字节流，上传区已经按卷号拼好；RAR 与 z01 则需保留独立文件。
      if (numbered) {
        const combined = join(dir, 'input.' + numbered[1].split('.').at(-1));
        await share(file, combined);
        members = await extract(combined, numbered[1], budget);
      } else members = await unpack(parts[0], budget, false, parts);
    } else if (compressed) members = await unpack(parts[0], budget);
    if (!compressed) budget.count = members.length;
    if (!members.length) throw new Error('资料包不包含可读取的文件。');
    return { original, members, depth: compressed ? 1 : 0 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
