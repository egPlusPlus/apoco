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
const NO_CHILD_PROCESS = {
  name: 'child_process',
  message: 'Use node:child_process execFile with fixed args.',
};

export default tseslint.config(
  {
    ignores: [
      'node_modules/',
      'dist/',
      'renderer/.next/',
      'renderer/out/',
      'renderer/next-env.d.ts',
      'prototype/',
      // Linted on purpose by tests/unit/ipcLint.test.ts, where every one must fail.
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
      'no-restricted-syntax': ['error', NO_PROCESS_ENV, NO_KEY_REVEAL, ...NO_RAW_IPC],
      'no-restricted-imports': ['error', { paths: [NO_IPC_MAIN_IMPORT] }],
    },
  },
  {
    files: ['src/shared/env.ts', 'src/main/boot.ts', 'src/main/cli/**', 'tests/e2e/**'],
    rules: { 'no-restricted-syntax': ['error', NO_KEY_REVEAL, ...NO_RAW_IPC] },
  },
  {
    files: ['src/main/key/**', 'tests/unit/apiKey.test.ts'],
    rules: { 'no-restricted-syntax': ['error', NO_PROCESS_ENV, ...NO_RAW_IPC] },
  },
  {
    files: ['renderer/**/*.tsx', 'renderer/**/*.ts'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: reactHooks.configs.recommended.rules,
  },
  {
    files: ['src/main/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: [NO_CHILD_PROCESS, NO_IPC_MAIN_IMPORT] }],
    },
  },
  {
    // The one place ipcMain may be imported, to hand it to registerIpc; the syntax rules above
    // still forbid using it any other way here.
    files: ['src/main/ipcMainWiring.ts'],
    rules: { 'no-restricted-imports': ['error', { paths: [NO_CHILD_PROCESS] }] },
  },
);
