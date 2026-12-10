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
