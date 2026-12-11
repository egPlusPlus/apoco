// The structure rules behind scripts/check-css-split, kept free of I/O so
// tests/unit/checkCssSplit.test.ts can feed it small stylesheets.
//
// The renderer's stylesheets are split in stages (css-02, css-03):
// - primitives: every rule whose selector is rooted at a shared primitive (a shared class, or the
//   main or h1 element) lives in renderer/app/primitives.css, and nothing else does; each shared
//   class and element has a rule there; and no selector, inside the same @media, is defined by two
//   rules, in one file or across them;
// - all: primitives, and globals.css holds only tokens (custom properties on :root, also inside
//   a prefers-color-scheme @media), the element reset (rules whose selectors name only elements)
//   and the prefers-reduced-motion @media; and every other stylesheet holds component rules,
//   each component class defined (its selectors rooted) in one stylesheet only.
// A selector's root is its first compound selector that names a class or a shared element
// (`body h1` and `* .muted` are rooted at h1 and .muted; classes inside :is() and :where() count).
// It is rooted at a primitive when the root has a shared class, or is the main or h1 element and
// the selector names no class: `.dot.off` and `.card h2` are primitives; `.voice-row .muted.small`,
// `.key-gate h1` and `main:has(> .session)` belong to their component.

export const SHARED_CLASSES = Object.freeze([
  'primary',
  'secondary',
  'quiet',
  'card',
  'muted',
  'small',
  'mono',
  'dot',
  'link',
  'status',
  'visually-hidden',
]);
export const SHARED_ELEMENTS = Object.freeze(['main', 'h1']);
export const STAGES = Object.freeze(['primitives', 'all']);

/**
 * @typedef {{ kind: 'rule', selectors: string[], body: string, media: string, line: number }} Rule
 * @typedef {{ kind: 'at', name: string, params: string, line: number }} AtStatement
 * @typedef {{ kind: 'media', params: string, rules: Rule[], line: number }} Media
 * @typedef {Rule | AtStatement | Media} Node
 */

/** @param {string} text */
function stripComments(text) {
  // A browser drops everything after an unclosed comment; nothing here may read it as rules.
  const open = text.lastIndexOf('/*');
  if (open !== -1 && !text.includes('*/', open + 2))
    throw new Error(`unclosed comment at line ${String(text.slice(0, open).split('\n').length)}`);
  // Comments become spaces (newlines kept), so offsets and line numbers still match the file.
  return text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
}

/**
 * Splits on `sep` outside quotes, brackets and parentheses.
 * @param {string} text
 * @param {string} sep a single character
 */
