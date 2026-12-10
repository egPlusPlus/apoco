import { describe, expect, it } from 'vitest';
import {
  MAX_HEADING_CHARS,
  MAX_PASSAGE_CHARS,
  splitNote,
  type NotePassage,
} from '../../src/main/notes/passageSplit.js';

const view = (ps: readonly NotePassage[]) => ps.map((p) => [p.heading, p.text]);

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** What every split must hold, whatever the note. */
function expectInvariants(source: string, ps: readonly NotePassage[], max: number): void {
  let previousEnd = 0;
  ps.forEach((p, i) => {
    expect(p.ord).toBe(i);
    expect(p.start).toBeGreaterThanOrEqual(previousEnd);
    expect(p.end).toBeGreaterThan(p.start);
    expect(p.text).toBe(source.slice(p.start, p.end));
    expect(p.text.length).toBeLessThanOrEqual(max);
    expect(p.text.trim()).toBe(p.text);
    // Never between the two halves of a surrogate pair (a lone surrogate may still be text).
    const splitsPair = (at: number) =>
      isHigh(source.charCodeAt(at - 1)) && isLow(source.charCodeAt(at));
    expect(splitsPair(p.start)).toBe(false);
    expect(splitsPair(p.end)).toBe(false);
    expect(p.heading).not.toMatch(/[\r\n]/);
    previousEnd = p.end;
  });
}

