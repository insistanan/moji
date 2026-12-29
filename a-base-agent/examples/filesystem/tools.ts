/**
 * 外置参考示例工具包：read 与 write（基于 defineTool SDK 实现）。
 *
 * 注意：内核本身不绑定任何文件系统工具；本文件仅作为给外部宿主演示的“按需挂载参考实现”，
 * 展示如何用十几行代码写出带路径沙箱隔离、行区间读取、只读并发、写前审批与编目元数据的自定义工具。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ToolDefinition, ToolVisibility } from '#agent/index.ts';
import { defineTool } from '#agent/index.ts';

export interface ReferenceFsToolsOptions {
  /** 允许读写的安全根目录（所有相对/绝对路径均严格限制在此目录内，阻止路径穿越）。 */
  rootDir: string;
  /** 工具在 Catalog 中的默认暴露方式，默认 'deferred'。 */
  visibility?: ToolVisibility;
  /** 是否允许 write 工具跳过审批，默认 false（写入必须审批）。 */
  autoApproveWrite?: boolean;
}

/** 严格路径沙箱校验：解析规范路径并确保位于 rootDir 之内。 */
function resolveSandboxedPath(rootDir: string, targetPath: string): string {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(root, targetPath);
  const rel = path.relative(root, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Access denied: "${targetPath}" escapes sandbox root (${root})`);
  }
  return resolved;
}

/** 构造可插拔的 read / write 参考示例工具数组。 */
export function createReferenceFsTools<TState = any>(options: ReferenceFsToolsOptions): ToolDefinition<any, TState>[] {
  const visibility = options.visibility ?? 'deferred';

  const readSchema = z.object({
    path: z.string().min(1).describe('Relative or workspace-scoped file path'),
    startLine: z.number().int().min(1).optional().describe('Optional 1-based starting line'),
    limit: z.number().int().min(1).max(2000).optional().describe('Maximum number of lines to return'),
  });

  const readTool = defineTool<typeof readSchema, TState>({
    name: 'read',
    description:
      'Read UTF-8 text content from a file inside the workspace root, optionally sliced by 1-based line range.',
    schema: readSchema,
    readOnly: true,
    concurrencySafe: true,
    requiresApproval: false,
    catalog: {
      visibility,
      category: 'filesystem',
      tags: ['file', 'read', 'inspect', 'text'],
      triggers: ['read file', 'view file', 'cat', 'inspect code', '读文件', '查看文件'],
      diffSummary: 'Read-only UTF-8 text reader scoped to rootDir',
    },
    execute(input, ctx) {
      const fullPath = resolveSandboxedPath(options.rootDir, input.path);
      const raw = readFileSync(fullPath, 'utf8');
      const lines = raw.split(/\r?\n/);
      const startIdx = Math.max(0, (input.startLine ?? 1) - 1);
      const endIdx = input.limit ? Math.min(lines.length, startIdx + input.limit) : lines.length;
      const sliced = lines.slice(startIdx, endIdx).map((line, i) => `${startIdx + i + 1}: ${line}`);
      return ctx.result.text(sliced.join('\n'), {
        path: input.path,
        totalLines: lines.length,
        returnedRange: [startIdx + 1, endIdx],
      });
    },
  });

  const writeSchema = z.object({
    path: z.string().min(1).describe('Relative or workspace-scoped file path'),
    content: z.string().describe('Complete UTF-8 content to write'),
  });

  const writeTool = defineTool<typeof writeSchema, TState>({
    name: 'write',
    description:
      'Write or overwrite UTF-8 text content to a file inside the workspace root (creates parent directories if missing).',
    schema: writeSchema,
    concurrencySafe: false,
    requiresApproval: !options.autoApproveWrite,
    catalog: {
      visibility,
      category: 'filesystem',
      tags: ['file', 'write', 'create', 'edit'],
      triggers: ['write file', 'save file', 'create file', '写文件', '保存文件'],
      diffSummary: 'Workspace-scoped file writer with approval gate',
    },
    execute(input, ctx) {
      const fullPath = resolveSandboxedPath(options.rootDir, input.path);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, input.content, 'utf8');
      return ctx.result.json({
        ok: true,
        path: input.path,
        bytesWritten: Buffer.byteLength(input.content, 'utf8'),
      });
    },
  });

  return [readTool, writeTool];
}
