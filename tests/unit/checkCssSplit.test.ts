import { globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkSplit,
  classesOf,
  isPrimitive,
  parseCss,
  rootCompound,
  rulesOf,
  SHARED_CLASSES,
} from '../../scripts/css-split.mjs';

// scripts/check-css-split's structure rules (scripts/css-split.mjs), fed small stylesheets.

const TOKENS = `:root {
  --teal: #0f766e;
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark) {
  :root {
    --ink: #f5f5f7;
  }
}
body {
  margin: 0;
}
button {
  font: inherit;
}
/* Reduced motion. */
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    transition: none !important;
  }
}
`;

const PRIMITIVES = [
  'main { margin: 0 auto; }',
  'h1 { margin: 0; }',
  ...SHARED_CLASSES.map((c) => `.${c} { color: red; }`),
  '.dot.off, .card h2 { color: blue; }',
].join('\n');

const COMPONENT = `.key-gate h1 {
  margin: 0;
}
.voice-row .muted.small {
  margin: 0;
}
`;

const LAYOUT = `import './globals.css';
import './primitives.css';
`;

type Input = Parameters<typeof checkSplit>[1];
function input(
  over: { globals?: string; primitives?: string | null; others?: string[]; layout?: string } = {},
): Input {
  return {
    globals: { file: 'renderer/app/globals.css', text: over.globals ?? TOKENS + COMPONENT },
    primitives:
      over.primitives === null
        ? undefined
        : { file: 'renderer/app/primitives.css', text: over.primitives ?? PRIMITIVES },
    others: (over.others ?? []).map((text, i) => ({
      file: `renderer/app/Other${String(i)}.css`,
      text,
    })),
    layout: over.layout ?? LAYOUT,
  };
}

describe('isPrimitive', () => {
  it.each([
    ['.primary', true],
    ['.primary:focus-visible', true],
    ['.primary.danger', true],
    ['.dot.off', true],
    ['.card h2', true],
    ['main', true],
    ['h1', true],
    ['.voice-row .muted.small', false],
    ['.key-gate h1', false],
    ['.markdown h1', false],
    ['.key-row input:focus-visible', false],
    ['.primary-ish', false],
    ['.nav-item:not(.muted)', false],
    ['h2', false],
    ['main:has(> .session)', false],
    ["h1[data-x='a.b']", true],
    ['body', false],
    ['body h1', true],
    ['* .secondary', true],
    [':root .muted', true],
    [':is(.primary)', true],
    [':where(.card) h2', true],
    ['ul > .nav-item .muted', false],
  ])('%s -> %s', (selector, expected) => {
    expect(isPrimitive(selector)).toBe(expected);
  });
});

describe('parseCss', () => {
  it('reads rules, selector lists and @media, ignoring comments', () => {
    const nodes = parseCss(TOKENS);
    expect(nodes.map((n) => n.kind)).toEqual(['rule', 'media', 'rule', 'rule', 'media']);
    const motion = nodes[4];
    expect(motion?.kind === 'media' && motion.rules[0]?.selectors).toEqual([
      '*',
      '*::before',
      '*::after',
    ]);
  });

  it('throws on a file it cannot read', () => {
    expect(() => parseCss('.a { color: red;')).toThrow(/unclosed rule/);
    expect(() => parseCss('.a { color: red; } }')).toThrow(/unexpected }/);
    expect(() => parseCss('@media (min-width: 1px) {\n  .a { color: red; }\n')).toThrow(
      /unclosed @media/,
    );
    // A browser drops what follows an unclosed comment; reading it as rules would hide them.
    expect(() => parseCss('.a { color: red; }\n/* oops\n.b { color: red; }')).toThrow(
      /unclosed comment at line 2/,
    );
  });

  it('takes a selector written with or without spaces around a combinator as one selector', () => {
    expect(parseCss('.a>b,\n.a  ~  c { color: red; }')).toMatchObject([
      { selectors: ['.a > b', '.a ~ c'] },
    ]);
  });
});

