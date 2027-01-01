import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { version } from './target.mjs';

export function debian(temp, runtime, arch) {
  const architecture = { x64: 'amd64', arm64: 'arm64' }[arch];
  const revision = version === 'local' ? '0~local' : version.replace(/^v/, '').replace('-', '~');
  const root = join(temp, 'deb');
  function file(path, text, mode = 0o644) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, { mode });
  }
  file('DEBIAN/control', `Package: moji
Version: ${revision}
Architecture: ${architecture}
Maintainer: Moji <insistanan@users.noreply.github.com>
Depends: libc6 (>= 2.28), libstdc++6, libgcc-s1
Recommends: xdg-utils, fonts-noto-cjk
Description: Local AI chat and offline HTML export
`);
  file('usr/bin/moji', `#!/bin/sh
set -eu
cd /opt/moji
exec ./runtime/node ./runtime/portable.mjs --installed
`, 0o755);
  file('usr/share/applications/moji.desktop', `[Desktop Entry]
Type=Application
Name=Moji
Name[zh_CN]=墨叽
Exec=/usr/bin/moji
Terminal=true
Categories=Office;
`);
  cpSync(runtime, join(root, 'opt/moji/runtime'), { recursive: true });
  const filename = `Moji-${version}-linux-${architecture}.deb`;
  execFileSync('dpkg-deb', ['--root-owner-group', '--build', root, join(temp, filename)], { stdio: 'inherit' });
  return filename;
}
