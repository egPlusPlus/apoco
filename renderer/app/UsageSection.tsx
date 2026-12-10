import { useEffect, useState } from 'react';
import { formatTokens, UsageMonthSchema, type UsageMonth } from '../../src/shared/usageIpc';

type View =
  { kind: 'loading' } | { kind: 'ready'; usage: UsageMonth } | { kind: 'error'; text: string };

const NO_BRIDGE = 'Open Apoco from the Mac app, not a browser.';
const BROKE = 'Couldn’t read this month’s usage. Try reopening Settings.';

const ROWS: readonly { key: keyof Omit<UsageMonth, 'from' | 'to'>; label: string }[] = [
  { key: 'inputTokens', label: 'Input tokens' },
  { key: 'outputTokens', label: 'Output tokens' },
  { key: 'cacheReadTokens', label: 'Cache reads' },
  { key: 'cacheWriteTokens', label: 'Cache writes' },
];

/** "December 2026", for the local month that starts at `from`. */
function monthName(from: number): string {
  return new Date(from).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
}

/** This calendar month's token counts from agent_runs (query:usage). Counts only, no prices. */
export function UsageSection() {
  const [view, setView] = useState<View>({ kind: 'loading' });

  useEffect(() => {
    const bridge = window.apoco;
    if (bridge === undefined) {
      setView({ kind: 'error', text: NO_BRIDGE });
      return;
    }
    let live = true;
    bridge
      .usageThisMonth()
      .then((raw) => {
        if (live) setView({ kind: 'ready', usage: UsageMonthSchema.parse(raw) });
      })
      .catch(() => {
        if (live) setView({ kind: 'error', text: BROKE });
      });
    return () => {
      live = false;
    };
  }, []);

  return (
    <section className="card" aria-labelledby="usage-h">
      <div>
        <h2 id="usage-h">Usage this month</h2>
        <p className="muted small" data-testid="usage-month">
          {view.kind === 'ready' ? `${monthName(view.usage.from)} · ` : ''}
          Tokens used by Apoco’s Claude calls since the 1st, in your Mac’s time zone. Anthropic
          bills them to your account.
        </p>
      </div>
      {view.kind === 'ready' && (
        <dl className="usage" data-testid="usage">
          {ROWS.map((row) => (
            <div key={row.key} className="usage-row">
              <dt>{row.label}</dt>
              <dd className="mono" data-testid={`usage-${row.key}`}>
                {formatTokens(view.usage[row.key])}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {view.kind === 'loading' && <p className="muted small">Counting…</p>}
      {view.kind === 'error' && (
        <p className="key-msg error" role="alert">
          {view.text}
        </p>
      )}
    </section>
  );
}
