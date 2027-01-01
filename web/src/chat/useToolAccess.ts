import { useState } from 'react';
import { needsSetup, toolKind, type ToolAccess } from '@shared/chat/tools.ts';
import type { ApprovalKind, Settings } from '@shared/settings/channels.ts';
import type { Page } from '@shared/chat/events.ts';
import { api } from '../api/index.ts';

interface Options {
  id?: string;
  page?: Page;
  settings?: Settings;
  configure: (tool: ApprovalKind) => void;
  updateAccess: (next: ToolAccess) => void;
  act: (action: () => Promise<void>) => Promise<void>;
}

type SetupRequest = { tool: ApprovalKind } | { runId: string; toolCallId: string };

export function useToolAccess({ id, page, settings, configure, updateAccess, act }: Options) {
  const [requested, setRequested] = useState<SetupRequest>();
  const [newAccess, setNewAccess] = useState<ToolAccess>({});
  const pending = page?.pending;
  const missing = pending && settings && needsSetup(pending.toolName, settings);
  const access = id ? page?.access : newAccess;
  const active = {
    search: !!settings?.searchId && (access?.search ?? settings.autoApprove.search),
    image: !!settings?.image && (access?.image ?? settings.autoApprove.image),
  };

  function setAccess(tool: ApprovalKind, enabled: boolean) {
    if (!id) {
      setNewAccess((prev) => ({ ...prev, [tool]: enabled }));
      return;
    }
    void act(async () => updateAccess(await api.access(id, tool, enabled)));
  }

  function approve(allow: boolean, config = settings) {
    if (!pending || !config) return;
    const { runId, toolCallId, toolName } = pending;
    const setup = needsSetup(toolName, config);
    if (allow && setup) {
      setRequested({ runId, toolCallId });
      configure(setup);
      return;
    }
    void act(async () => updateAccess(await api.approve({ runId, toolCallId, allow })));
  }

  function choose(kind: ApprovalKind) {
    if (active[kind]) return setAccess(kind, false);
    if (pending && toolKind(pending.toolName) === kind) return approve(true);
    if (kind === 'search' ? settings?.searchId : settings?.image) return setAccess(kind, true);
    setRequested({ tool: kind });
    configure(kind);
  }

  function configured(next: Settings) {
    if (!requested) return;
    if ('tool' in requested) setAccess(requested.tool, true);
    else if (pending && pending.runId === requested.runId && pending.toolCallId === requested.toolCallId)
      approve(true, next);
  }

  return {
    active,
    choose,
    approve,
    configured,
    missing,
    newAccess,
    cancelSetup: () => setRequested(undefined),
    clearNewAccess: () => setNewAccess({}),
  };
}
