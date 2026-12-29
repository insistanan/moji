/** 持久事件分页查询、会话级 SSE 订阅与模型调用账目。 */
import { Router, type Response } from 'express';
import { z } from 'zod';
import { MODEL_CALL_KINDS, type AgentEventEnvelope, type AgentService } from '#agent/index.ts';
import { asyncRoute } from './helpers.ts';
import { readLastEventId, sseFrame, createSseWriter, MAX_PENDING_LIVE_BYTES, type SseOptions } from './sse.ts';
import { booleanQuery, cursorPageFields, eventTypesField, toEventTypes } from './schemas.ts';

const SESSION_DIRECTORY_EVENTS: ReadonlySet<string> = new Set([
  'session_created',
  'session_updated',
  'session_deleted',
]);
const SNAPSHOT_AFTER_EVENTS: ReadonlySet<string> = new Set([
  'run_finished',
  'branch_switched',
  'compaction_started',
  'compaction_finished',
  'compaction_failed',
  'steering_applied',
]);

/** 先订阅再读快照。以快照起始游标为界，补发和实时缓冲各交付一侧，临时事件只走实时侧。 */
async function openStream<TState>(
  service: AgentService<TState>,
  res: Response,
  options: SseOptions | undefined,
  relevant: (event: AgentEventEnvelope<TState>) => boolean,
  prepare: () => Promise<{ cursor: number; frames: Iterator<string> }>,
  after?: (event: AgentEventEnvelope<TState>, writer: ReturnType<typeof createSseWriter>) => void
) {
  const buffered: AgentEventEnvelope<TState>[] = [];
  let bytes = 0;
  let deliver: ((event: AgentEventEnvelope<TState>) => void) | undefined;
  const unsubscribe = service.events.onAny((event) => {
    if (res.destroyed || !relevant(event)) {
      return;
    }
    if (deliver) {
      return deliver(event);
    }
    bytes += Buffer.byteLength(JSON.stringify(event));
    if (bytes > (options?.maxPendingBytes ?? MAX_PENDING_LIVE_BYTES)) {
      res.destroy();
      return;
    }
    buffered.push(event);
  });
  res.once('close', unsubscribe);
  try {
    const { cursor, frames } = await prepare();
    if (res.destroyed) {
      return;
    }
    const writer = createSseWriter(res, frames, options);
    deliver = (event) => {
      if (event.cursor !== null && event.cursor <= cursor) {
        return;
      }
      writer.write(sseFrame('agent_event', event, event.cursor));
      after?.(event, writer);
    };
    for (const event of buffered) {
      deliver(event);
    }
    buffered.length = 0;
  } catch (error) {
    res.off('close', unsubscribe);
    unsubscribe();
    throw error;
  }
}

export function createEventsRouter<TState>(service: AgentService<TState>, sse?: SseOptions): Router {
  const router = Router();
  router.get(
    '/api/model-calls',
    asyncRoute(async (req, res) => {
      const query = z
        .object({
          sessionId: z.string().min(1).optional(),
          runId: z.string().min(1).optional(),
          rootRunId: z.string().min(1).optional(),
          kind: z.enum(MODEL_CALL_KINDS).optional(),
          includeDescendants: booleanQuery.optional(),
          ...cursorPageFields,
        })
        .parse(req.query);
      res.json(await service.queryModelCalls(query));
    })
  );
  router.get(
    '/api/events',
    asyncRoute(async (req, res) => {
      const query = z
        .object({
          ...cursorPageFields,
          sessionId: z.string().min(1).optional(),
          runId: z.string().min(1).optional(),
          types: eventTypesField,
        })
        .parse(req.query);
      res.json(await service.queryEvents({ ...query, types: toEventTypes(query.types) }));
    })
  );
  router.get(
    '/api/session-directory',
    asyncRoute(async (_req, res) => {
      res.json(await service.getSessionDirectory());
    })
  );
  router.get(
    '/api/session-directory/events',
    asyncRoute(async (_req, res) => {
      await openStream(
        service,
        res,
        sse,
        (event) => SESSION_DIRECTORY_EVENTS.has(event.type),
        async () => {
          const initial = await service.getSessionDirectory();
          return {
            cursor: initial.eventCursor,
            frames: [sseFrame('session_directory', initial, initial.eventCursor)][Symbol.iterator](),
          };
        }
      );
    })
  );
  router.get(
    '/api/sessions/:id/events',
    asyncRoute(async (req, res) => {
      const { view } = z.object({ view: z.enum(['state', 'legacy']).default('legacy') }).parse(req.query);
      const sessionId = req.params.id;
      const snapshot = () => (view === 'state' ? service.getSessionState(sessionId) : service.getSnapshot(sessionId));
      const cursor = readLastEventId(req);
      const limit = 1000;
      await openStream(
        service,
        res,
        sse,
        (event) => event.sessionId === sessionId || (view === 'legacy' && SESSION_DIRECTORY_EVENTS.has(event.type)),
        async () => {
          const initial = await snapshot();
          const events =
            cursor === undefined ? [] : await service.getEventsAfter(cursor, limit + 1, sessionId, view === 'legacy');
          const replay = events.filter((event) => event.cursor !== null && event.cursor <= initial.eventCursor);
          function* initialFrames() {
            for (const event of replay.slice(0, limit)) {
              yield sseFrame('agent_event', event, event.cursor);
            }
            yield sseFrame('connected', { sessionId, replayTruncated: replay.length > limit });
            yield sseFrame('session_snapshot', initial, initial.eventCursor);
          }
          return { cursor: initial.eventCursor, frames: initialFrames() };
        },
        (event, writer) => {
          if (event.sessionId !== sessionId) {
            return;
          }
          if (SNAPSHOT_AFTER_EVENTS.has(event.type)) {
            writer.snapshot(async () => {
              const current = await snapshot();
              return sseFrame('session_snapshot', current, current.eventCursor);
            });
          } else if (event.type === 'session_deleted') {
            writer.snapshot();
          }
        }
      );
    })
  );
  return router;
}
