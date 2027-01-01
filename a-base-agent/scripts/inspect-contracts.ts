import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { APPROVAL_ACTIONS, SESSION_APPROVAL_MODES } from '#agent/client/index.ts';
import { CLI_COMMANDS } from '../src/cli/help.ts';
import { codeTokens, sourceFiles } from './import-graph.ts';

/** 只读源码，不导入服务、不读取环境值或配置文件。动态注册路径与动态环境变量名需查看来源文件。 */
export function inspectContracts(root = process.cwd()) {
  const tokens = (file: string) => codeTokens(readFileSync(resolve(root, file), 'utf8')).map((token) => token[0]);
  const literal = (token: string) => (/^['"]/.test(token) ? token.slice(1, -1) : undefined);
  const routes: Array<{ method: string; path: string; file: string }> = [];
  const environment: Array<{ name: string; file: string }> = [];
  function isRoute(source: string[], i: number) {
    return (
      ['app', 'router'].includes(source[i]) &&
      source[i + 1] === '.' &&
      ['get', 'post', 'patch', 'put', 'delete', 'all'].includes(source[i + 2]) &&
      source[i + 3] === '('
    );
  }

  for (const file of ['server.ts', ...sourceFiles(root, 'src')]) {
    const source = tokens(file);
    for (let i = 0; i < source.length; i++) {
      if (file.startsWith('src/server/') && isRoute(source, i)) {
        const path = literal(source[i + 4]);
        if (path) {
          routes.push({ method: source[i + 2].toUpperCase(), path, file });
        }
      }
      if (source[i] === 'env' && (source[i - 1] !== '.' || source[i - 2] === 'process')) {
        const name = source[i + 1] === '.' ? source[i + 2] : source[i + 1] === '[' ? literal(source[i + 2]) : undefined;
        if (name) {
          environment.push({ name, file });
        }
      }
    }
  }
  const cliSource = tokens('src/cli/main.ts').join(' ');
  const cliExitCodes = [
    ...new Set([
      0,
      ...[...cliSource.matchAll(/process \. exitCode = ([^;]+);/g)].flatMap((match) =>
        [...match[1].matchAll(/\b\d+\b/g)].map((value) => Number(value[0]))
      ),
    ]),
  ].sort();
  return {
    routes,
    environment,
    approvalActions: APPROVAL_ACTIONS,
    sessionApprovalModes: SESSION_APPROVAL_MODES,
    cli: CLI_COMMANDS,
    cliExitCodes,
  };
}

if (import.meta.main) {
  console.log(JSON.stringify(inspectContracts(), null, 2));
}
