import { useEffect, useRef, useState, type RefObject } from 'react';
import {
  ListenResultSchema,
  ListenStartResultSchema,
  VoicePrefsSchema,
} from '../../src/shared/listenIpc';
import { heardAction } from '../../src/shared/voiceMic';
import { openMic, type MicCapture } from './micCapture';
import './HoldToTalk.css';

const COULDNT_HEAR = 'Couldn’t hear that. Hold to talk and try again.';

export interface HoldToTalkProps {
  /** A transcript for the composer; send: it goes now, not after review. */
  onTranscript: (text: string, send: boolean) => void;
  /** main can't listen (no whisper-cli or no checked model): show the not-set-up notice. */
  onUnavailable: () => void;
}

interface Ui {
  setHolding(on: boolean): void;
  setProblem(on: boolean): void;
  readonly props: RefObject<HoldToTalkProps>;
}

/** One press of the control, from start to release. */
interface Hold {
  released: boolean;
  reviewFirst: boolean;
  listenId?: string;
  capture?: MicCapture;
}

/**
 * The press-to-release cycle, outside React: start a listen, open the mic, send each chunk
 * without waiting on the one before, hand transcripts over, and stop everything on release.
 */
class Talker {
  private live: Hold | undefined;

  constructor(private readonly ui: Ui) {}

  async press(): Promise<void> {
    const bridge = window.apoco;
    if (this.live !== undefined || bridge === undefined) return;
    const hold: Hold = { released: false, reviewFirst: false };
    this.live = hold;
    this.ui.setHolding(true);
    this.ui.setProblem(false);
    try {
      const [prefs, start] = await Promise.all([bridge.voicePrefs(), bridge.startListening()]);
      hold.reviewFirst = VoicePrefsSchema.parse(prefs).reviewFirst;
      const started = ListenStartResultSchema.parse(start);
      if (!started.ok) {
        this.release(hold);
        this.ui.props.current.onUnavailable();
        return;
      }
      const { listenId } = started;
      hold.listenId = listenId;
      if (over(hold)) {
        void bridge.stopListening(listenId).catch(() => undefined);
        return;
      }
      hold.capture = await openMic((pcm) => {
        bridge.sendPcm({ listenId, pcm }).then(
          (r) => {
            this.answer(hold, r);
          },
          () => {
            this.ui.setProblem(true);
          },
        );
      });
      // Released while the mic was opening: close it now.
      if (over(hold)) hold.capture.stop();
    } catch {
      this.ui.setProblem(true);
      this.release(hold);
    }
  }

  release(hold: Hold | undefined = this.live): void {
    if (hold === undefined || hold.released) return;
    hold.released = true;
    if (this.live === hold) this.live = undefined;
    this.ui.setHolding(false);
    // The last partial chunk goes out first; IPC keeps order, so the stop comes after it.
    hold.capture?.stop();
    const bridge = window.apoco;
    if (hold.listenId !== undefined && bridge !== undefined)
      bridge.stopListening(hold.listenId).then(
        (r) => {
          this.answer(hold, r);
        },
        () => undefined,
      );
  }

  private answer(hold: Hold, raw: unknown): void {
    const parsed = ListenResultSchema.safeParse(raw);
    const action = parsed.success ? heardAction(parsed.data, hold.reviewFirst) : null;
    if (action === null || action.kind === 'problem') this.ui.setProblem(true);
    else if (action.kind === 'text') this.ui.props.current.onTranscript(action.text, action.send);
    else if (action.kind === 'stop') this.release(hold);
  }
}

/** Read through a call, so a check after an await isn't narrowed away. */
function over(hold: Hold): boolean {
  return hold.released;
}

const isTalkKey = (key: string) => key === ' ' || key === 'Enter';

/**
 * Hold to talk: while held (pointer, or Space/Enter), the mic streams 16 kHz chunks to main,
 * and each transcript main sends back goes to the composer. Releasing (anywhere), losing focus,
 * leaving the page or unmounting stops it: the mic's tracks stop and its audio closes.
 */
export function HoldToTalk(props: HoldToTalkProps) {
  const [holding, setHolding] = useState(false);
  const [problem, setProblem] = useState(false);
  const latest = useRef(props);
  useEffect(() => {
    latest.current = props;
  });
  const [talker] = useState(() => new Talker({ setHolding, setProblem, props: latest }));

  useEffect(() => {
    const stop = () => {
      talker.release();
    };
    // Letting go anywhere ends a hold: the layout can move the button from under the pointer
    // (a sent message lands above it), and capture alone can't be trusted to bring the up back.
    const ends = ['blur', 'pagehide', 'pointerup', 'pointercancel'] as const;
    for (const e of ends) window.addEventListener(e, stop);
    return () => {
      for (const e of ends) window.removeEventListener(e, stop);
      stop();
    };
  }, [talker]);

  const release = () => {
    talker.release();
  };
  return (
    <>
      <button
        type="button"
        className={holding ? 'hold-to-talk on' : 'hold-to-talk'}
        aria-pressed={holding}
        data-testid="hold-to-talk"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          void talker.press();
        }}
        onPointerUp={release}
        onPointerCancel={release}
        onKeyDown={(e) => {
          if (!isTalkKey(e.key)) return;
          e.preventDefault();
          if (!e.repeat) void talker.press();
        }}
        onKeyUp={(e) => {
          if (isTalkKey(e.key)) release();
        }}
        onBlur={release}
        onContextMenu={(e) => {
          e.preventDefault();
        }}
      >
        {holding ? 'Listening…' : 'Hold to talk'}
      </button>
      {problem && (
        <p role="alert" className="small" data-testid="voice-problem">
          {COULDNT_HEAR}
        </p>
      )}
    </>
  );
}
