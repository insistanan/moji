import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ResEdit from 'resedit';
import sharp from 'sharp';

const iconSizes = [16, 24, 32, 48, 64, 128, 256];

async function productIcons() {
  const svg = readFileSync('web/public/moji.svg');
  return Promise.all(iconSizes.map(async (size) => {
    const png = await sharp(svg, { density: 384 }).resize(size, size).png().toBuffer();
    return ResEdit.Data.RawIconItem.from(png, size, size, 32);
  }));
}

function stripSignature(data) {
  const binary = Buffer.from(data);
  const pe = binary.readUInt32LE(0x3c);
  const optional = pe + 24;
  const directory = optional + (binary.readUInt16LE(optional) === 0x20b ? 112 : 96) + 4 * 8;
  const offset = binary.readUInt32LE(directory);
  const size = binary.readUInt32LE(directory + 4);
  if (!offset || !size) return binary;
  binary.writeUInt32LE(0, directory);
  binary.writeUInt32LE(0, directory + 4);
  binary.writeUInt32LE(0, optional + 64);
  return offset + size === binary.length ? binary.subarray(0, offset) : binary;
}

export async function windowsEntry(temp, binary, dest) {
  // 注入前移除 Node 发行副本的旧签名，避免资源写入时报签名损坏。
  writeFileSync(dest, stripSignature(readFileSync(binary)));

  const { inject } = await import('postject');
  // SEA 仅负责进入普通的文件模块，动态导入和 Worker 继续使用磁盘上的 ESM 解析规则。
  const main = join(temp, 'entry.cjs');
  const output = join(temp, 'entry.blob');
  const config = join(temp, 'sea.json');
  writeFileSync(main, `require('node:module').runMain(require('node:path').join(__dirname, 'runtime', 'portable.mjs'));\n`);
  writeFileSync(config, JSON.stringify({ main, output, disableExperimentalSEAWarning: true }));
  execFileSync(process.execPath, ['--experimental-sea-config', config], { stdio: 'inherit' });
  await inject(dest, 'NODE_SEA_BLOB', readFileSync(output), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  });

  // 替换为墨叽图标，同时保留已注入的 SEA 资源。
  const executable = ResEdit.NtExecutable.from(readFileSync(dest), { ignoreCert: true });
  const resources = ResEdit.NtExecutableResource.from(executable);
  const icons = await productIcons();
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(resources.entries);
  if (groups.length === 0) {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(resources.entries, 1, 1033, icons);
  } else {
    for (const group of groups) {
      ResEdit.Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icons);
    }
  }
  resources.outputResource(executable);
  writeFileSync(dest, Buffer.from(executable.generate()));
}
