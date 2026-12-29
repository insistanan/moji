import type { Response } from 'express';

export function openEvents<T>(res: Response) {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 20000);
  res.once('close', () => clearInterval(heartbeat));
  return (event: T) => res.write(`data: ${JSON.stringify(event)}\n\n`);
}
