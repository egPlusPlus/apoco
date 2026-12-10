import { useCallback, useEffect, useState } from 'react';
import {
  AgentsViewSchema,
  BuilderModeSchema,
  MAX_PROMPT_CHARS,
  PromptSaveResultSchema,
  PromptTextSchema,
  type AgentId,
  type AgentView,
} from '../../src/shared/agentsIpc';

const NO_BRIDGE = 'Open Apoco from the Mac app, not a browser.';
const SAVE_ERRORS = {
  malformed: `A prompt can’t be blank or longer than ${MAX_PROMPT_CHARS.toLocaleString('en-US')} characters.`,
  'no-prompt': 'This agent has no prompt to edit yet.',
  conflict: 'It was saved from another window since you opened it. Showing that version now.',
} as const;

/** "case_writer" → "Case writer". */
export function agentLabel(agent: AgentId): string {
  const words = agent.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Settings' switch for Builder mode (settings.builder_mode): shows Agents in the sidebar. */
export function BuilderSection({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  const [failed, setFailed] = useState(false);
  const flip = () => {
    const bridge = window.apoco;
    (bridge === undefined
      ? Promise.reject(new Error('no bridge'))
      : bridge.setBuilderMode({ on: !on })
    )
      .then((raw) => {
        setFailed(false);
        onChange(BuilderModeSchema.parse(raw).on);
      })
      .catch(() => {
        setFailed(true);
      });
  };
  return (
    <section className="card" aria-labelledby="builder-h">
      <div className="voice-row">
        <div>
          <h2 id="builder-h">Builder mode</h2>
          <p className="muted small">Shows the agents and lets you edit their prompts.</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="Builder mode"
          className="secondary"
          onClick={flip}
        >
          {on ? 'On' : 'Off'}
        </button>
      </div>
      {failed && (
        <p className="key-msg error" role="alert">
          Couldn’t change Builder mode.
        </p>
      )}
    </section>
  );
}

/** Builder mode's Agents screen: each agent's current prompt; Save adds a new version. */
export function AgentsScreen() {
  const [agents, setAgents] = useState<AgentView[] | undefined>();
  const [picked, setPicked] = useState<AgentId>('tutor');
  const [draft, setDraft] = useState('');
  const [message, setMessage] = useState<{ text: string; error: boolean } | undefined>();

  const load = useCallback((agent: AgentId) => {
    const bridge = window.apoco;
    (bridge === undefined ? Promise.reject(new Error('no bridge')) : bridge.agents())
      .then((raw) => {
        const list = AgentsViewSchema.parse(raw);
        setAgents(list);
        setDraft(list.find((a) => a.agent === agent)?.prompt?.text ?? '');
      })
      .catch(() => {
        const text = bridge === undefined ? NO_BRIDGE : 'Couldn’t load the agents.';
        setMessage({ text, error: true });
      });
  }, []);

  useEffect(() => {
    load('tutor');
  }, [load]);

  const current = agents?.find((a) => a.agent === picked)?.prompt ?? null;
  const pick = (agent: AgentId) => {
    setPicked(agent);
    setMessage(undefined);
    setDraft(agents?.find((a) => a.agent === agent)?.prompt?.text ?? '');
  };

  const save = async () => {
    const bridge = window.apoco;
    if (bridge === undefined || current === null) return;
    try {
      const result = PromptSaveResultSchema.parse(
        await bridge.savePrompt({ agent: picked, text: draft, baseVersion: current.version }),
      );
      if (result.ok)
        setMessage({
          text: `Saved as version ${String(result.version)}. New calls use it.`,
          error: false,
        });
      else setMessage({ text: SAVE_ERRORS[result.error], error: true });
      if (result.ok || result.error === 'conflict') load(picked);
    } catch {
      setMessage({ text: 'Couldn’t save the prompt.', error: true });
    }
  };

  const valid = PromptTextSchema.safeParse(draft).success;
  return (
    <>
      <h1>Agents</h1>
      <p className="muted">
        Every save becomes a new version, and every call records which version ran.
      </p>
      <div className="agents">
        <ul className="agent-list" aria-label="Agents">
          {agents?.map((a) => (
            <li key={a.agent}>
              <button
                type="button"
                className="nav-item"
                aria-current={a.agent === picked ? 'true' : undefined}
                onClick={() => {
                  pick(a.agent);
                }}
              >
                {agentLabel(a.agent)}
                <span className="muted small">
                  {a.prompt === null ? ' · no prompt yet' : a.prompt.edited ? ' · edited' : ''}
                </span>
              </button>
            </li>
          ))}
        </ul>
        <section className="card agent-editor" aria-labelledby="agent-h">
          <h2 id="agent-h">{agentLabel(picked)}</h2>
          {current === null ? (
            <p className="muted">This agent isn’t built yet, so it has no prompt.</p>
          ) : (
            <>
              <p className="muted small" data-testid="prompt-version">
                Version {current.version}
                {current.edited ? ' · edited' : ' · default'}
              </p>
              <textarea
                aria-label={`${agentLabel(picked)} prompt`}
                value={draft}
                rows={14}
                onChange={(e) => {
                  setDraft(e.target.value);
                }}
              />
              <div className="key-actions">
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    setDraft(current.defaultText);
                  }}
                >
                  Reset to default
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={!valid || draft === current.text}
                  onClick={() => void save()}
                >
                  Save
                </button>
              </div>
            </>
          )}
          {message !== undefined && (
            <p
              className={message.error ? 'key-msg error' : 'key-msg'}
              role={message.error ? 'alert' : 'status'}
              data-testid="prompt-message"
            >
              {message.text}
            </p>
          )}
        </section>
      </div>
    </>
  );
}
