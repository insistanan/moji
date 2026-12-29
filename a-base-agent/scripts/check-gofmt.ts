import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

// 宿主是单个包。包含各平台的源码，但不递归进入用户工作区和技能目录。
const cwd = 'hosts/go-app';
const files = readdirSync(cwd, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.go'))
  .map((entry) => entry.name);

const unformatted = execFileSync('gofmt', ['-l', ...files], {
  cwd,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
});
if (unformatted) {
  console.error(`请在仓库根目录运行 go -C ${cwd} fmt . 修复以下文件：\n${unformatted.trimEnd()}`);
  process.exitCode = 1;
}
