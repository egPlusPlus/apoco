import { z } from 'zod';
import { MAX_KEY_INPUT } from '../../shared/ipc.js';

const REDACTED = 'ApiKey([redacted])';

/** Trimmed, sk-ant- prefixed, no inner whitespace. Anthropic decides whether it works. */
const KeyText = z
  .string()
  .max(MAX_KEY_INPUT)
  .trim()
  .regex(/^sk-ant-\S+$/);

/**
 * A Claude API key in plaintext, held where nothing can print or serialize it by accident:
 * the text lives in a private field, so JSON, String(), util.inspect and structured clone
 * (IPC) all see nothing. reveal() is the one way out, and lint allows it only in src/main/key/.
 */
export class ApiKey {
  readonly #text: string;

  private constructor(text: string) {
    this.#text = text;
  }

  /** The key from pasted text, or undefined if it isn't shaped like a Claude key. */
  static parse(raw: unknown): ApiKey | undefined {
    const parsed = KeyText.safeParse(raw);
    return parsed.success ? new ApiKey(parsed.data) : undefined;
  }

  /** Not secret: the last four characters, which Settings shows. */
  get last4(): string {
    return this.#text.slice(-4);
  }

  reveal(): string {
    return this.#text;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return REDACTED;
  }
}
