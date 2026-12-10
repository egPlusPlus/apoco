/** The only schemes a link in a tutor reply may use; they open in the default browser. */
const WEB_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:']);

/**
 * The normalized address of a web link the app may hand to the default browser, or undefined.
 * Parsed, not prefix-matched: relative addresses, every other scheme (javascript:, data:, file:,
 * app:, mailto:) and addresses with a user name or password (which can disguise the real host)
 * are refused. The renderer only makes links of these; main only opens these.
 */
export function externalHref(raw: string): string | undefined {
  if (!URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  if (!WEB_SCHEMES.has(url.protocol)) return undefined;
  if (url.username !== '' || url.password !== '') return undefined;
  return url.href;
}
