import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentName } from './agents.js';

// Which agent a request below the SDK belongs to. ClaudeClient sets it around each call, so the
// record and replay transports (recording.ts) can name the agent without anything extra being
// sent to Anthropic.

const current = new AsyncLocalStorage<AgentName>();

export function withCallAgent<T>(agent: AgentName, call: () => T): T {
  return current.run(agent, call);
}

/** The agent whose ClaudeClient call made this request, or undefined outside one. */
export function callAgent(): AgentName | undefined {
  return current.getStore();
}
