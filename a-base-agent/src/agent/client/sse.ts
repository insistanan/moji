/** 浏览器安全的 SSE 解码器；只解析完整帧，异常结束交由调用方重连。 */
export async function* readSseFrames(
  response: Response,
  signal: AbortSignal
): AsyncGenerator<{ event: string; data: unknown }> {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    throw new Error('Expected an SSE response');
  }
  if (!response.body) {
    throw new Error('SSE response has no body');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let cancelError: unknown;
  let hasCancelError = false;
  let failed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer = (buffer + decoder.decode(value, { stream: !done })).replace(/\r\n/g, '\n');
      for (let boundary = buffer.indexOf('\n\n'); boundary >= 0; boundary = buffer.indexOf('\n\n')) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let event = '';
        const data: string[] = [];
        for (const line of frame.split('\n')) {
          if (line.startsWith('event:')) {
            event = line.slice(6).trimStart();
          }
          if (line.startsWith('data:')) {
            data.push(line.slice(5).trimStart());
          }
        }
        if (event && data.length) {
          yield { event, data: JSON.parse(data.join('\n')) };
        }
      }
      if (done) {
        break;
      }
    }
    if (buffer.trim()) {
      throw new Error('SSE connection ended with an incomplete frame');
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await reader.cancel();
    } catch (error) {
      if (!failed && !signal.aborted) {
        cancelError = error;
        hasCancelError = true;
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (hasCancelError) {
    throw cancelError;
  }
}
