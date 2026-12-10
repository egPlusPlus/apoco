/** Where the window is served from (main registers the app: scheme). */
export const APP_ORIGIN = 'app://apoco';

/**
 * Whether an IPC sender's frame URL is the app's own window. Parsed, not prefix-matched, so
 * app://apocox/ or app://apoco.evil/ don't pass. Node's URL gives non-special schemes an
 * origin of "null", so protocol and host are compared instead of origin.
 */
export function isAppSender(url: string | undefined): boolean {
  if (url === undefined || !URL.canParse(url)) return false;
  const u = new URL(url);
  return (
    u.protocol === 'app:' &&
    u.host === 'apoco' &&
    u.username === '' &&
    u.password === '' &&
    u.port === ''
  );
}