function splitTop(text, sep) {
  /** @type {string[]} */
  const parts = [];
  let depth = 0;
  /** @type {string | undefined} */
  let quote;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charAt(i);
    if (quote !== undefined) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']') depth -= 1;
    else if (c === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** @param {string} selector */
export function normalizeSelector(selector) {
  return selector
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\s*([>+~])\s*/g, ' $1 ')
    .replace(/"/g, "'");
}

/**
 * The stylesheet's top-level statements, with rules inside @media flattened into their @media.
 * Throws on unbalanced braces: the checks below can't be trusted on a file this can't read.
 * @param {string} text
 * @returns {Node[]}
 */
export function parseCss(text) {
  const src = stripComments(text);
  /** @type {Node[]} */
  const nodes = [];
  const lineAt = (/** @type {number} */ i) => src.slice(0, i).split('\n').length;

  /**
   * Reads statements from `from` until a closing brace at this level (or the end).
   * @param {number} from
   * @param {string} media the enclosing @media's params, '' at top level
   * @param {Node[]} into
   * @returns {number} the index just past the closing brace
   */
  function block(from, media, into) {
    let i = from;
    while (i < src.length) {
      // Skip whitespace.
      while (i < src.length && /\s/.test(src.charAt(i))) i += 1;
      if (i >= src.length) break;
      if (src.charAt(i) === '}') {
        if (media === '') throw new Error(`unexpected } at line ${String(lineAt(i))}`);
        return i + 1;
      }
      const start = i;
      // The prelude runs to the first { or ; outside quotes and parentheses.
      /** @type {string | undefined} */
      let quote;
      let depth = 0;
      while (i < src.length) {
        const c = src.charAt(i);
        if (quote !== undefined) {
          if (c === '\\') i += 1;
          else if (c === quote) quote = undefined;
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '(' || c === '[') depth += 1;
        else if (c === ')' || c === ']') depth -= 1;
        else if ((c === '{' || c === ';') && depth === 0) break;
        i += 1;
      }
      if (i >= src.length)
        throw new Error(`unterminated statement at line ${String(lineAt(start))}`);
      const prelude = src.slice(start, i).trim();
      const line = lineAt(start);
      if (src.charAt(i) === ';') {
        const m = /^@([\w-]+)\s*([\s\S]*)$/.exec(prelude);
        if (m === null) throw new Error(`stray declaration at line ${String(line)}`);
        into.push({ kind: 'at', name: m[1] ?? '', params: (m[2] ?? '').trim(), line });
        i += 1;
        continue;
      }
      const mediaMatch = /^@media\s+([\s\S]+)$/.exec(prelude);
      if (mediaMatch !== null) {
        /** @type {Node[]} */
        const inner = [];
        const params = (mediaMatch[1] ?? '').replace(/\s+/g, ' ').trim();
        i = block(i + 1, params, inner);
        /** @type {Rule[]} */
        const rules = [];
        for (const n of inner) {
          if (n.kind !== 'rule')
            throw new Error(`only rules may sit inside @media (line ${String(n.line)})`);
          rules.push(n);
        }
        into.push({ kind: 'media', params, rules, line });
        continue;
      }
      if (prelude.startsWith('@'))
        throw new Error(`unsupported at-rule at line ${String(line)}: ${prelude}`);
      // A rule's body: declarations, no nesting.
      const open = i;
      let close = open + 1;
      quote = undefined;
      while (close < src.length) {
        const c = src.charAt(close);
        if (quote !== undefined) {
          if (c === '\\') close += 1;
          else if (c === quote) quote = undefined;
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '{') throw new Error(`nested rule at line ${String(lineAt(close))}`);
        else if (c === '}') break;
        close += 1;
      }
      if (close >= src.length) throw new Error(`unclosed rule at line ${String(line)}`);
      into.push({
        kind: 'rule',
        selectors: splitTop(prelude, ',').map(normalizeSelector),
        body: src.slice(open + 1, close),
        media,
        line,
      });
      i = close + 1;
    }
    if (media !== '') throw new Error('unclosed @media');
    return i;
  }

  block(0, '', nodes);
  return nodes;
}

/**
 * Every rule, those inside @media included (each carrying its @media's params).
 * @param {Node[]} nodes
 * @returns {Rule[]}
 */
export function rulesOf(nodes) {
  return nodes.flatMap((n) => (n.kind === 'rule' ? [n] : n.kind === 'media' ? n.rules : []));
}

/**
 * The first compound selector: everything before the first combinator outside brackets and
 * parentheses.
 * @param {string} selector normalized
 */
function firstCompound(selector) {
  return splitTop(selector, ' ')[0] ?? '';
}

/**
 * The compound selector a selector is rooted at: the first that names a class or a shared
 * element, or the first one when none does.
 * @param {string} selector normalized
 */
export function rootCompound(selector) {
  const compounds = splitTop(selector, ' ').filter((part) => !['>', '+', '~'].includes(part));
  return (
    compounds.find((c) => classesOf(c).length > 0 || SHARED_ELEMENTS.includes(elementOf(c))) ??
    firstCompound(selector)
  );
}

/**
 * The class names a compound selector carries itself: its own and those inside :is() and
 * :where(), which match the element itself (not inside :not(), :has() and the like).
 * @param {string} compound
 */
export function classesOf(compound) {
  const outside = compound
    .replace(/:(?:is|where)\(([^()]*)\)/g, '$1')
    .replace(/\([^)]*\)/g, '()')
    .replace(/\[[^\]]*\]/g, '[]');
  return [...outside.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1] ?? '');
}

