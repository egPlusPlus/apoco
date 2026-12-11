import { describe, expect, it } from 'vitest';
import { compareSplit, isolationProblem, withoutBaseCopies } from '../../scripts/test-split.mjs';
import vitestConfig from '../../vitest.config.mjs';

// scripts/check-test-split's source comparison, fed a small split and the mutations the test-02
// review found that its first version let through.

const OLD = `import { afterEach, describe, expect, it } from 'vitest';

const QUESTION = 'QUESTION-long';
let telemetry: { shutdown(): Promise<void> } | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});
function setup() {
  return QUESTION;
}

describe('one', () => {
  const Schema = { strict: true };
  it('a', () => {
    expect(setup()).toBe(QUESTION);
    expect(Schema.strict).toBe(true);
  });
});

describe('two', () => {
  it('b', async () => {
    telemetry = { shutdown: () => Promise.resolve() };
    expect(1).toBe(1);
  }, 5000);
});
`;

const HELPER = `import { afterEach } from 'vitest';

export const QUESTION = 'QUESTION-long';
let telemetry: { shutdown(): Promise<void> } | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});
export function setup() {
  return QUESTION;
}
`;

const ONE = `import { describe, expect, it } from 'vitest';
import { QUESTION, setup } from './helpers/setup.js';

describe('one', () => {
  const Schema = { strict: true };
  it('a', () => {
    expect(setup()).toBe(QUESTION);
    expect(Schema.strict).toBe(true);
  });
});
`;

const TWO = `import { afterEach, describe, expect, it } from 'vitest';

let telemetry: { shutdown(): Promise<void> } | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

describe('two', () => {
  it('b', async () => {
    telemetry = { shutdown: () => Promise.resolve() };
    expect(1).toBe(1);
  }, 5000);
});
`;

const old = { path: 'old.test.ts', text: OLD };
const split = (
  changes: { helper?: string; one?: string; two?: string } = {},
  more: { path: string; text: string }[] = [],
) =>
  compareSplit(old, [
    { path: 'helpers/setup.ts', text: changes.helper ?? HELPER },
    { path: 'one.test.ts', text: changes.one ?? ONE },
    { path: 'two.test.ts', text: changes.two ?? TWO },
    ...more,
  ]);

describe('compareSplit', () => {
  it('passes a split that moves every block and statement unchanged', () => {
    expect(split()).toEqual([]);
  });

  it('catches code changed inside a describe but outside its tests', () => {
    expect(split({ one: ONE.replace('strict: true', 'strict: false') })).toEqual([
      "block describe 'one' in one.test.ts: text differs from the old file",
    ]);
  });

  it('catches a changed test body, even with a timeout after the function', () => {
    expect(split({ two: TWO.replace('toBe(1)', 'toBe(2)') })).toEqual([
      "block describe 'two' in two.test.ts: text differs from the old file",
    ]);
  });

  it('catches a block dropped or duplicated', () => {
    expect(split({ two: TWO.replace(/describe\('two'[\s\S]*$/, '') })).toEqual([
      "block describe 'two': 1 in the old file, 0 now",
    ]);
    expect(split({ two: `${TWO}\n${TWO.slice(TWO.indexOf("describe('two'"))}` })).toEqual([
      "block describe 'two': 1 in the old file, 2 now",
    ]);
  });

  it('catches a changed constant in the helper', () => {
    expect(split({ helper: HELPER.replace("'QUESTION-long'", "'Q'") })).toEqual([
      "helpers/setup.ts: not in the old file: const QUESTION = 'Q';",
      "dropped from the old file: const QUESTION = 'QUESTION-long';",
    ]);
  });

  it('catches a hook made a no-op', () => {
    const noop = HELPER.replace('await telemetry?.shutdown();\n', '');
    expect(split({ helper: noop })).toContain(
      'helpers/setup.ts: not in the old file: afterEach(async () => {',
    );
    expect(split({ helper: noop })).toContain(
      "helpers/setup.ts: declares telemetry but doesn't run the hook: afterEach(async () => {",
    );
  });

  it('catches a hook deleted from a file that keeps its own state', () => {
    const noHook = TWO.replace(/afterEach\(async[\s\S]*?\n\}\);\n/, '');
    expect(split({ two: noHook })).toEqual([
      "two.test.ts: declares telemetry but doesn't run the hook: afterEach(async () => {",
    ]);
  });

  it('catches a hook deleted from the helper', () => {
    const noHook = HELPER.replace(/afterEach\(async[\s\S]*?\n\}\);\n/, '');
    expect(split({ helper: noHook })).toEqual([
      "helpers/setup.ts: declares telemetry but doesn't run the hook: afterEach(async () => {",
    ]);
  });

  it('catches a statement added outside any block', () => {
    expect(split({ one: `${ONE}\nafterEach(() => undefined);\n` })).toEqual([
      'one.test.ts: not in the old file: afterEach(() => undefined);',
    ]);
  });
});

