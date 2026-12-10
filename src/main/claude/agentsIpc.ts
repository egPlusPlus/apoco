import type { Tracer } from '@opentelemetry/api';
import { z } from 'zod';
import {
  agentsChannels,
  AgentsViewSchema,
  BuilderModeSchema,
  promptLength,
  PromptSaveRequestSchema,
  PromptSaveResultSchema,
  type PromptSaveResult,
} from '../../shared/agentsIpc.js';
import type { Db } from '../db/db.js';
import { guarded, type IpcLike } from '../ipcGuard.js';
import { builderMode, listAgents, savePrompt, setBuilderMode } from './promptVersions.js';

export interface AgentsIpcDeps {
  readonly db: Db;
  readonly tracer: Tracer;
}

const NO_ARGS = z.tuple([z.undefined().optional()]);

/**
 * Builder mode's channels, behind registerIpc's guard. None calls Claude. Spans hold agent
 * names, versions and sizes, never prompt text.
 */
export function registerAgentsIpc(ipc: IpcLike, deps: AgentsIpcDeps): void {
  const { db, tracer } = deps;
  guarded(ipc, agentsChannels.list, {
    args: NO_ARGS,
    result: AgentsViewSchema,
    trace: { tracer, span: 'query.agents' },
    run: () => listAgents(db),
  });
  guarded(ipc, agentsChannels.save, {
    args: z.tuple([PromptSaveRequestSchema]),
    result: PromptSaveResultSchema,
    refused: { ok: false, error: 'malformed' },
    trace: { tracer, span: 'agent.prompt.save' },
    run: (span, { agent, text, baseVersion }) => {
      // Main reads the switch itself at save time: a window can't edit prompts with it off.
      const result: PromptSaveResult = builderMode(db).on
        ? savePrompt(db, agent, text, baseVersion)
        : { ok: false, error: 'builder-mode-off' };
      span?.setAttributes({
        'agent.name': agent,
        'prompt.length_utf16': promptLength(text),
        'prompt.base_version': baseVersion,
        ...(result.ok ? { 'prompt.version': result.version } : { 'prompt.error': result.error }),
      });
      return result;
    },
  });
  guarded(ipc, agentsChannels.builderMode, {
    args: NO_ARGS,
    result: BuilderModeSchema,
    run: () => builderMode(db),
  });
  guarded(ipc, agentsChannels.setBuilderMode, {
    args: z.tuple([BuilderModeSchema]),
    result: BuilderModeSchema,
    trace: { tracer, span: 'settings.builder_mode' },
    run: (_span, mode) => setBuilderMode(db, mode),
  });
}
