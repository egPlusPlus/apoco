import type { IpcRenderer } from 'electron';
import type { ApocoBridge } from '../../shared/ipc.js';
import type {
  AgentView,
  BuilderMode,
  PromptSaveResult,
  agentsChannels,
} from '../../shared/agentsIpc.js';

// Bundled into the sandboxed preload, so it imports types only: channel names are type-checked.
const QUERY_AGENTS: (typeof agentsChannels)['list'] = 'query:agents';
const PROMPT_SAVE: (typeof agentsChannels)['save'] = 'agent:prompt:save';
const QUERY_BUILDER: (typeof agentsChannels)['builderMode'] = 'query:builder-mode';
const SET_BUILDER: (typeof agentsChannels)['setBuilderMode'] = 'settings:builder-mode';

/** The Builder mode part of window.apoco. */
export const ipcPreload = (
  ipc: IpcRenderer,
): Pick<ApocoBridge, 'agents' | 'savePrompt' | 'builderMode' | 'setBuilderMode'> => ({
  agents: () => ipc.invoke(QUERY_AGENTS) as Promise<AgentView[]>,
  savePrompt: (request) => ipc.invoke(PROMPT_SAVE, request) as Promise<PromptSaveResult>,
  builderMode: () => ipc.invoke(QUERY_BUILDER) as Promise<BuilderMode>,
  setBuilderMode: (mode) => ipc.invoke(SET_BUILDER, mode) as Promise<BuilderMode>,
});
