import { describe, expect, it } from 'vitest';
import {
  ABSENT,
  ELEMENT_PRESENCE,
  PRESENT,
  VisualCaptureError,
  applyDelta,
  comparePixels,
  diffStyles,
  matchableSelector,
  splitSelectorList,
  styleDelta,
  unusedSelectors,
  type Pixels,
  type StyleTable,
} from '../visual/diff.js';

// Written from the css-01 entry and the doc comments in tests/visual/diff.ts: the visual check
// fails on any computed-style or pixel difference between origin/main and the current tree, and
// on any built selector that matches nothing in any captured state.

const MOMENT = 'home/light';

function table(props: string[], elements: Record<string, string[]>): StyleTable {
  return { props, elements };
}

describe('diffStyles', () => {
  const base = table(['color', 'display'], {
    'html>body:0': ['rgb(0, 0, 0)', 'block'],
    'html>body:0>div:0': ['rgb(1, 2, 3)', 'flex'],
  });

  it('finds nothing between identical tables', () => {
    expect(diffStyles({ moment: MOMENT, base, head: base })).toEqual([]);
  });

  it('reports exactly the one property of the one element that changed', () => {
    const head = table(['color', 'display'], {
      'html>body:0': ['rgb(0, 0, 0)', 'block'],
      'html>body:0>div:0': ['rgb(1, 2, 3)', 'grid'],
    });
    expect(diffStyles({ moment: MOMENT, base, head })).toEqual([
      {
        moment: MOMENT,
        element: 'html>body:0>div:0',
        property: 'display',
        base: 'flex',
        head: 'grid',
      },
    ]);
  });

  it('reports an element only in base as one presence difference', () => {
    const head = table(['color', 'display'], {
      'html>body:0': ['rgb(0, 0, 0)', 'block'],
    });
    expect(diffStyles({ moment: MOMENT, base, head })).toEqual([
      {
        moment: MOMENT,
        element: 'html>body:0>div:0',
        property: ELEMENT_PRESENCE,
        base: PRESENT,
        head: ABSENT,
      },
    ]);
  });

  it('reports an element only in head as one presence difference', () => {
    const head = table(['color', 'display'], {
      'html>body:0': ['rgb(0, 0, 0)', 'block'],
      'html>body:0>div:0': ['rgb(1, 2, 3)', 'flex'],
      'html>body:0>div:0::before': ['rgb(1, 2, 3)', 'inline'],
    });
    expect(diffStyles({ moment: MOMENT, base, head })).toEqual([
      {
        moment: MOMENT,
        element: 'html>body:0>div:0::before',
        property: ELEMENT_PRESENCE,
        base: ABSENT,
        head: PRESENT,
      },
    ]);
  });

  it('matches properties by name when the columns are in a different order', () => {
    const head = table(['display', 'color'], {
      'html>body:0': ['block', 'rgb(0, 0, 0)'],
      'html>body:0>div:0': ['flex', 'rgb(1, 2, 3)'],
    });
    expect(diffStyles({ moment: MOMENT, base, head })).toEqual([]);
  });

  it('still finds a changed value when the columns are in a different order', () => {
    const head = table(['display', 'color'], {
      'html>body:0': ['block', 'rgb(0, 0, 0)'],
      'html>body:0>div:0': ['flex', 'rgb(9, 9, 9)'],
    });
    expect(diffStyles({ moment: MOMENT, base, head })).toEqual([
      {
        moment: MOMENT,
        element: 'html>body:0>div:0',
        property: 'color',
        base: 'rgb(1, 2, 3)',
        head: 'rgb(9, 9, 9)',
      },
    ]);
  });

  it('shows a property only in head as absent on the base side, for every element', () => {
    const head = table(['color', 'display', 'opacity'], {
      'html>body:0': ['rgb(0, 0, 0)', 'block', '1'],
      'html>body:0>div:0': ['rgb(1, 2, 3)', 'flex', '0.5'],
    });
    expect(diffStyles({ moment: MOMENT, base, head })).toEqual([
      { moment: MOMENT, element: 'html>body:0', property: 'opacity', base: ABSENT, head: '1' },
      {
        moment: MOMENT,
        element: 'html>body:0>div:0',
        property: 'opacity',
        base: ABSENT,
        head: '0.5',
      },
    ]);
  });

  it('shows a property only in base as absent on the head side', () => {
    const head = table(['color'], {
      'html>body:0': ['rgb(0, 0, 0)'],
      'html>body:0>div:0': ['rgb(1, 2, 3)'],
    });
    expect(diffStyles({ moment: MOMENT, base, head })).toEqual([
      { moment: MOMENT, element: 'html>body:0', property: 'display', base: 'block', head: ABSENT },
      {
        moment: MOMENT,
        element: 'html>body:0>div:0',
        property: 'display',
        base: 'flex',
        head: ABSENT,
      },
    ]);
  });

  it('sorts by element, then by property', () => {
    const props = ['zoom', 'color', 'margin'];
    const before = table(props, {
      'n:c': ['1', 'red', '0px'],
      'n:a': ['1', 'red', '0px'],
      'n:b': ['1', 'red', '0px'],
    });
    const after = table(props, {
      'n:b': ['2', 'blue', '0px'],
      'n:c': ['1', 'red', '1px'],
      'n:a': ['2', 'red', '1px'],
    });
    const found = diffStyles({ moment: MOMENT, base: before, head: after });
    expect(found.map((d) => [d.element, d.property])).toEqual([
      ['n:a', 'margin'],
      ['n:a', 'zoom'],
      ['n:b', 'color'],
      ['n:b', 'zoom'],
      ['n:c', 'margin'],
    ]);
    expect(found.every((d) => d.moment === MOMENT)).toBe(true);
  });
});

