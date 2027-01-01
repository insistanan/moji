export const host = { platform: process.platform, arch: process.arch };
export const version = process.env.MOJI_VERSION ?? 'local';
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version)) throw new Error('版本号格式不正确');

export function artifact({ platform, arch }) {
  const os = { win32: 'windows', darwin: 'macos', linux: 'linux' }[platform];
  if (!os || !['x64', 'arm64'].includes(arch) || (platform === 'win32' && arch !== 'x64')) {
    throw new Error(`不支持的发行目标：${platform}-${arch}`);
  }
  const windows = platform === 'win32';
  const launcher = { win32: 'Moji.exe', darwin: 'Moji.command', linux: 'moji' }[platform];
  const filename = `Moji-${version}-${os}-${arch}.${windows ? 'zip' : 'tar.gz'}`;
  return { windows, launcher, filename };
}