describe('compareSplit on imports', () => {
  it('catches a hook imported under another hook’s name, in a helper or a test file', () => {
    expect(
      split({
        helper: HELPER.replace(
          "import { afterEach } from 'vitest';",
          "import { afterAll as afterEach } from 'vitest';",
        ),
      }),
    ).toEqual([
      'helpers/setup.ts: imports afterEach as afterAll from vitest; the old file had afterEach from vitest',
    ]);
    expect(
      split({
        two: TWO.replace(
          'import { afterEach, describe',
          'import { beforeAll as afterEach, describe',
        ),
      }),
    ).toEqual([
      'two.test.ts: imports afterEach as beforeAll from vitest; the old file had afterEach from vitest',
    ]);
  });

  it('catches a name imported from somewhere that is neither the old source nor a new file', () => {
    expect(
      split({ one: ONE.replace("from './helpers/setup.js'", "from './helpers/other.js'") }),
    ).toEqual([
      'one.test.ts: imports QUESTION as QUESTION from helpers/other.ts; the old file had no such import, and it is not a new file’s own export',
      'one.test.ts: imports setup as setup from helpers/other.ts; the old file had no such import, and it is not a new file’s own export',
    ]);
  });

  it('catches a helper of a helper that replaces a hook', () => {
    const hooks = { path: 'helpers/hooks.ts', text: 'export function afterEach(_: unknown) {}\n' };
    const helper = HELPER.replace(
      "import { afterEach } from 'vitest';",
      "import { afterEach } from './hooks.js';",
    );
    expect(split({ helper }, [hooks])).toEqual([
      'helpers/hooks.ts: not in the old file: function afterEach(_: unknown) {}',
      'helpers/setup.ts: imports afterEach as afterEach from helpers/hooks.ts; the old file had afterEach from vitest',
      "helpers/hooks.ts: declares afterEach but doesn't run the hook: afterEach(async () => {",
    ]);
  });
});

describe('isolationProblem', () => {
  it('refuses a config without isolate: true, and this repo’s config has it', () => {
    expect(isolationProblem({ test: { isolate: false } })).toMatch(/must set test\.isolate: true/);
    expect(isolationProblem({ test: {} })).toMatch(/must set test\.isolate: true/);
    expect(isolationProblem({ test: { isolate: true } })).toBeUndefined();
    expect(isolationProblem(vitestConfig)).toBeUndefined();
  });
});

describe('withoutBaseCopies', () => {
  it('drops every base copy, from this run or an earlier one, and sorts', () => {
    expect(
      withoutBaseCopies([
        'tests/unit/turnsStop.test.ts',
        'tests/unit/__split_base_123_turns.test.ts',
        'tests/unit/__split_base_9_turns.test.ts',
        'tests/unit/turns.test.ts',
        'tests/unit/turns.test.ts',
      ]),
    ).toEqual(['tests/unit/turns.test.ts', 'tests/unit/turnsStop.test.ts']);
  });
});