describe('styleDelta and applyDelta', () => {
  const props = ['color', 'outline-style'];
  const state = table(props, {
    'html>body:0': ['black', 'none'],
    'html>body:0>button:0': ['black', 'none'],
    'html>body:0>button:1': ['black', 'none'],
  });
  const full = table(props, {
    'html>body:0': ['black', 'none'],
    'html>body:0>button:0': ['black', 'solid'],
    'html>body:0>button:1': ['black', 'none'],
    'html>body:0>div:0': ['gray', 'none'],
  });

  it('keeps only the elements that changed or are new', () => {
    const delta = styleDelta({ state, full });
    expect(delta.props).toEqual(props);
    expect(delta.elements).toEqual({
      'html>body:0>button:0': ['black', 'solid'],
      'html>body:0>div:0': ['gray', 'none'],
    });
  });

  it('is empty when nothing changed', () => {
    expect(styleDelta({ state, full: state }).elements).toEqual({});
  });

  it('round-trips: applying the delta to the state gives the full table back', () => {
    const rebuilt = applyDelta({ state, delta: styleDelta({ state, full }) });
    expect(rebuilt.props).toEqual(full.props);
    expect(rebuilt.elements).toEqual(full.elements);
  });

  it('lays the delta over the state, keeping the elements it does not mention', () => {
    const delta = table(props, { 'html>body:0>button:1': ['red', 'dotted'] });
    expect(applyDelta({ state, delta }).elements).toEqual({
      'html>body:0': ['black', 'none'],
      'html>body:0>button:0': ['black', 'none'],
      'html>body:0>button:1': ['red', 'dotted'],
    });
  });

  it('refuses tables whose props differ', () => {
    const other = table(['color'], { 'html>body:0': ['black'] });
    expect(() => styleDelta({ state, full: other })).toThrow(VisualCaptureError);
  });

  it('refuses tables whose props are in a different order', () => {
    const reordered = table(['outline-style', 'color'], {
      'html>body:0': ['none', 'black'],
    });
    expect(() => styleDelta({ state, full: reordered })).toThrow(VisualCaptureError);
  });
});

describe('splitSelectorList', () => {
  it('splits the example from the spec', () => {
    expect(splitSelectorList('a, :is(b, c), [x=","]')).toEqual(['a', ':is(b, c)', '[x=","]']);
  });

  it('leaves commas inside :not() alone', () => {
    expect(splitSelectorList('.x:not(a, b), .y')).toEqual(['.x:not(a, b)', '.y']);
  });

  it('leaves commas inside quoted attribute values alone', () => {
    expect(splitSelectorList(`[title='a, b'], [data-x="c,d"], e`)).toEqual([
      `[title='a, b']`,
      '[data-x="c,d"]',
      'e',
    ]);
  });

  it('leaves a bracket inside a quoted value alone', () => {
    expect(splitSelectorList(`[x="]"], y`)).toEqual([`[x="]"]`, 'y']);
  });

  it('trims whitespace around each selector', () => {
    expect(splitSelectorList('  a  ,\n  b > c\t,d  ')).toEqual(['a', 'b > c', 'd']);
  });

  it('returns a single selector as one item', () => {
    expect(splitSelectorList('.mic-button:not([data-voice="ready"])')).toEqual([
      '.mic-button:not([data-voice="ready"])',
    ]);
  });
});

