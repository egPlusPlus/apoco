import { useEffect, useState } from 'react';
import {
  VoicePickResultSchema,
  VoiceStatusSchema,
  voiceReady,
  type VoiceKind,
  type VoiceModel,
  type VoiceModelError,
  type VoiceStatus,
} from '../../src/shared/ipc';

interface Row {
  readonly kind: VoiceKind;
  readonly title: string;
  readonly desc: string;
  readonly choose: string;
}

const ROWS: readonly Row[] = [
  {
    kind: 'whisper',
    title: 'Speech to text · Whisper',
    desc: 'Turns what you say into text. Pick a ggml-*.bin model file.',
    choose: 'Choose Whisper model…',
  },
  {
    kind: 'piper',
    title: 'Text to speech · Piper',
    desc: 'Reads the tutor’s replies aloud. Pick a .onnx voice; its .onnx.json must sit beside it.',
    choose: 'Choose Piper voice…',
  },
];

/** What a refusal says. 'canceled' says nothing: closing the dialog is not an error. */
function errorText(kind: VoiceKind, error: Exclude<VoiceModelError, 'canceled'>): string {
  switch (error) {
    case 'missing':
      return 'That file isn’t there anymore. Nothing was changed.';
    case 'not-a-file':
      return 'That isn’t a model file. Pick the file itself, not a folder.';
    case 'truncated':
      return 'That file is cut short. Download the model again. Nothing was changed.';
    case 'wrong-format':
      return kind === 'whisper'
        ? 'That isn’t a Whisper ggml model (it doesn’t start with the GGML bytes). Nothing was changed.'
        : 'That isn’t an ONNX voice. Pick a Piper .onnx file. Nothing was changed.';
    case 'config-missing':
      return 'Piper needs the voice’s .onnx.json beside it, with the same name. Nothing was changed.';
    case 'config-invalid':
      return 'The .onnx.json beside that voice isn’t a usable Piper config: it must be a regular file under 1 MB with a sample rate and phoneme map. Nothing was changed.';
    case 'read-failed':
      return 'Couldn’t read that file. Check its permissions and try again.';
    case 'storage-failed':
      return 'Couldn’t save your choice. Nothing was changed.';
    case 'malformed':
      return 'Something went wrong. Nothing was changed.';
  }
}

const STATE_NOTE: Record<Exclude<VoiceModel['state'], 'ok'>, string> = {
  checking: 'checking the file…',
  missing: 'file missing, so voice is off. Choose it again.',
  changed: 'this file changed since you added it, so voice is off. Choose it again.',
};
/** How often Settings asks again while a stored model is still being checked. */
const CHECKING_POLL_MS = 500;

const NO_BRIDGE = 'Open Apoco from the Mac app, not a browser.';
const BROKE = 'Something went wrong. Nothing was changed.';
const EMPTY: VoiceStatus = { whisper: null, piper: null };

export function VoiceSection() {
  const [status, setStatus] = useState<VoiceStatus>(EMPTY);
  const [busy, setBusy] = useState<VoiceKind | undefined>();
  const [errors, setErrors] = useState<Partial<Record<VoiceKind, string>>>({});

  const checking = status.whisper?.state === 'checking' || status.piper?.state === 'checking';

  // Loads the status, and asks again while main is still checking a stored model.
  useEffect(() => {
    let live = true;
    const bridge = window.apoco;
    if (bridge === undefined) return;
    const load = () => {
      bridge
        .voiceStatus()
        .then((s) => {
          if (live) setStatus(VoiceStatusSchema.parse(s));
        })
        .catch(() => undefined);
    };
    const timer = checking ? window.setInterval(load, CHECKING_POLL_MS) : undefined;
    if (!checking) load();
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [checking]);

  async function choose(kind: VoiceKind) {
    const bridge = window.apoco;
    if (bridge === undefined) {
      setErrors((e) => ({ ...e, [kind]: NO_BRIDGE }));
      return;
    }
    setBusy(kind);
    setErrors((e) => ({ ...e, [kind]: undefined }));
    try {
      const result = VoicePickResultSchema.parse(await bridge.pickVoiceModel(kind));
      if (result.ok) setStatus(result.status);
      else if (result.error !== 'canceled') {
        const text = errorText(kind, result.error);
        setErrors((e) => ({ ...e, [kind]: text }));
      }
    } catch {
      setErrors((e) => ({ ...e, [kind]: BROKE }));
    } finally {
      setBusy(undefined);
    }
  }

  const ready = voiceReady(status);

  return (
    <section className="card" aria-labelledby="voice-h">
      <div>
        <h2 id="voice-h">Voice</h2>
        <p className="muted small">
          Talk to the tutor instead of typing. Both models run on your Mac, so your voice never
          leaves it.
        </p>
      </div>
      {ROWS.map((row) => {
        const model = status[row.kind];
        const error = errors[row.kind];
        return (
          <div
            key={row.kind}
            className="voice-row"
            role="group"
            aria-labelledby={`voice-${row.kind}-h`}
          >
            <div>
              <p className="voice-title" id={`voice-${row.kind}-h`}>
                {row.title}
              </p>
              <p className="muted small">{row.desc}</p>
            </div>
            {model !== null && (
              <p className="key-saved" data-testid={`voice-${row.kind}-model`}>
                <span className={model.state === 'ok' ? 'dot' : 'dot off'} aria-hidden="true" />
                <span className="mono">{model.name}</span>
                {model.state !== 'ok' && (
                  <span className="muted small" data-testid={`voice-${row.kind}-note`}>
                    {' · '}
                    {STATE_NOTE[model.state]}
                  </span>
                )}
              </p>
            )}
            <div>
              <button
                type="button"
                className="secondary"
                disabled={busy !== undefined}
                onClick={() => void choose(row.kind)}
              >
                {busy === row.kind ? 'Checking…' : row.choose}
              </button>
            </div>
            <p
              className={error === undefined ? 'key-msg' : 'key-msg error'}
              role={error === undefined ? 'status' : 'alert'}
              data-testid={`voice-${row.kind}-message`}
            >
              {error ?? ''}
            </p>
          </div>
        );
      })}
      <p className="key-saved" data-testid="voice-status">
        <span className={ready ? 'dot' : 'dot off'} aria-hidden="true" />
        {ready
          ? 'Voice mode is ready.'
          : 'Voice mode turns on once both models are added and pass their checks.'}
      </p>
    </section>
  );
}
