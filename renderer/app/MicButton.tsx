import { useState } from 'react';
import {
  MIC_OFF,
  micAvailability,
  settleMic,
  tapMic,
  type MicAvailability,
  type MicState,
} from '../../src/shared/voiceMic';
import { HoldToTalk } from './HoldToTalk';
import { useVoiceStatus } from './voiceStatusStore';
import './MicButton.css';

function noticeText(notice: Exclude<MicAvailability, 'ready'>): string {
  return notice === 'checking'
    ? 'Still checking your voice models. Try again in a moment.'
    : 'Voice mode isn’t set up yet. Add a Whisper model and a Piper voice in Settings.';
}

/**
 * The composer's mic. It turns voice mode on only when both models are added and passed this
 * run's check; otherwise a tap says why, with a link to Settings. While voice mode is on, Hold
 * to talk records, and each transcript goes to onTranscript.
 */
export function MicButton({
  onOpenSettings,
  onTranscript,
  listening = true,
}: {
  onOpenSettings: () => void;
  onTranscript: (text: string, send: boolean) => void;
  /** false takes Hold to talk away (and so stops any hold), e.g. while a question goes out. */
  listening?: boolean;
}) {
  const availability = micAvailability(useVoiceStatus());
  const [mic, setMic] = useState<MicState>(MIC_OFF);
  const [seen, setSeen] = useState<MicAvailability>(availability);
  // Follow status changes (a check finishing, a model added) during render, not in an effect.
  if (seen !== availability) {
    setSeen(availability);
    setMic(settleMic(mic, availability));
  }

  return (
    <div className="mic">
      {mic.notice !== null && (
        <div className="mic-notice" role="status" data-testid="mic-notice">
          <span>{noticeText(mic.notice)}</span>
          <button type="button" className="link" onClick={onOpenSettings}>
            Open settings
          </button>
          <button
            type="button"
            className="link"
            aria-label="Dismiss"
            onClick={() => {
              setMic(MIC_OFF);
            }}
          >
            ×
          </button>
        </div>
      )}
      {mic.on && listening && (
        <HoldToTalk
          onTranscript={onTranscript}
          onUnavailable={() => {
            setMic({ on: false, notice: 'not-set-up' });
          }}
        />
      )}
      <button
        type="button"
        className={mic.on ? 'mic-button on' : 'mic-button'}
        aria-label="Voice mode"
        aria-pressed={mic.on}
        // Not aria-disabled: a tap while unavailable must still work, to say why.
        data-voice={availability}
        onClick={() => {
          setMic(tapMic(mic, availability));
        }}
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
        </svg>
      </button>
    </div>
  );
}
