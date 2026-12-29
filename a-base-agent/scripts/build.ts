import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

/** 服务与脚本 CLI 的 Node ESM 产物；外部依赖由部署环境提供。 */
const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as { dependencies: Record<string, string> };
await build({
  entryPoints: { server: 'server.ts', cli: 'src/cli/main.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: Object.keys(manifest.dependencies),
  sourcemap: true,
});
