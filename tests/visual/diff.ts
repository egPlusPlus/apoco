/**
 * The pure half of scripts/check-no-visual-change: what the capture records for one build, and
 * how two builds' records are compared. No Playwright, DOM or file access here, so the unit
 * tests (tests/unit/visualDiff.test.ts) call it with plain data.
 */

/**
 * Every element's computed style at one moment. `props` names the columns once; each element
 * key (a structural path such as `html>body:1>div:0::before`, never a class name, so moving a
 * rule into a CSS module doesn't rename it) maps to its values in that order.
 */
export interface StyleTable {
  readonly props: readonly string[];
  readonly elements: Readonly<Record<string, readonly string[]>>;
}

/** One property of one element that the two builds compute differently at one moment. */
export interface StyleDifference {
  readonly moment: string;
  readonly element: string;
  /** A CSS property, or ELEMENT_PRESENCE when the element exists in one build only. */
  readonly property: string;
  readonly base: string;
  readonly head: string;
}

/** The `property` of a StyleDifference for an element that only one build has. */
export const ELEMENT_PRESENCE = '(element)';
/** The value shown for the side of an ELEMENT_PRESENCE difference that lacks the element. */
export const ABSENT = '(absent)';
/** The value shown for the side that has it. */
export const PRESENT = '(present)';

/**
 * Every (element, property) whose value differs between the two tables, plus every element in
 * only one of them (as one ELEMENT_PRESENCE difference). Properties are matched by name, so the
 * two tables may list their columns in different orders; a property in only one table's
 * `props` differs with the other side shown as ABSENT. Sorted by element, then property.
 */
export function diffStyles({
  moment,
  base,
  head,
}: {
  moment: string;
  base: StyleTable;
  head: StyleTable;
}): StyleDifference[] {
  const props = [...new Set([...base.props, ...head.props])];
  const baseColumn = columns(base.props);
  const headColumn = columns(head.props);
  const baseElements = new Map(Object.entries(base.elements));
  const headElements = new Map(Object.entries(head.elements));
  const elements = [...new Set([...baseElements.keys(), ...headElements.keys()])];
  const found: StyleDifference[] = [];
  for (const element of elements) {
    const baseValues = baseElements.get(element);
    const headValues = headElements.get(element);
    if (baseValues === undefined || headValues === undefined) {
      found.push({
        moment,
        element,
        property: ELEMENT_PRESENCE,
        base: baseValues === undefined ? ABSENT : PRESENT,
        head: headValues === undefined ? ABSENT : PRESENT,
      });
      continue;
    }
    for (const property of props) {
      const b = valueAt(baseValues, baseColumn.get(property));
      const h = valueAt(headValues, headColumn.get(property));
      if (b !== h) found.push({ moment, element, property, base: b, head: h });
    }
  }
  return found.sort(
    (x, y) => compareText(x.element, y.element) || compareText(x.property, y.property),
  );
}

function columns(props: readonly string[]): Map<string, number> {
  return new Map(props.map((p, i) => [p, i]));
}

function valueAt(values: readonly string[], column: number | undefined): string {
  return column === undefined ? ABSENT : (values.at(column) ?? ABSENT);
}

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * The elements of `full` whose values differ from `state` (the same moment's state before any
 * hover or focus), plus those `state` lacks: what an interaction moment stores instead of a
 * whole table. Both tables must have the same `props`, in the same order; otherwise it throws
 * a VisualCaptureError.
 */
export function styleDelta({ state, full }: { state: StyleTable; full: StyleTable }): StyleTable {
  if (!sameProps(state.props, full.props)) {
    throw new VisualCaptureError('A moment was captured with different style properties.');
  }
  const before = new Map(Object.entries(state.elements));
  const changed = Object.entries(full.elements).filter(([element, values]) => {
    const was = before.get(element);
    return was === undefined || !sameValues(was, values);
  });
  return { props: full.props, elements: Object.fromEntries(changed) };
}

function sameProps(a: readonly string[], b: readonly string[]): boolean {
  return sameValues(a, b);
}

function sameValues(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b.at(i));
}

/**
 * The inverse of styleDelta: `state` with `delta`'s elements laid over it. An element missing
 * from the interaction moment can't be expressed by a delta, which is fine: hover and focus
 * never remove elements in this app, and if one did, the pixels would differ.
 */
export function applyDelta({ state, delta }: { state: StyleTable; delta: StyleTable }): StyleTable {
  if (!sameProps(state.props, delta.props)) {
    throw new VisualCaptureError('A delta was captured with different style properties.');
  }
  return { props: state.props, elements: { ...state.elements, ...delta.elements } };
}

