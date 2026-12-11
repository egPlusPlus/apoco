import js from '@eslint/js';
import comments from '@eslint-community/eslint-plugin-eslint-comments/configs';
import reactHooks from 'eslint-plugin-react-hooks';
import security from 'eslint-plugin-security';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const NO_PROCESS_ENV = {
  selector: "MemberExpression[object.name='process'][property.name='env']",
  message: 'Read the environment only through parseEnv in src/shared/env.ts.',
};

// The plaintext API key leaves ApiKey only inside src/main/key/ (encrypt, verify).
const NO_KEY_REVEAL = {
  selector: "CallExpression[callee.property.name='reveal']",
  message: 'ApiKey.reveal() is only for src/main/key/. Pass the ApiKey, never its text.',
};

// IPC handlers are registered only through registerIpc (src/main/ipcHandlers.ts), whose guard
// checks the sender and payload. Only src/main/ipcMainWiring.ts may import ipcMain, and only to
// hand it over; these selectors catch the other ways to reach it (namespace or dynamic import,
// destructuring, computed access) and webContents.ipc, a second registry with the same API.
// tests/unit/ipcLint.test.ts lints bypass samples in tests/lint-fixtures/ipc-bypass against them.
// Deliberate indirection past these is caught at runtime (src/main/ipcSurface.ts).
const IPC_MESSAGE = 'Register IPC handlers through registerIpc in src/main/ipcHandlers.ts.';
const NO_RAW_IPC = [
  "MemberExpression[object.name='ipcMain']",
  "MemberExpression[property.name='ipcMain']",
  "MemberExpression[property.value='ipcMain']",
  "ObjectPattern > Property[key.name='ipcMain']",
  "ObjectPattern > Property[key.value='ipcMain']",
  "MemberExpression[property.name='ipc']",
  "MemberExpression[property.value='ipc']",
  "ObjectPattern > Property[key.name='ipc']",
  "ObjectPattern > Property[key.value='ipc']",
].map((selector) => ({ selector, message: IPC_MESSAGE }));
const NO_IPC_MAIN_IMPORT = {
  name: 'electron',
  importNames: ['ipcMain'],
  message: `Only src/main/ipcMainWiring.ts imports ipcMain. ${IPC_MESSAGE}`,
};

// Main-process output goes through the logger (src/main/log/logger.ts), which redacts keys.
// Console and raw stdio would skip it, so in src/main and src/shared: no reference to the console
// global at all (catches aliasing and destructuring), and no .console/.stdout/.stderr property on
// anything (catches globalThis.console, an aliased process, computed and destructured access).
// tests/unit/logLint.test.ts lints bypass samples in tests/lint-fixtures/log-bypass against them.
const LOG_MESSAGE = 'Log through src/main/log/logger.ts, which redacts API keys.';
const NO_CONSOLE_GLOBAL = { name: 'console', message: LOG_MESSAGE };
const NO_CONSOLE_PROPERTY = { property: 'console', message: LOG_MESSAGE };
const NO_STDIO_PROPERTIES = ['stdout', 'stderr'].map((property) => ({
  property,
  message: LOG_MESSAGE,
}));
// Named imports of stdio from process, and any import of the console module.
const NO_STDIO_IMPORTS = ['node:process', 'process']
  .map((name) => ({ name, importNames: ['stdout', 'stderr'], message: LOG_MESSAGE }))
  .concat(['node:console', 'console'].map((name) => ({ name, message: LOG_MESSAGE })));