/**
 * The element a compound selector names, or '' (a class, attribute or pseudo first).
 * @param {string} compound
 */
function elementOf(compound) {
  return /^([a-zA-Z][\w-]*|\*)/.exec(compound)?.[1]?.toLowerCase() ?? '';
}

/** @param {string} selector normalized */
export function isPrimitive(selector) {
  const first = rootCompound(selector);
  return (
    classesOf(first).some((c) => SHARED_CLASSES.includes(c)) ||
    (SHARED_ELEMENTS.includes(elementOf(first)) && !namesAClass(selector))
  );
}

/**
 * Names a class anywhere, inside :has() and :not() too: `main:has(> .session)` styles the
 * session screen, not every main.
 * @param {string} selector normalized
 */
function namesAClass(selector) {
  return /\.-?[_a-zA-Z]/.test(selector.replace(/\[[^\]]*\]/g, '[]'));
}

/**
 * Names only elements (and their pseudo-classes and pseudo-elements): the reset's selectors.
 * @param {string} selector normalized
 */
function isElementOnly(selector) {
  if (namesAClass(selector)) return false;
  return splitTop(selector, ' ')
    .filter((part) => !['>', '+', '~'].includes(part))
    .every((part) => {
      // Without its pseudo-classes and pseudo-elements, what is left must be an element or *.
      const rest = part.replace(/\([^)]*\)/g, '').replace(/::?[\w-]+/g, '');
      return part !== '' && (rest === '' || rest === '*' || /^[a-zA-Z][\w-]*$/.test(rest));
    });
}

/** @param {string} body */
function onlyCustomProperties(body) {
  return splitTop(body, ';')
    .map((d) => d.trim())
    .filter((d) => d !== '')
    .every((d) => d.startsWith('--'));
}

/**
 * @typedef {{ file: string, text: string }} Sheet
 * @param {'primitives' | 'all'} stage
 * @param {{ globals: Sheet, primitives: Sheet | undefined, others: Sheet[], layout: string }} input
 *   others: every other stylesheet under renderer/ (for duplicate selectors)
 * @returns {string[]} the problems, empty when the structure holds
 */
