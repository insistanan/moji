import { z } from 'zod';

export const modelName = z.string().trim().min(1, '请输入模型名称');
export const choice = z.object({ channelId: z.uuid(), model: modelName });
export type ChatChoice = z.infer<typeof choice>;