// Repo-wide: reflection on process/console, and writes straight to fd 1 or 2. Deliberate
// indirection beyond these (and the rules above) is out of scope for lint.
const NO_RAW_OUTPUT_SYNTAX = [
  {
    selector:
      "CallExpression[callee.object.name='Reflect'][callee.property.name=/^(get|apply)$/][arguments.0.name=/^(process|console)$/]",
    message: LOG_MESSAGE,
  },
  {
    selector:
      'CallExpression:matches([callee.name=/^(writeSync|writeFileSync|appendFileSync)$/], [callee.property.name=/^(writeSync|writeFileSync|appendFileSync)$/]):matches([arguments.0.value=1], [arguments.0.value=2])',
    message: LOG_MESSAGE,
  },
];
const NO_CHILD_PROCESS = {
  name: 'child_process',
  message: 'Use node:child_process execFile with fixed args.',
};
const LOGGED_FILES = [
  'src/main/**/*.ts',
  'src/shared/**/*.ts',
  'tests/lint-fixtures/log-bypass/**/*.ts',
];

// The renderer imports src/shared, and Next/Turbopack can't resolve a relative `./x.js` value
// import between those files (tsc and vitest can, so only `npm run build` used to catch it). In
// src/shared, a relative import must be `import type` / `export type`, which leaves the build.
// tests/unit/sharedImportLint.test.ts lints samples in tests/lint-fixtures/shared-imports.
// One exception, in src/shared/ipc.ts only (IPC_CONTRACT_IMPORTS): it imports the generated
// feature contracts (scripts/ipc-registry.mjs) without an extension, which Turbopack does
// resolve. Anywhere else that import would be a cycle with the generated file. (esquery's regex
// can't hold a '/', hence \x2F.)
const SHARED_IMPORT_MESSAGE =
  'In src/shared, import from another relative file with `import type` only: the renderer build (Next/Turbopack) cannot resolve relative value imports here.';
const SHARED_VALUE_IMPORT = "ImportDeclaration[importKind!='type'][source.value=/^\\./]";
const NO_SHARED_VALUE_IMPORTS = [
  SHARED_VALUE_IMPORT,
  "ExportNamedDeclaration[exportKind!='type'][source.value=/^\\./]",
  "ExportAllDeclaration[exportKind!='type'][source.value=/^\\./]",
  'ImportExpression[source.value=/^\\./]',
].map((selector) => ({ selector, message: SHARED_IMPORT_MESSAGE }));
const SHARED_FILES = ['src/shared/**/*.ts', 'tests/lint-fixtures/shared-imports/**/*.ts'];
const IPC_CONTRACT_IMPORTS = NO_SHARED_VALUE_IMPORTS.map((rule) =>
  rule.selector === SHARED_VALUE_IMPORT
    ? {
        ...rule,
        selector:
          "ImportDeclaration[importKind!='type'][source.value=/^\\.(?!\\.\\x2Fgenerated\\x2FipcContracts$)/]",
      }
    : rule,
);

// The notes folder is read-only to the app (architecture "On disk"). In src/main/notes only
// readOnlyFs.ts may import node:fs, and only read-only names; every file there may open only
// with READ_FLAGS (O_RDONLY | O_NOFOLLOW | O_NONBLOCK), and may not call write-capable methods
// (a FileHandle's write, say), load modules dynamically or spawn processes.
// tests/unit/notesWriteLint.test.ts lints bypass samples in tests/lint-fixtures/notes-write.
const NOTES_MESSAGE =
  'The notes folder is read-only: reach the disk only through src/main/notes/readOnlyFs.ts.';