export function checkSplit(stage, input) {
  /** @type {string[]} */
  const problems = [];
  const at = (/** @type {Sheet} */ s, /** @type {number} */ line) => `${s.file}:${String(line)}`;

  /** @param {Sheet} s */
  const parse = (s) => {
    try {
      return parseCss(s.text);
    } catch (e) {
      problems.push(`${s.file}: can't read it: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  };
  const globals = parse(input.globals);

  /** @type {Map<Sheet, Node[]>} each stylesheet but primitives.css, parsed once */
  const parsed = new Map([[input.globals, globals]]);
  for (const s of input.others) parsed.set(s, parse(s));
  for (const [s, nodes] of parsed)
    for (const r of rulesOf(nodes))
      for (const sel of r.selectors)
        if (isPrimitive(sel))
          problems.push(`${at(s, r.line)}: ${sel} is a primitive; it belongs in primitives.css`);

  if (input.primitives === undefined) {
    problems.push('renderer/app/primitives.css is missing');
  } else {
    const prims = input.primitives;
    const nodes = parse(prims);
    for (const n of nodes)
      if (n.kind === 'at') problems.push(`${at(prims, n.line)}: @${n.name} belongs in globals.css`);
    const rules = rulesOf(nodes);
    for (const r of rules)
      for (const sel of r.selectors)
        if (!isPrimitive(sel))
          problems.push(
            `${at(prims, r.line)}: ${sel} is not a primitive; it stays out of primitives.css`,
          );
    const firsts = rules.flatMap((r) => r.selectors.map(rootCompound));
    for (const c of SHARED_CLASSES)
      if (!firsts.some((f) => classesOf(f).includes(c)))
        problems.push(`${prims.file}: no rule for .${c}`);
    for (const e of SHARED_ELEMENTS)
      if (!firsts.some((f) => elementOf(f) === e)) problems.push(`${prims.file}: no rule for ${e}`);
    // Order is the cascade: a primitive must be able to override the reset.
    const layout = input.layout.replace(/\/\*[\s\S]*?\*\//g, '');
    const globalsAt = layout.search(/^import\s+['"]\.\/globals\.css['"];?\s*$/m);
    const primitivesAt = layout.search(/^import\s+['"]\.\/primitives\.css['"];?\s*$/m);
    if (primitivesAt === -1)
      problems.push('renderer/app/layout.tsx does not import ./primitives.css');
    else if (globalsAt === -1 || globalsAt > primitivesAt)
      problems.push('renderer/app/layout.tsx must import ./globals.css before ./primitives.css');
  }

  /** @type {Map<string, string>} selector in its @media -> where it was first defined */
  const seen = new Map();
  const sheets = [input.globals, ...(input.primitives ? [input.primitives] : []), ...input.others];
  for (const s of sheets)
    for (const r of rulesOf(parsed.get(s) ?? parse(s))) {
      for (const sel of new Set(r.selectors)) {
        const key = `${r.media}\u0000${sel}`;
        const first = seen.get(key);
        const where = r.media === '' ? sel : `${sel} (in @media ${r.media})`;
        if (first === undefined) seen.set(key, at(s, r.line));
        else
          problems.push(`${at(s, r.line)}: ${where} is also defined at ${first}; make it one rule`);
      }
    }

  if (stage === 'all') {
    /** @type {Map<string, string>} component class -> the stylesheet its rules live in */
    const home = new Map();
    for (const s of input.others)
      for (const r of rulesOf(parsed.get(s) ?? []))
        for (const sel of r.selectors) {
          // `main:has(> .session)` is rooted at a shared element but styles the session screen:
          // its class is the first one it names anywhere.
          const root =
            classesOf(rootCompound(sel)).at(0) ??
            /\.(-?[_a-zA-Z][\w-]*)/.exec(sel.replace(/\[[^\]]*\]/g, '[]'))?.[1];
          if (root === undefined) {
            problems.push(
              `${at(s, r.line)}: ${sel} is not rooted at a class; it belongs in globals.css or primitives.css`,
            );
            continue;
          }
          const first = home.get(root);
          if (first === undefined) home.set(root, s.file);
          else if (first !== s.file)
            problems.push(
              `${at(s, r.line)}: ${sel} defines .${root}, which ${first} already defines; keep a class in one stylesheet`,
            );
        }
    for (const n of globals) {
      if (n.kind === 'at') {
        problems.push(
          `${at(input.globals, n.line)}: @${n.name} is not a token, reset or reduced-motion rule`,
        );
      } else if (n.kind === 'media') {
        if (n.params.includes('prefers-reduced-motion')) continue;
        if (n.params.includes('prefers-color-scheme')) {
          for (const r of n.rules)
            if (r.selectors.join(',') !== ':root' || !onlyCustomProperties(r.body))
              problems.push(
                `${at(input.globals, r.line)}: a color-scheme @media holds only :root custom properties`,
              );
          continue;
        }
        problems.push(
          `${at(input.globals, n.line)}: @media ${n.params} is not a token or reduced-motion rule`,
        );
      } else if (!n.selectors.every((sel) => sel === ':root' || isElementOnly(sel))) {
        problems.push(
          `${at(input.globals, n.line)}: ${n.selectors.join(', ')} is a component rule; globals.css holds only tokens, the element reset and reduced motion`,
        );
      }
    }
  }
  return problems;
}
