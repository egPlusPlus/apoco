import { useEffect, useState } from 'react';
import { VoicePrefsSchema } from '../../src/shared/listenIpc';

const NOT_SAVED = 'Couldn’t save that setting. Try again.';

/**
 * Settings › Voice: whether a spoken reply waits in the composer for you to send it, instead
 * of sending after the pause (architecture "Voice"). Kept in main's settings table.
 */
export function ReviewFirst() {
  const [on, setOn] = useState<boolean | undefined>(undefined);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    window.apoco
      ?.voicePrefs()
      .then((p) => {
        if (live) setOn(VoicePrefsSchema.parse(p).reviewFirst);
      })
      .catch(() => {
        if (live) setOn(false);
      });
    return () => {
      live = false;
    };
  }, []);

  async function change(reviewFirst: boolean) {
    const bridge = window.apoco;
    if (bridge === undefined) return;
    setOn(reviewFirst);
    try {
      setOn(VoicePrefsSchema.parse(await bridge.setVoicePrefs({ reviewFirst })).reviewFirst);
      setFailed(false);
    } catch {
      setOn(!reviewFirst);
      setFailed(true);
    }
  }

  return (
    <div className="voice-row">
      <label className="check">
        <input
          type="checkbox"
          checked={on === true}
          disabled={on === undefined}
          onChange={(e) => void change(e.target.checked)}
        />{' '}
        Review what I said before sending
      </label>
      <p className="muted small">
        Off: a spoken reply sends itself after you pause. On: it waits in the box for you to check
        and send.
      </p>
      {failed && <p role="alert">{NOT_SAVED}</p>}
    </div>
  );
}
