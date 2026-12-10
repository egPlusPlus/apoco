/**
 * The one redactor for text that leaves the process (logs, spans). A Claude API key must never
 * reach disk in plaintext: anything shaped like a key, a Bearer token or an x-api-key value is
 * replaced, whatever surrounds it.
 */
export const REDACTED = '[redacted]';

const KEY = /sk-ant-[\w-]+/g;
const BEARER = /\b(bearer\s+)[\w.~+/=-]+/gi;
const X_API_KEY = /(x-api-key["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi;

/** Field names whose whole value is a credential, whatever it looks like. */
const CREDENTIAL_NAME = /^(?:authorization|proxy-authorization|x-api-key|api[-_]?key)$/i;

export function redactText(text: string): string {
  return text
    .replace(KEY, REDACTED)
    .replace(BEARER, `$1${REDACTED}`)
    .replace(X_API_KEY, `$1${REDACTED}`);
}

export function isCredentialName(name: string): boolean {
  return CREDENTIAL_NAME.test(name);
}
