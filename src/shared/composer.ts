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

/** Where the composer should sit and where it is, in window pixels, and the page's scroll. */
export interface ComposerPlace {
  /** Where it should stay on screen: its top when last placed, kept unrounded. */
  readonly target: number;
  /** Its top now. */
  readonly top: number;
  readonly height: number;
  readonly scrollY: number;
  readonly viewportHeight: number;
}

/**
 * The page scroll that puts the composer back where it was on screen after the thread above it
 * changed (bug-027), or null to leave the page alone: it is already there, or it was not in view.
 * Absolute, from the unrounded target, so the page's whole-pixel snapping never adds up.
 */
export function composerScrollTo({
  target,
  top,
  height,
  scrollY,
  viewportHeight,
}: ComposerPlace): number | null {
  const wasInView = target < viewportHeight && target + height > 0;
  if (!wasInView || top === target) return null;
  return scrollY + top - target;
}