/** Deterministic pseudo-random numbers (mulberry32), so a failing case can be replayed. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('splitNote', () => {
  it('gives each section a passage under its heading path, at every heading level', () => {
    const note = [
      '# A',
      'a text',
      '## B',
      'b text',
      '### C',
      'c text',
      '## D',
      'd text',
      '###### F',
      'f text',
      '#### G',
      'g text',
    ].join('\n');
    expect(view(splitNote(note))).toEqual([
      ['A', 'a text'],
      ['A › B', 'b text'],
      ['A › B › C', 'c text'],
      ['A › D', 'd text'],
      ['A › D › F', 'f text'],
      ['A › D › G', 'g text'],
    ]);
  });

  it('pops deeper headings when a shallower one follows a skipped level', () => {
    expect(view(splitNote('# A\n### C\nc\n## B\nb\n# Z\nz'))).toEqual([
      ['A › C', 'c'],
      ['A › B', 'b'],
      ['Z', 'z'],
    ]);
  });

  it('puts text before the first heading under an empty heading', () => {
    expect(view(splitNote('intro line\n\n# A\na'))).toEqual([
      ['', 'intro line'],
      ['A', 'a'],
    ]);
  });

  it('reads ATX headings only: closing hashes stripped, #tags and indented code are text', () => {
    const note = '## Title ##\nt\n#hashtag\n    # indented\n####### seven\n# C#\nc';
    expect(view(splitNote(note))).toEqual([
      ['Title', 't\n#hashtag\n    # indented\n####### seven'],
      ['C#', 'c'],
    ]);
  });

  it('reads a heading line full of spaces in linear time', () => {
    const spaces = ' \t'.repeat(200_000);
    const note = `# a${spaces}b${spaces}#x${spaces}\ntext`;
    const started = performance.now();
    const [p] = splitNote(note);
    expect(performance.now() - started).toBeLessThan(1_000);
    // Compared as a boolean: a failing diff of 800K characters would hang the reporter.
    expect(p?.heading === `a${spaces}`.slice(0, MAX_HEADING_CHARS)).toBe(true);
  });

  it('does not read a heading inside a fenced code block', () => {
    const note = '# A\n```sh\n# not a heading\n```\nafter\n~~~~\n## nor this\n~~~~\n## B\nb';
    expect(view(splitNote(note))).toEqual([
      ['A', '```sh\n# not a heading\n```\nafter\n~~~~\n## nor this\n~~~~'],
      ['A › B', 'b'],
    ]);
  });

  it('closes a fence only with a bare run of the same character, at least as long', () => {
    // Shorter closer, other character, closer with an info string: none of them close.
    for (const inner of ['```', '~~~~', '````js']) {
      const note = `# A\n\`\`\`\`\n${inner}\n# no\n\`\`\`\`\n## B\nb`;
      expect(view(splitNote(note)), inner).toEqual([
        ['A', `\`\`\`\`\n${inner}\n# no\n\`\`\`\``],
        ['A › B', 'b'],
      ]);
    }
    expect(view(splitNote('# A\n~~~\n# no\n~~~~~\n## B\nb'))).toEqual([
      ['A', '~~~\n# no\n~~~~~'],
      ['A › B', 'b'],
    ]);
  });

  it('opens a fence with up to 3 spaces of indent, not 4', () => {
    expect(view(splitNote('# A\n   ```\n# no\n```\n## B\nb'))).toEqual([
      ['A', '```\n# no\n```'],
      ['A › B', 'b'],
    ]);
    expect(view(splitNote('# A\n    ```\n## B\nb'))).toEqual([
      ['A', '```'],
      ['A › B', 'b'],
    ]);
  });

  it('does not open a fence on inline code: a backtick fence’s info string has no backtick', () => {
    expect(view(splitNote('# A\n```inline``` code\n## B\nb\n~~~ a`b\n# no\n~~~\n## C\nc'))).toEqual(
      [
        ['A', '```inline``` code'],
        ['A › B', 'b\n~~~ a`b\n# no\n~~~'],
        ['A › C', 'c'],
      ],
    );
  });

  it('reads the first heading after a byte order mark, with offsets into the original', () => {
    const note = '﻿# Title\nbody\n## Sub\nx';
    const ps = splitNote(note);
    expect(view(ps)).toEqual([
      ['Title', 'body'],
      ['Title › Sub', 'x'],
    ]);
    expect(ps[0]?.start).toBe(9);
    expectInvariants(note, ps, MAX_PASSAGE_CHARS);
    const [intro] = splitNote('﻿intro');
    expect(intro).toMatchObject({ heading: '', start: 1, end: 6, text: 'intro' });
  });

  it('keeps YAML front matter whole, as the start of the first passage', () => {
    const note = '---\ntitle: x\n# not a heading\n---\n# A\na';
    expect(view(splitNote(note))).toEqual([
      ['', '---\ntitle: x\n# not a heading\n---'],
      ['A', 'a'],
    ]);
    expect(view(splitNote('﻿---\r\n# no\r\n...\r\n# A\r\na'))).toEqual([
      ['', '---\r\n# no\r\n...'],
      ['A', 'a'],
    ]);
    // Trailing spaces after the opener or closer still count.
    expect(view(splitNote('---  \n# no\n---\t\n# A\na'))).toEqual([
      ['', '---  \n# no\n---'],
      ['A', 'a'],
    ]);
    expect(view(splitNote('--- \n# no\n... \n# A\na'))).toEqual([
      ['', '--- \n# no\n...'],
      ['A', 'a'],
    ]);
    // Never closed, or not at the very start: not front matter.
    expect(view(splitNote('---\n# A\na'))).toEqual([
      ['', '---'],
      ['A', 'a'],
    ]);
    expect(view(splitNote('x\n---\n# A\n---'))).toEqual([
      ['', 'x\n---'],
      ['A', '---'],
    ]);
  });

  it('leaves out empty headings from the path', () => {
    expect(view(splitNote('# A\n##\n### C\nc\n## ##\nd'))).toEqual([
      ['A › C', 'c'],
      ['A', 'd'],
    ]);
  });

  it('caps the stored heading at 500 code units without splitting a surrogate pair', () => {
    for (const title of ['😀'.repeat(400), `x${'😀'.repeat(400)}`, 'h'.repeat(10_000)]) {
      const heading = splitNote(`# ${title}\n## sub\nbody`)[0]?.heading ?? '';
      expect(heading.length).toBeLessThanOrEqual(MAX_HEADING_CHARS);
      expect(heading.length).toBeGreaterThanOrEqual(MAX_HEADING_CHARS - 1);
      expect(title.startsWith(heading)).toBe(true);
      expect(isHigh(heading.charCodeAt(heading.length - 1))).toBe(false);
    }
    expect(MAX_HEADING_CHARS).toBe(500);
  });

  it('lets a cut fall exactly at the cap', () => {
    // The space after "bb" is the cap's 6th unit: the piece "aa bb" is exactly 5.
    expect(view(splitNote('aa bb cc', { maxChars: 5 }))).toEqual([
      ['', 'aa bb'],
      ['', 'cc'],
    ]);
    expect(view(splitNote('aa\nbb\ncc', { maxChars: 5 }))).toEqual([
      ['', 'aa\nbb'],
      ['', 'cc'],
    ]);
  });

  it('gives nothing for an empty, blank or headings-only note', () => {
    expect(splitNote('')).toEqual([]);
    expect(splitNote(' \n\t\r\n﻿')).toEqual([]);
    expect(splitNote('# A\n## B\n\n### C\n')).toEqual([]);
  });

  it('handles CRLF and lone CR line ends, with offsets into the original text', () => {
    const lf = '# A\nline one\nline two\n## B\nb\n';
    const crlf = lf.replaceAll('\n', '\r\n');
    const cr = lf.replaceAll('\n', '\r');
    for (const note of [crlf, cr]) {
      const ps = splitNote(note);
      expect(ps.map((p) => p.heading)).toEqual(['A', 'A › B']);
      expect(ps.map((p) => p.text.replace(/\r\n?/g, '\n'))).toEqual(['line one\nline two', 'b']);
      expectInvariants(note, ps, MAX_PASSAGE_CHARS);
    }
    const [first] = splitNote(crlf);
    expect(first).toEqual({
      heading: 'A',
      ord: 0,
      start: 5,
      end: 23,
      text: 'line one\r\nline two',
    });
  });

  it('counts offsets in UTF-16 code units of the original text, past emoji and accents', () => {
    const note = '# Café 😀\n\n  naïve 😀 text  \n';
    const [p] = splitNote(note);
    expect(p).toEqual({
      heading: 'Café 😀',
      ord: 0,
      start: note.indexOf('naïve'),
      end: note.indexOf('text') + 4,
      text: 'naïve 😀 text',
    });
  });

  it('caps a long section at paragraph boundaries first', () => {
    const paras = Array.from(
      { length: 12 },
      // A line break inside each paragraph: the cut must still prefer the blank line.
      (_, i) => `paragraph ${String(i).padStart(2, '0')}\n${'x'.repeat(20)}`,
    );
    const note = `# Long\n${paras.join('\n\n')}`;
    const ps = splitNote(note, { maxChars: 100 });
    expectInvariants(note, ps, 100);
    expect(ps.length).toBeGreaterThan(1);
    expect(new Set(ps.map((p) => p.heading))).toEqual(new Set(['Long']));
    // Every paragraph sits whole in exactly one passage, in order.
    expect(ps.flatMap((p) => p.text.split('\n\n'))).toEqual(paras);
  });

  it('falls back to line breaks, then spaces, when a section has no blank lines', () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${String(i)} ${'y'.repeat(15)}`);
    const byLine = splitNote(lines.join('\r\n'), { maxChars: 60 });
    expectInvariants(lines.join('\r\n'), byLine, 60);
    expect(byLine.flatMap((p) => p.text.split('\r\n'))).toEqual(lines);

    const words = Array.from({ length: 40 }, (_, i) => `w${String(i)}`).join(' ');
    const byWord = splitNote(words, { maxChars: 25 });
    expectInvariants(words, byWord, 25);
    expect(byWord.map((p) => p.text).join(' ')).toBe(words);
  });

  it('cuts a run with no whitespace at the cap without splitting a surrogate pair', () => {
    const note = '😀'.repeat(100);
    for (const max of [2, 3, 51, 64]) {
      const ps = splitNote(note, { maxChars: max });
      expectInvariants(note, ps, max);
      expect(ps.map((p) => p.text).join('')).toBe(note);
    }
  });

  it('refuses a cap that could not hold one surrogate pair', () => {
    expect(() => splitNote('a', { maxChars: 1 })).toThrow(RangeError);
    expect(() => splitNote('a', { maxChars: 2.5 })).toThrow(RangeError);
  });

  it('splits a huge note quickly, under the default cap, the same way every time', () => {
    const section = (i: number) =>
      `## Part ${String(i)}\n${'Lorem ipsum dolor sit amet. '.repeat(40)}\n\n${'z'.repeat(9_000)}\n`;
    const note = `# Huge\n${Array.from({ length: 400 }, (_, i) => section(i)).join('')}`;
    expect(note.length).toBeGreaterThan(4_000_000);
    const started = performance.now();
    const ps = splitNote(note);
    expect(performance.now() - started).toBeLessThan(5_000);
    expectInvariants(note, ps, MAX_PASSAGE_CHARS);
    expect(splitNote(note)).toEqual(ps);
  });

  it('holds its invariants on random notes', () => {
    const pieces = [
      '# ',
      '## ',
      '#',
      '\n',
      '\r\n',
      '\r',
      ' ',
      '\t',
      'a',
      'é',
      '😀',
      '```',
      '\n\n',
      'word',
      '﻿',
      '\uD83D',
    ];
    for (let seed = 1; seed <= 300; seed++) {
      const next = rng(seed);
      const note = Array.from(
        { length: Math.floor(next() * 200) },
        () => pieces[Math.floor(next() * pieces.length)],
      ).join('');
      const max = 2 + Math.floor(next() * 40);
      const ps = splitNote(note, { maxChars: max });
      expectInvariants(note, ps, max);
      expect(splitNote(note, { maxChars: max })).toEqual(ps);
    }
  });
});
