import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function windowsEntry(temp, binary, dest) {
  const { inject } = await import('postject');
  // SEA 仅负责进入普通的文件模块，动态导入和 Worker 继续使用磁盘上的 ESM 解析规则。
  const main = join(temp, 'entry.cjs');
  const output = join(temp, 'entry.blob');
  const config = join(temp, 'sea.json');
  writeFileSync(main, `require('node:module').runMain(require('node:path').join(__dirname, 'runtime', 'portable.mjs'));\n`);
  writeFileSync(config, JSON.stringify({ main, output, disableExperimentalSEAWarning: true }));
  execFileSync(process.execPath, ['--experimental-sea-config', config], { stdio: 'inherit' });
  copyFileSync(binary, dest);
  // 修改的是发行副本；Node 官方签名不适用于生成的墨叽程序。
  if (process.env.MOJI_SIGNTOOL) {
    execFileSync(process.env.MOJI_SIGNTOOL, ['remove', '/s', dest], { stdio: 'inherit' });
  }
  await inject(dest, 'NODE_SEA_BLOB', readFileSync(output), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  });
}