/**
 * Splits a rule's selectorText into its comma-separated selectors, trimmed, leaving commas
 * inside parentheses, brackets and quotes alone: `a, :is(b, c), [x=","]` gives
 * `['a', ':is(b, c)', '[x=","]']`.
 */
export function splitSelectorList(selectorText: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < selectorText.length; i += 1) {
    const c = selectorText.charAt(i);
    if (quote !== undefined) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']') depth -= 1;
    else if (c === ',' && depth === 0) {
      parts.push(selectorText.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(selectorText.slice(start).trim());
  return parts.filter((p) => p !== '');
}

/**
 * The selector to hand querySelector when asking "does this rule apply to any element now?":
 * pseudo-elements (`::before`, `::placeholder`, `::-webkit-scrollbar`, `::part(x)`, and the
 * legacy one-colon `:before`, `:after`, `:first-line`, `:first-letter`) are removed, since
 * querySelector can't match them and they exist only on an element the rest matches. If
 * nothing is left of a compound (`::selection`, `a > ::before`), `*` stands in. Pseudo-classes
 * (`:hover`, `:focus-visible`, `:disabled`, `:not(...)`) stay: the capture drives those states.
 */
export function matchableSelector(selector: string): string {
  const stripped = PSEUDO_ELEMENTS.reduce((s, re) => s.replace(re, ''), selector).trim();
  if (stripped === selector.trim()) return selector;
  // Something was removed: a compound left empty (`::selection`, `a > ::before`) becomes `*`.
  const tokens = stripped.split(/\s*([>+~])\s*|\s+/);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const compound = tokens.at(i) ?? '';
    out.push(compound === '' ? '*' : compound);
    if (i + 1 < tokens.length) {
      const combinator = tokens.at(i + 1);
      out.push(combinator === undefined ? ' ' : ` ${combinator} `);
    }
  }
  return out.join('');
}

/** `::name(argument)`, then `::name`, then the four legacy one-colon pseudo-elements. */
const PSEUDO_ELEMENTS = [
  /::[-\w]+\([^)]*\)/g,
  /::[-\w]+/g,
  /:(?:before|after|first-line|first-letter)\b/gi,
];

/**
 * The selectors from `all` that never matched in any captured moment (`matched` holds every one
 * that did, in any moment), in their order in `all`, each once.
 */
export function unusedSelectors({
  all,
  matched,
}: {
  all: readonly string[];
  matched: ReadonlySet<string>;
}): string[] {
  return [...new Set(all)].filter((s) => !matched.has(s));
}

/** Decoded RGBA pixels of one screenshot. */
export interface Pixels {
  readonly width: number;
  readonly height: number;
  /** width * height * 4 bytes, row by row. */
  readonly data: Uint8Array;
}

/** How two screenshots of the same moment compare. */
export type PixelComparison =
  | { readonly kind: 'same' }
  | { readonly kind: 'size'; readonly base: string; readonly head: string }
  | {
      readonly kind: 'pixels';
      /** How many pixels differ in any channel, alpha included. Never 0. */
      readonly count: number;
      /** The first differing pixel, row by row. */
      readonly first: { readonly x: number; readonly y: number };
    };

/** Exact comparison: a single channel off by one in one pixel counts. Sizes as `WxH`. */
export function comparePixels({ base, head }: { base: Pixels; head: Pixels }): PixelComparison {
  if (base.width !== head.width || base.height !== head.height) {
    return {
      kind: 'size',
      base: `${String(base.width)}x${String(base.height)}`,
      head: `${String(head.width)}x${String(head.height)}`,
    };
  }
  let count = 0;
  let first: { x: number; y: number } | undefined;
  for (let p = 0; p < base.width * base.height; p += 1) {
    const o = p * 4;
    if (
      base.data.at(o) !== head.data.at(o) ||
      base.data.at(o + 1) !== head.data.at(o + 1) ||
      base.data.at(o + 2) !== head.data.at(o + 2) ||
      base.data.at(o + 3) !== head.data.at(o + 3)
    ) {
      count += 1;
      first ??= { x: p % base.width, y: Math.floor(p / base.width) };
    }
  }
  return first === undefined ? { kind: 'same' } : { kind: 'pixels', count, first };
}

/** A capture that can't be trusted (inconsistent tables, a selector querySelector refuses). */
export class VisualCaptureError extends Error {
  override name = 'VisualCaptureError';
}
