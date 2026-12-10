/**
 * Splits a note's text into passages: the sections under its Markdown headings, each cut to at
 * most maxChars. Pure and deterministic, so the same text always gives the same passages, and
 * every passage records where it sits: text === note.slice(start, end), offsets in UTF-16 code
 * units of the text as given (CRLF and lone CR kept as they are).
 */

export interface NotePassage {
  /** The heading path, outermost first: "07 Caching › Eviction". '' before the first heading. */
  readonly heading: string;
  /** 0, 1, 2… in the order the passages appear. */
  readonly ord: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** About a thousand tokens: small enough to cite precisely, big enough to hold an idea. */
export const MAX_PASSAGE_CHARS = 4_000;

export const HEADING_SEPARATOR = ' › ';

/** The most of a heading path a passage stores; a longer one is cut (never mid-pair). */
export const MAX_HEADING_CHARS = 500;

const BOM = '\uFEFF';

const LINE_END = /\r\n|\r|\n/g;
/** An ATX heading's opening: up to 3 spaces, 1–6 #, then a space or the end of the line. */
const ATX_OPEN = /^ {0,3}(#{1,6})(?:[ \t]|$)/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** For finding cut points; kept apart from LINE_END, whose lastIndex the line loop owns. */
const LINE_BREAK = /\r\n|\r|\n/g;
const PARAGRAPH_BREAK = /(?:\r\n|\r|\n)[ \t]*(?:\r\n|\r|\n)/g;
const WHITESPACE = /\s/;

export function splitNote(
  note: string,
  options: { readonly maxChars?: number } = {},
): NotePassage[] {
  const max = options.maxChars ?? MAX_PASSAGE_CHARS;
  // Two code units, so a hard cut can always step back over half a surrogate pair.
  if (!Number.isInteger(max) || max < 2) throw new RangeError('maxChars must be an integer ≥ 2');

  const passages: NotePassage[] = [];
  const path: { level: number; title: string }[] = [];
  let heading = '';
  let bodyStart = 0;
  let fence: { char: string; length: number } | undefined;

  const emit = (from: number, to: number) => {
    for (const [start, end] of chunks(note, from, to, max)) {
      passages.push({ heading, ord: passages.length, start, end, text: note.slice(start, end) });
    }
  };

  // Front matter is text of the first passage; no line in it is a heading or a fence.
  let lineStart = frontMatterEnd(note);
  for (;;) {
    const { line, next, last } = lineAt(note, lineStart);
    const opener = fenceOpener(line);
    if (fence !== undefined) {
      if (
        opener?.startsWith(fence.char) === true &&
        opener.length >= fence.length &&
        line.trim() === opener
      )
        fence = undefined;
    } else if (opener !== undefined) {
      fence = { char: opener.charAt(0), length: opener.length };
    } else {
      const atx = ATX_OPEN.exec(line);
      if (atx !== null) {
        emit(bodyStart, lineStart);
        const level = atx[1]?.length ?? 1;
        while ((path.at(-1)?.level ?? 0) >= level) path.pop();
        path.push({ level, title: headingTitle(line.slice(atx[0].length)) });
        heading = cap(
          path
            .map((h) => h.title)
            .filter((t) => t !== '')
            .join(HEADING_SEPARATOR),
          MAX_HEADING_CHARS,
        );
        bodyStart = next;
      }
    }
    if (last) break;
    lineStart = next;
  }
  emit(bodyStart, note.length);
  return passages;
}

/**
 * The line starting at `start`, without its line end (or, for the first line, a byte order
 * mark); `next` is where the following line starts, and `last` says there is none.
 */
function lineAt(note: string, start: number): { line: string; next: number; last: boolean } {
  LINE_END.lastIndex = start;
  const end = LINE_END.exec(note);
  const from = start === 0 && note.startsWith(BOM) ? 1 : start;
  if (end === null) return { line: note.slice(from), next: note.length, last: true };
  return { line: note.slice(from, end.index), next: end.index + end[0].length, last: false };
}

/**
 * Where the text after YAML front matter starts: a first line of `---`, up to a line of `---`
 * or `...`. 0 when the note doesn't open with closed front matter.
 */
function frontMatterEnd(note: string): number {
  let { line, next, last } = lineAt(note, 0);
  if (line.trimEnd() !== '---') return 0;
  while (!last) {
    ({ line, next, last } = lineAt(note, next));
    const trimmed = line.trimEnd();
    if (trimmed === '---' || trimmed === '...') return next;
  }
  return 0;
}

/**
 * The run of backticks or tildes opening a fence on this line, or undefined. A backtick
 * fence's info string can't hold a backtick (CommonMark), so ```inline``` is not a fence.
 */
function fenceOpener(line: string): string | undefined {
  const match = FENCE.exec(line);
  const run = match?.[1];
  if (match === null || run === undefined) return undefined;
  if (run.startsWith('`') && line.slice(match[0].length).includes('`')) return undefined;
  return run;
}

/** text cut to at most max code units, stepping back rather than splitting a surrogate pair. */
function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  if (isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))) end -= 1;
  return text.slice(0, end);
}

/**
 * A heading's text without its optional closing run of #s (which must follow a space).
 * A loop, not a regex, so a long line of spaces can't make it backtrack.
 */
function headingTitle(rest: string): string {
  const text = rest.trim();
  let i = text.length;
  while (i > 0 && text.charAt(i - 1) === '#') i--;
  if (i === text.length) return text;
  if (i === 0) return '';
  const before = text.charAt(i - 1);
  return before === ' ' || before === '\t' ? text.slice(0, i).trimEnd() : text;
}

/** [from, to) without its leading and trailing whitespace, cut into pieces of at most max. */
function chunks(note: string, from: number, to: number, max: number): [number, number][] {
  const out: [number, number][] = [];
  let start = skipSpace(note, from, to);
  const end = trimEnd(note, start, to);
  while (start < end) {
    if (end - start <= max) {
      out.push([start, end]);
      break;
    }
    const cut = cutPoint(note, start, max);
    out.push([start, trimEnd(note, start, cut)]);
    start = skipSpace(note, cut, end);
  }
  return out;
}

/**
 * Where to end a piece that starts at `start` (a non-space) and must stay within max: the last
 * blank line, else the last line end, else the last space, else max itself, stepped back if it
 * would fall inside a surrogate pair. Always > start, so the split moves on.
 */
function cutPoint(note: string, start: number, max: number): number {
  // One past max: a break right at the limit still leaves a piece of exactly max.
  const window = note.slice(start, start + max + 1);
  const found =
    lastMatch(window, PARAGRAPH_BREAK) ?? lastMatch(window, LINE_BREAK) ?? lastSpace(window);
  if (found !== undefined && found > 0) return start + found;
  let cut = start + max;
  if (isHigh(note.charCodeAt(cut - 1)) && isLow(note.charCodeAt(cut))) cut -= 1;
  return cut;
}

function lastMatch(text: string, pattern: RegExp): number | undefined {
  let last: number | undefined;
  pattern.lastIndex = 0;
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) last = m.index;
  return last;
}

function lastSpace(text: string): number | undefined {
  for (let i = text.length - 1; i > 0; i--) if (WHITESPACE.test(text.charAt(i))) return i;
  return undefined;
}

function skipSpace(note: string, from: number, to: number): number {
  let i = from;
  while (i < to && WHITESPACE.test(note.charAt(i))) i++;
  return i;
}

function trimEnd(note: string, from: number, to: number): number {
  let i = to;
  while (i > from && WHITESPACE.test(note.charAt(i - 1))) i--;
  return i;
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