describe('matchableSelector', () => {
  it.each([
    ['.a::before', '.a'],
    ['*::after', '*'],
    ['.a:before', '.a'],
    ['.a:after', '.a'],
    ['p:first-line', 'p'],
    ['p:first-letter', 'p'],
    ['::selection', '*'],
    ['a > ::before', 'a > *'],
    ['input::placeholder', 'input'],
    ['::-webkit-scrollbar', '*'],
    ['.a::part(x)', '.a'],
  ])('drops the pseudo-element from %j', (selector, matchable) => {
    expect(matchableSelector(selector)).toBe(matchable);
  });

  it.each([
    '.x:hover',
    '.x:focus-visible',
    'button:disabled',
    ".mic-button:not([data-voice='ready'])",
    'a > b',
  ])('keeps %j as it is', (selector) => {
    expect(matchableSelector(selector)).toBe(selector);
  });
});

describe('unusedSelectors', () => {
  it('lists the unmatched selectors in their order in all', () => {
    expect(
      unusedSelectors({ all: ['.z', '.a', '.m', '.b'], matched: new Set(['.a', '.b']) }),
    ).toEqual(['.z', '.m']);
  });

  it('reports a duplicated unmatched selector once', () => {
    expect(
      unusedSelectors({ all: ['.x', '.y', '.x', '.z', '.x'], matched: new Set(['.y']) }),
    ).toEqual(['.x', '.z']);
  });

  it('reports an unmatched selector with a pseudo-class', () => {
    expect(unusedSelectors({ all: ['.x:hover'], matched: new Set() })).toEqual(['.x:hover']);
  });

  it('is empty when every selector matched', () => {
    expect(unusedSelectors({ all: ['.a', '.b', '.a'], matched: new Set(['.a', '.b']) })).toEqual(
      [],
    );
  });
});

describe('comparePixels', () => {
  function pixels(width: number, height: number, fill = 200): Pixels {
    return { width, height, data: new Uint8Array(width * height * 4).fill(fill) };
  }

  function withChange(p: Pixels, x: number, y: number, channel: number, value: number): Pixels {
    const data = new Uint8Array(p.data);
    data[(y * p.width + x) * 4 + channel] = value;
    return { width: p.width, height: p.height, data };
  }

  it('finds identical screenshots the same', () => {
    expect(comparePixels({ base: pixels(4, 3), head: pixels(4, 3) })).toEqual({ kind: 'same' });
  });

  it('reports different sizes as WxH, even with the same number of pixels', () => {
    expect(comparePixels({ base: pixels(2, 3), head: pixels(3, 2) })).toEqual({
      kind: 'size',
      base: '2x3',
      head: '3x2',
    });
  });

  it('counts one channel off by one in one pixel', () => {
    const base = pixels(5, 4);
    const head = withChange(base, 3, 2, 1, 201);
    expect(comparePixels({ base, head })).toEqual({
      kind: 'pixels',
      count: 1,
      first: { x: 3, y: 2 },
    });
  });

  it('counts a change in alpha alone', () => {
    const base = pixels(5, 4);
    const head = withChange(base, 0, 1, 3, 199);
    expect(comparePixels({ base, head })).toEqual({
      kind: 'pixels',
      count: 1,
      first: { x: 0, y: 1 },
    });
  });

  it('counts each differing pixel once and reports the first row by row', () => {
    const base = pixels(5, 4);
    let head = withChange(base, 1, 3, 0, 0);
    head = withChange(head, 4, 1, 2, 0);
    head = withChange(head, 4, 1, 0, 0); // a second channel of the same pixel
    head = withChange(head, 2, 2, 3, 0);
    expect(comparePixels({ base, head })).toEqual({
      kind: 'pixels',
      count: 3,
      first: { x: 4, y: 1 },
    });
  });
});
