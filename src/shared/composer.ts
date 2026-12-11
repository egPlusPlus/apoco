/** The parts of a keydown the composer looks at. A React or DOM KeyboardEvent fits. */
export interface ComposerKey {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
}

/**
 * What a keydown in a composer should do (architecture "The composer"):
 * - send: Enter with text. The caller prevents the newline and sends.
 * - swallow: Enter with blank text. The caller prevents the newline and sends nothing.
 * - type: anything else, including Shift+Enter (adds a line) and Enter while an input
 *   method is composing (it confirms the candidate). The caller leaves the key alone.
 */
export type ComposerAction = 'send' | 'swallow' | 'type';

export function composerKeyAction(event: ComposerKey, text: string): ComposerAction {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return 'type';
  return text.trim() === '' ? 'swallow' : 'send';
}

/** Where the composer's box was and is, in window pixels, and how tall the window is. */
export interface ComposerMove {
  /** The box's top before the thread above it changed. */
  readonly before: number;
  /** The box's top now. */
  readonly after: number;
  readonly height: number;
  readonly viewportHeight: number;
}

/**
 * How far to scroll so the composer stays where it was on screen after the thread above it grew
 * (bug-027): a press aimed at Hold to talk while a reply streams must land on it. Only while the
 * composer was in view; one off screen is left where the page puts it.
 */
export function keepComposerStillBy({
  before,
  after,
  height,
  viewportHeight,
}: ComposerMove): number {
  const wasInView = before < viewportHeight && before + height > 0;
  return wasInView ? after - before : 0;
}