describe('checkSplit primitives', () => {
  it('passes a finished split', () => {
    expect(checkSplit('primitives', input())).toEqual([]);
  });

  it('names a primitive left in globals.css, and one split off a component selector list', () => {
    const problems = checkSplit(
      'primitives',
      input({ globals: `${TOKENS}.key-row input,\n.primary:disabled { opacity: 0.6; }\n` }),
    );
    expect(problems).toEqual([
      'renderer/app/globals.css:24: .primary:disabled is a primitive; it belongs in primitives.css',
    ]);
  });

  it('fails when primitives.css is missing or layout.tsx does not import it', () => {
    expect(checkSplit('primitives', input({ primitives: null }))).toContain(
      'renderer/app/primitives.css is missing',
    );
    expect(checkSplit('primitives', input({ layout: "import './globals.css';\n" }))).toEqual([
      'renderer/app/layout.tsx does not import ./primitives.css',
    ]);
    expect(
      checkSplit(
        'primitives',
        input({ layout: "import './globals.css';\n/*\nimport './primitives.css';\n*/\n" }),
      ),
    ).toEqual(['renderer/app/layout.tsx does not import ./primitives.css']);
  });

  it('fails when layout.tsx imports primitives.css before globals.css, or not globals.css', () => {
    const wrong = ['renderer/app/layout.tsx must import ./globals.css before ./primitives.css'];
    const swapped = "import './primitives.css';\nimport './globals.css';\n";
    expect(checkSplit('primitives', input({ layout: swapped }))).toEqual(wrong);
    expect(checkSplit('primitives', input({ layout: "import './primitives.css';\n" }))).toEqual(
      wrong,
    );
  });

  it('names a primitive in any other stylesheet, and one hidden behind an element or :is()', () => {
    expect(
      checkSplit(
        'primitives',
        input({
          globals: `${TOKENS}body h1 {\n  margin: 0;\n}\n:is(.primary) {\n  margin: 0;\n}\n`,
          others: ['.card h3 { color: red; }\n.nav-item { color: red; }'],
        }),
      ),
    ).toEqual([
      'renderer/app/globals.css:24: body h1 is a primitive; it belongs in primitives.css',
      'renderer/app/globals.css:27: :is(.primary) is a primitive; it belongs in primitives.css',
      'renderer/app/Other0.css:1: .card h3 is a primitive; it belongs in primitives.css',
    ]);
  });

  it('names an at-statement in primitives.css', () => {
    expect(
      checkSplit('primitives', input({ primitives: `@import './x.css';\n${PRIMITIVES}` })),
    ).toEqual(['renderer/app/primitives.css:1: @import belongs in globals.css']);
  });

  it('names a component rule in primitives.css and a shared class or element with no rule there', () => {
    const text = PRIMITIVES.replace('.quiet { color: red; }', '').replace('h1 { margin: 0; }', '');
    expect(
      checkSplit('primitives', input({ primitives: `${text}\n.key-saved { gap: 0; }\n` })),
    ).toEqual([
      'renderer/app/primitives.css:15: .key-saved is not a primitive; it stays out of primitives.css',
      'renderer/app/primitives.css: no rule for .quiet',
      'renderer/app/primitives.css: no rule for h1',
    ]);
  });

  it('names a selector defined by two rules, in one file or across files', () => {
    const problems = checkSplit(
      'primitives',
      input({
        globals: `${TOKENS}.markdown p,\n.markdown table { margin: 0; }\n.markdown table { border-collapse: collapse; }\n`,
        others: ['.markdown p { color: red; }'],
      }),
    );
    expect(problems).toEqual([
      'renderer/app/globals.css:26: .markdown table is also defined at renderer/app/globals.css:24; make it one rule',
      'renderer/app/Other0.css:1: .markdown p is also defined at renderer/app/globals.css:24; make it one rule',
    ]);
  });

  it('counts a selector inside a different @media as a separate definition', () => {
    const globals = `${TOKENS}.thread { gap: 1rem; }\n@media (max-width: 40rem) {\n  .thread { gap: 0; }\n}\n`;
    expect(checkSplit('primitives', input({ globals }))).toEqual([]);
    const twice = `${globals}@media (max-width: 40rem) {\n  .thread { gap: 2px; }\n}\n`;
    expect(checkSplit('primitives', input({ globals: twice }))).toEqual([
      'renderer/app/globals.css:29: .thread (in @media (max-width: 40rem)) is also defined at renderer/app/globals.css:26; make it one rule',
    ]);
  });

  it('reports a stylesheet it cannot read instead of passing it', () => {
    expect(checkSplit('primitives', input({ globals: '.a {' }))).toEqual([
      "renderer/app/globals.css: can't read it: unclosed rule at line 1",
    ]);
  });
});

