import { useEffect, useState } from 'react';
import { HealthReportSchema, type ApocoBridge, type HealthReport } from '../../src/shared/ipc';

declare global {
  interface Window {
    apoco?: ApocoBridge;
  }
}

const NO_BRIDGE = 'Open Apoco from the Mac app, not a browser.';
const NO_DB = 'The app could not reach its database.';

class NoBridgeError extends Error {}

async function loadHealth(): Promise<HealthReport> {
  const bridge = window.apoco;
  if (bridge === undefined) throw new NoBridgeError();
  return HealthReportSchema.parse(await bridge.health());
}

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; report: HealthReport }
  | { kind: 'error'; message: string };

export function HomeScreen() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    let live = true;
    loadHealth()
      .then((report) => {
        if (live) setState({ kind: 'ready', report });
      })
      .catch((error: unknown) => {
        if (live)
          setState({ kind: 'error', message: error instanceof NoBridgeError ? NO_BRIDGE : NO_DB });
      });
    return () => {
      live = false;
    };
  }, []);

  return (
    <>
      <h1>Apoco</h1>
      <p className="muted">A tutor that asks until you work it out.</p>
      {state.kind === 'loading' && <p className="muted">Checking…</p>}
      {state.kind === 'ready' && (
        <p className="status" data-testid="health">
          Database {state.report.db} · schema v{state.report.schemaVersion}
        </p>
      )}
      {state.kind === 'error' && <p role="alert">{state.message}</p>}
    </>
  );
}
