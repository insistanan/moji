import { z } from 'zod';

const label = z.string().trim().min(1).max(80);
const value = z.string().trim().min(1).max(240);
const pair = z.object({ label, value });
const step = z.object({ label, title: value, text: z.string().max(800) });
const color = pair.extend({ value: z.string().regex(/^#[a-f0-9]{6}$/i) });
const bar = z.object({ label, value: z.number().nonnegative() });
const choice = z.object({ title: label, text: value, points: z.array(value).min(1).max(6) });

export const presentation = z.discriminatedUnion('type', [
  z.object({ type: z.literal('timeline'), items: z.array(step).min(1).max(8) }),
  z.object({ type: z.literal('palette'), items: z.array(color).min(1).max(8) }),
  z.object({ type: z.literal('metrics'), items: z.array(pair).min(1).max(8) }),
  z.object({ type: z.literal('bars'), title: label, unit: z.string().max(15), items: z.array(bar).min(1).max(10) }),
  z.object({ type: z.literal('comparison'), items: z.array(choice).min(2).max(3) }),
  z.object({ type: z.literal('checklist'), title: label, items: z.array(value).min(1).max(16) }),
]);
export type Presentation = z.infer<typeof presentation>;