describe('checkSplit all', () => {
  it('passes globals.css holding only tokens, the element reset and reduced motion', () => {
    expect(checkSplit('all', input({ globals: TOKENS }))).toEqual([]);
  });

  it('names each component rule still in globals.css', () => {
    expect(checkSplit('all', input())).toEqual([
      'renderer/app/globals.css:24: .key-gate h1 is a component rule; globals.css holds only tokens, the element reset and reduced motion',
      'renderer/app/globals.css:27: .voice-row .muted.small is a component rule; globals.css holds only tokens, the element reset and reduced motion',
    ]);
  });

  it('takes an element selector that names a class for a component rule, not the reset', () => {
    expect(
      checkSplit(
        'all',
        input({ globals: `${TOKENS}html:has(.session) {\n  scrollbar-gutter: stable;\n}\n` }),
      ),
    ).toEqual([
      'renderer/app/globals.css:24: html:has(.session) is a component rule; globals.css holds only tokens, the element reset and reduced motion',
    ]);
  });

  it('names an at-statement in globals.css', () => {
    expect(checkSplit('all', input({ globals: `@import './x.css';\n${TOKENS}` }))).toEqual([
      'renderer/app/globals.css:1: @import is not a token, reset or reduced-motion rule',
    ]);
  });

  it('allows only :root custom properties in a color-scheme @media, and no other @media', () => {
    const globals = `${TOKENS.replace('--ink: #f5f5f7;', 'color: red;')}@media (max-width: 40rem) {\n  body { margin: 0; }\n}\n`;
    expect(checkSplit('all', input({ globals }))).toEqual([
      'renderer/app/globals.css:6: a color-scheme @media holds only :root custom properties',
      'renderer/app/globals.css:24: @media (max-width: 40rem) is not a token or reduced-motion rule',
    ]);
  });
});

describe('checkSplit all, component stylesheets', () => {
  const all = (others: string[]): string[] => checkSplit('all', input({ globals: TOKENS, others }));

  it('passes component classes that each live in one stylesheet', () => {
    expect(all(['.nav-item { margin: 0; }\n.nav-item:hover { color: red; }', COMPONENT])).toEqual(
      [],
    );
  });

  it('files a shared element that names a component class under that class', () => {
    expect(all(['main:has(> .session) { margin: 0; }\n.session { margin: 0; }'])).toEqual([]);
    expect(all(['main:has(> .session) { margin: 0; }', 'h1 .session { margin: 0; }'])).toEqual([
      'renderer/app/Other1.css:1: h1 .session defines .session, which renderer/app/Other0.css already defines; keep a class in one stylesheet',
    ]);
  });

  it('names a class defined in two stylesheets', () => {
    expect(
      all(['.nav-item { margin: 0; }', '.brand { margin: 0; }\n.nav-item svg { margin: 0; }']),
    ).toEqual([
      'renderer/app/Other1.css:2: .nav-item svg defines .nav-item, which renderer/app/Other0.css already defines; keep a class in one stylesheet',
    ]);
  });

  it('names a rule in a component stylesheet that is not rooted at a class', () => {
    expect(all(['textarea { margin: 0; }'])).toEqual([
      'renderer/app/Other0.css:1: textarea is not rooted at a class; it belongs in globals.css or primitives.css',
    ]);
  });

  it('does not judge component stylesheets at the primitives stage', () => {
    expect(checkSplit('primitives', input({ others: ['textarea { margin: 0; }'] }))).toEqual([]);
  });
});

/* eslint-disable security/detect-non-literal-fs-filename -- paths are the renderer's stylesheets and components, found under renderer/app */
describe('the renderer today', () => {
  const sheet = (file: string): { file: string; text: string } => ({
    file,
    text: readFileSync(file, 'utf8'),
  });
  const SHARED = ['renderer/app/globals.css', 'renderer/app/primitives.css'];
  const components = globSync('renderer/app/**/*.css')
    .filter((f) => !SHARED.includes(f))
    .sort();
  const today = (): Input => ({
    globals: sheet('renderer/app/globals.css'),
    primitives: sheet('renderer/app/primitives.css'),
    others: components.map(sheet),
    layout: readFileSync('renderer/app/layout.tsx', 'utf8'),
  });

  it('holds every stage (css-03): globals.css has no component rule left', () => {
    expect(checkSplit('all', today())).toEqual([]);
  });

  it('keeps each component stylesheet beside a component that imports it', () => {
    expect(components.length).toBeGreaterThan(0);
    for (const file of components) {
      const component = readFileSync(file.replace(/\.css$/, '.tsx'), 'utf8');
      const name = file.slice(file.lastIndexOf('/') + 1);
      expect(component, file).toContain(`import './${name}';`);
    }
  });

  it('keeps each class beside a component that uses it', () => {
    for (const file of components) {
      const component = readFileSync(file.replace(/\.css$/, '.tsx'), 'utf8');
      const roots = rulesOf(parseCss(readFileSync(file, 'utf8'))).flatMap((r) =>
        r.selectors.map((sel) => classesOf(rootCompound(sel)).at(0) ?? ''),
      );
      for (const root of new Set(roots))
        // The class as a whole word in the component's source: 'nav-item', not 'nav-item-x'.
        expect(component.split(/[^\w-]+/), `${file}: .${root}`).toContain(root);
    }
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of the disable above */
