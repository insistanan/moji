import { z } from 'zod';
import { defineTool } from '#agent/index.ts';
import { callHostTool, forwardToolResult } from './callback.ts';
import { hostEnvironment } from './host-environment.ts';

const picture = z.object({
  ref: z.string().regex(/^asset-[a-f0-9]{16}$/),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  data: z.string().min(1).max(13981016),
});
const path = z.string().min(1).describe('工作区相对路径');
const range = { path: path.optional(), limit: z.number().int().positive().max(500).optional() };

export function createWorkspaceTools(resolveRootSessionId: (sessionId: string) => Promise<string>) {
  function tool(name: string, description: string, schema: z.ZodObject, readOnly = true) {
    return defineTool({
      name,
      description,
      schema,
      catalog: { visibility: 'direct', category: 'workspace' },
      readOnly,
      concurrencySafe: readOnly,
      requiresApproval: !readOnly,
      ...(name === 'shell' ? { timeoutMs: 130000 } : {}),
      async resolveExecution(input, ctx) {
        const sessionId = await resolveRootSessionId(ctx.sessionId);
        const scope = { sessionId, runId: ctx.runId };
        if (readOnly) {
          return { effectiveInput: { ...input, ...scope } };
        }
        const res = await callHostTool(
          '/internal/tools/preview?' + new URLSearchParams(scope),
          { ...input, tool: name },
          ctx.signal
        );
        return res.ok ? { effectiveInput: { ...input, ...scope, ...res.data } } : { earlyError: res.error };
      },
      async execute(input, ctx) {
        const { sessionId, runId, workspace } = input as Record<string, string>;
        const params = new URLSearchParams({ sessionId, runId, workspace: workspace ?? '' });
        const res = await callHostTool('/internal/tools/' + name + '?' + params, input, ctx.signal);
        return forwardToolResult(res, ctx);
      },
    });
  }
  function imageTool(purpose: 'display' | 'analyze') {
    const displayOnly = purpose === 'display';
    return defineTool({
      name: displayOnly ? 'workspace_image_ref' : 'workspace_image',
      description: displayOnly
        ? '为工作区图片创建本次回复可用的展示引用，仅返回 seed-image 标识。插图、配图、图文列表用这个工具，不能据此判断画面。'
        : '查看工作区图片以分析画面或识别文字。仅展示或排版请用 workspace_image_ref。',
      schema: z.object({ path }),
      catalog: { visibility: 'direct', category: 'workspace' },
      readOnly: true,
      requiresApproval: true,
      allowSessionAutoApprove: false,
      async resolveExecution(input, ctx) {
        if (!displayOnly && ctx.imageInput === false) {
          return { earlyError: '当前无法发送图片给模型。仅需展示时可用 workspace_image_ref。' };
        }
        const sessionId = await resolveRootSessionId(ctx.sessionId);
        const info = await hostEnvironment(sessionId, ctx.runId);
        return { effectiveInput: { path: input.path, sessionId, runId: ctx.runId, workspace: info.workspaceDir } };
      },
      async execute(input, ctx) {
        const { sessionId, workspace } = input as Record<string, string>;
        if (!workspace || sessionId !== (await resolveRootSessionId(ctx.sessionId))) {
          return ctx.result.error('图片所属工作区已改变，请重新选择。');
        }
        const params = new URLSearchParams({ sessionId, runId: ctx.runId, workspace });
        const result = await callHostTool(
          '/internal/tools/workspace_image?' + params,
          { path: input.path },
          ctx.signal
        );
        if (!result.ok) {
          return ctx.result.error(result.error);
        }
        const image = picture.parse(result.data);
        return ctx.result.parts([
          { type: 'text', text: `seed-image:${image.ref}` },
          {
            type: 'image',
            mimeType: image.mimeType,
            data: image.data,
            displayOnly,
          },
        ]);
      },
    });
  }
  return [
    imageTool('display'),
    imageTool('analyze'),
    tool('glob', '按通配符查找文件和目录，例如 **/*.ts。', z.object({ ...range, pattern: z.string().min(1) })),
    tool(
      'grep',
      '搜索文本，返回相对路径、行号和片段。regex 启用正则，glob 限定文件。',
      z.object({
        ...range,
        pattern: z.string().min(1),
        regex: z.boolean().optional(),
        ignoreCase: z.boolean().optional(),
        glob: z.string().optional(),
      })
    ),
    tool(
      'read_file',
      '按行读取，起始行为 1。',
      z.object({
        path,
        offsetLine: z.number().int().positive().optional(),
        limitLines: z.number().int().positive().max(1000).optional(),
      })
    ),
    tool('write_file', '新建或整体覆盖文本文件。', z.object({ path, content: z.string() }), false),
    tool(
      'edit_file',
      '在同一原文中精确替换，每段须唯一、不重叠。',
      z.object({ path, edits: z.array(z.object({ oldText: z.string().min(1), newText: z.string() })).min(1) }),
      false
    ),
    tool(
      'shell',
      '在工作区运行命令，默认自动选择解释器，超时 30 秒。',
      z.object({
        command: z.string().min(1),
        shell: z.enum(['auto', 'pwsh', 'powershell', 'cmd', 'bash', 'sh']).optional(),
        timeoutSec: z.number().int().min(1).max(120).optional(),
      }),
      false
    ),
  ];
}
export const workspaceTools = createWorkspaceTools(async (id) => id);
