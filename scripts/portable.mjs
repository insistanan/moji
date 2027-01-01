import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 安装版写入用户数据区，便携版始终以启动器所在目录为准。
const xdg = process.env.XDG_DATA_HOME;
const root = process.argv.includes('--installed')
  ? join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.local/share'), 'moji')
  : dirname(import.meta.dirname);
mkdirSync(root, { recursive: true, mode: 0o700 });
process.chdir(root);
mkdirSync('data', { recursive: true, mode: 0o700 });

function openBrowser(url) {
  if (process.env.MOJI_OPEN === '0') return;
  const [command, ...args] = process.platform === 'win32'
    ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', url];
  execFile(command, args, (error) => {
    if (error) console.error(`未能打开浏览器，请手动访问 ${url}：${error.message}`);
  });
}

// 持有单独的 SQLite 写锁，不阻塞业务数据库，进程意外退出也会释放。
const lock = new DatabaseSync('data/instance.db');
const addressFile = 'data/instance.url';
function acquire() {
  try {
    lock.exec('BEGIN IMMEDIATE');
    return true;
  } catch (error) {
    if (error.errcode !== 5) throw error; // SQLITE_BUSY
    return false;
  }
}

if (acquire()) {
  rmSync(addressFile, { force: true });
  process.once('exit', () => {
    rmSync(addressFile, { force: true });
    lock.close();
  });
  const { url } = await import('./server/dist/main.mjs');
  writeFileSync(addressFile, url);
  openBrowser(url);
  console.log('按 Ctrl+C 停止墨叽。');
} else {
  lock.close();
  if (!existsSync(addressFile)) throw new Error('此目录中的墨叽正在启动，请稍后再打开。');
  const url = readFileSync(addressFile, 'utf8');
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url)) throw new Error('本地服务地址无效。');
  console.log(`墨叽已在运行：${url}`);
  openBrowser(url);
}