const FS_MODULES = ['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'original-fs'];
const NO_PROCESS_SPAWN = [
  'node:child_process',
  'child_process',
  'worker_threads',
  'node:worker_threads',
].map((name) => ({ name, message: NOTES_MESSAGE }));
const NOTES_IMPORTS = [
  ...FS_MODULES.map((name) => ({ name, message: NOTES_MESSAGE })),
  ...NO_PROCESS_SPAWN,
  ...NO_STDIO_IMPORTS,
  NO_IPC_MAIN_IMPORT,
];
/** readOnlyFs.ts: these names from these modules, and nothing else from fs. */
const NOTES_OPENER_IMPORTS = [
  {
    name: 'node:fs',
    allowImportNames: ['constants', 'watch', 'BigIntStats'],
    message: NOTES_MESSAGE,
  },
  {
    name: 'node:fs/promises',
    allowImportNames: ['open', 'opendir', 'realpath', 'stat', 'FileHandle'],
    message: NOTES_MESSAGE,
  },
  ...['fs', 'fs/promises', 'original-fs'].map((name) => ({ name, message: NOTES_MESSAGE })),
  ...NO_PROCESS_SPAWN,
  ...NO_STDIO_IMPORTS,
  NO_IPC_MAIN_IMPORT,
];
const NOTES_SYNTAX = [
  "CallExpression[callee.name='open']:not([arguments.length=2][arguments.1.name='READ_FLAGS'])",
  "CallExpression[callee.property.name='open']",
  "MemberExpression[object.name='constants']:not([property.name=/^O_(RDONLY|NOFOLLOW|NONBLOCK)$/])",
  "VariableDeclarator[id.name='READ_FLAGS'] MemberExpression[object.name='constants']:not([property.name=/^O_(RDONLY|NOFOLLOW|NONBLOCK)$/])",
  'CallExpression[callee.property.name=/^(write|writev|writeFile|appendFile|truncate|chmod|chown|utimes|createWriteStream|sync|datasync|rename|unlink|rm|rmdir|mkdir|copyFile|symlink|link|cp)(Sync)?$/]',
  'CallExpression[callee.name=/^(write|writev|writeFile|appendFile|truncate|ftruncate|chmod|fchmod|chown|utimes|futimes|createWriteStream|rename|unlink|rm|rmdir|mkdir|copyFile|symlink|link|cp|openSync|open)Sync$/]',
  'Literal[value=/^(w|wx|w\\+|wx\\+|a|ax|a\\+|ax\\+|as|as\\+|r\\+|rs\\+)$/]',
  'ImportExpression',
  "CallExpression[callee.name='require']",
  'MemberExpression[property.name=/^(binding|_linkedBinding|dlopen)$/]',
].map((selector) => ({ selector, message: NOTES_MESSAGE }));
/** Outside readOnlyFs.ts, a FileHandle (which can chmod, chown and utimes) is never named. */
const NO_FILE_HANDLE = {
  selector: "Identifier[name='FileHandle']",
  message: `${NOTES_MESSAGE} Use its ReadOnlyFile, not a FileHandle.`,
};
const NOTES_FILES = ['src/main/notes/**/*.ts', 'tests/lint-fixtures/notes-write/**/*.ts'];
const NOTES_OPENER = [
  'src/main/notes/readOnlyFs.ts',
  'tests/lint-fixtures/notes-write/opener/**/*.ts',
];

// Playwright launches Electron with --no-sandbox on Linux unless told otherwise, which would test
// an app whose renderers run unsandboxed (main.ts calls app.enableSandbox()). In tests/e2e every
// launch is `electron.launch({ chromiumSandbox: true, ... })`: an object literal with that exact
// property directly on it and no spread that could override it. Playwright's _electron is reached
// only through a named import called electron: no namespace import, dynamic import or require of
// @playwright/test, and no `._electron` member. tests/unit/e2eSandboxLint.test.ts lints samples in
// tests/lint-fixtures/e2e-sandbox.
const E2E_SANDBOX_MESSAGE =
  'Launch the app with electron.launch({ chromiumSandbox: true, ... }) and a named `_electron as electron` import: without it Playwright turns the sandbox off on Linux.';
const E2E_LAUNCH = "CallExpression[callee.object.name='electron'][callee.property.name='launch']";
const E2E_SANDBOX_SYNTAX = [
  `${E2E_LAUNCH}:not([arguments.0.type='ObjectExpression'])`,
  `${E2E_LAUNCH} > ObjectExpression:not(:has(> Property[key.name='chromiumSandbox'][value.value=true]))`,
  `${E2E_LAUNCH} > ObjectExpression > SpreadElement`,
  "ImportSpecifier[imported.name='_electron'][local.name!='electron']",
  "ImportDeclaration[source.value='@playwright/test'] > ImportNamespaceSpecifier",
  "ImportDeclaration[source.value='@playwright/test'] > ImportDefaultSpecifier",
  'ImportExpression',
  "CallExpression[callee.name='require'][arguments.0.value='@playwright/test']",
  "MemberExpression[property.name='_electron']",
  "MemberExpression[property.value='_electron']",
  "Identifier[name='electron']:not(ImportSpecifier > .local, MemberExpression[computed=false][property.name='launch'] > .object)",
].map((selector) => ({ selector, message: E2E_SANDBOX_MESSAGE }));

// window.apoco's pins (ipc-05) all run from tests/unit/preloadSurface.test.ts, so a .only in a pin,
// the pin harness or that file would quietly drop every other feature's pin in a local run (vitest
// refuses .only only when CI is set). tests/unit/pinOnlyLint.test.ts lints samples in
// tests/lint-fixtures/pin-only.
const PIN_FILES = [
  'tests/unit/*.pin.ts',
  'tests/unit/helpers/preloadPin.ts',
  'tests/unit/preloadSurface.test.ts',
  'tests/lint-fixtures/pin-only/**/*.ts',
];
// Any `.only`: on describe, it, test or suite, chained (describe.concurrent.only), aliased
// (const t = it; t.only), computed (it['only']) or destructured (const { only } = it).
const NO_ONLY = [
  "MemberExpression[property.name='only']",
  "MemberExpression[property.value='only']",
  "ObjectPattern > Property[key.name='only']",
].map((selector) => ({
  selector,
  message: 'No .only where window.apoco is pinned: it would skip every other pin outside CI.',
}));

/** What every file is refused, unless a later block below replaces it for some files. */
const DEFAULT_SYNTAX = [NO_PROCESS_ENV, NO_KEY_REVEAL, ...NO_RAW_IPC, ...NO_RAW_OUTPUT_SYNTAX];

const E2E_FILES = ['tests/e2e/**/*.ts', 'tests/lint-fixtures/e2e-sandbox/**/*.ts'];

export default tseslint.config(
  {
    ignores: [
      'node_modules/',
      'dist/',
      'renderer/.next/',
      'renderer/out/',
      'renderer/next-env.d.ts',
      // IPC feature registries, generated by scripts/ipc-registry.mjs and git-ignored.
      'src/generated/',
      'prototype/',
      // Agent worktrees live here (git-ignored); each one is linted from its own root.
      '.claude/',
      // Linted on purpose by tests/unit/logLint.test.ts and tests/unit/ipcLint.test.ts, where
      // every one must fail.
      'tests/lint-fixtures/',
      'architecture/',
      'test-results/',
      'playwright-report/',
      '*.config.mjs',
      'vitest.config.mts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  security.configs.recommended,
  comments.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@eslint-community/eslint-comments/require-description': 'error',
      '@eslint-community/eslint-comments/no-unlimited-disable': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': [
        'error',
        { 'ts-expect-error': 'allow-with-description' },
      ],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: false }],
      'no-restricted-syntax': ['error', ...DEFAULT_SYNTAX],
      'no-restricted-imports': ['error', { paths: [NO_IPC_MAIN_IMPORT] }],
    },
  },
  {
    files: ['src/shared/env.ts', 'src/main/boot.ts', 'src/main/cli/**'],
    rules: {
      'no-restricted-syntax': ['error', NO_KEY_REVEAL, ...NO_RAW_IPC, ...NO_RAW_OUTPUT_SYNTAX],
    },
  },
  {
    files: E2E_FILES,
    rules: {
      'no-restricted-syntax': [
        'error',
        NO_KEY_REVEAL,
        ...NO_RAW_IPC,
        ...NO_RAW_OUTPUT_SYNTAX,
        ...E2E_SANDBOX_SYNTAX,
      ],
    },
  },
  {
    files: ['src/main/key/**', 'tests/unit/apiKey.test.ts'],
    rules: {
      'no-restricted-syntax': ['error', NO_PROCESS_ENV, ...NO_RAW_IPC, ...NO_RAW_OUTPUT_SYNTAX],
    },
  },
  {
    files: ['renderer/**/*.tsx', 'renderer/**/*.ts'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: reactHooks.configs.recommended.rules,
  },
  {
    // The AudioWorklet runs as plain JS on the audio thread, outside the TypeScript project.
    files: ['renderer/public/**/*.js'],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      sourceType: 'script',
      globals: { ...globals.audioWorklet },
      parserOptions: { projectService: false },
    },
  },
  {
    files: ['src/main/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: [NO_CHILD_PROCESS, NO_IPC_MAIN_IMPORT] }],
    },
  },
  {
    files: LOGGED_FILES,
    ignores: ['src/main/log/logger.ts'],
    rules: {
      'no-console': 'error',
      'no-restricted-globals': ['error', NO_CONSOLE_GLOBAL],
      'no-restricted-properties': ['error', NO_CONSOLE_PROPERTY, ...NO_STDIO_PROPERTIES],
      'no-restricted-imports': [
        'error',
        { paths: [NO_CHILD_PROCESS, ...NO_STDIO_IMPORTS, NO_IPC_MAIN_IMPORT] },
      ],
    },
  },
  {
    // The one place ipcMain may be imported, to hand it to registerIpc and the surface check;
    // the syntax rules above still forbid using it any other way here.
    files: ['src/main/ipcMainWiring.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: [NO_CHILD_PROCESS, ...NO_STDIO_IMPORTS] }],
    },
  },
  {
    // The CLIs print their results to stdout; they still may not use console.
    files: ['src/main/cli/**/*.ts'],
    rules: { 'no-restricted-properties': ['error', NO_CONSOLE_PROPERTY] },
  },
  {
    files: SHARED_FILES,
    ignores: ['src/shared/env.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        NO_PROCESS_ENV,
        NO_KEY_REVEAL,
        ...NO_RAW_IPC,
        ...NO_RAW_OUTPUT_SYNTAX,
        ...NO_SHARED_VALUE_IMPORTS,
      ],
    },
  },
  {
    // The one file that may value-import the generated feature contracts (see above).
    files: ['src/shared/ipc.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        NO_PROCESS_ENV,
        NO_KEY_REVEAL,
        ...NO_RAW_IPC,
        ...NO_RAW_OUTPUT_SYNTAX,
        ...IPC_CONTRACT_IMPORTS,
      ],
    },
  },
  {
    files: NOTES_FILES,
    rules: {
      'no-restricted-imports': ['error', { paths: NOTES_IMPORTS }],
      'no-restricted-syntax': [
        'error',
        NO_PROCESS_ENV,
        NO_KEY_REVEAL,
        ...NO_RAW_IPC,
        ...NO_RAW_OUTPUT_SYNTAX,
        ...NOTES_SYNTAX,
        NO_FILE_HANDLE,
      ],
    },
  },
  {
    files: NOTES_OPENER,
    rules: {
      'no-restricted-imports': ['error', { paths: NOTES_OPENER_IMPORTS }],
      // The one file that holds a FileHandle, privately, behind ReadOnlyFile.
      'no-restricted-syntax': [
        'error',
        NO_PROCESS_ENV,
        NO_KEY_REVEAL,
        ...NO_RAW_IPC,
        ...NO_RAW_OUTPUT_SYNTAX,
        ...NOTES_SYNTAX,
      ],
    },
  },
  {
    files: PIN_FILES,
    // Replaces the default list for these files, so it carries it too.
    rules: { 'no-restricted-syntax': ['error', ...DEFAULT_SYNTAX, ...NO_ONLY] },
  },
  {
    // env.ts is the one reader of process.env (see above); the import rule still holds there.
    files: ['src/shared/env.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        NO_KEY_REVEAL,
        ...NO_RAW_IPC,
        ...NO_RAW_OUTPUT_SYNTAX,
        ...NO_SHARED_VALUE_IMPORTS,
      ],
    },
  },
);
