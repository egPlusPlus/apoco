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

export default tseslint.config(
  {
    ignores: [
      'node_modules/',
      'dist/',
      'renderer/.next/',
      'renderer/out/',
      'renderer/next-env.d.ts',
      'prototype/',
      // Linted on purpose by tests/unit/logLint.test.ts, where every one must fail.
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
      'no-restricted-syntax': ['error', NO_PROCESS_ENV, NO_KEY_REVEAL, ...NO_RAW_OUTPUT_SYNTAX],
    },
  },
  {
    files: ['src/shared/env.ts', 'src/main/boot.ts', 'src/main/cli/**', 'tests/e2e/**'],
    rules: { 'no-restricted-syntax': ['error', NO_KEY_REVEAL, ...NO_RAW_OUTPUT_SYNTAX] },
  },
  {
    files: ['src/main/key/**', 'tests/unit/apiKey.test.ts'],
    rules: { 'no-restricted-syntax': ['error', NO_PROCESS_ENV, ...NO_RAW_OUTPUT_SYNTAX] },
  },
  {
    files: ['renderer/**/*.tsx', 'renderer/**/*.ts'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: reactHooks.configs.recommended.rules,
  },
  {
    files: ['src/main/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { paths: [NO_CHILD_PROCESS] }] },
  },
  {
    files: LOGGED_FILES,
    ignores: ['src/main/log/logger.ts'],
    rules: {
      'no-console': 'error',
      'no-restricted-globals': ['error', NO_CONSOLE_GLOBAL],
      'no-restricted-properties': ['error', NO_CONSOLE_PROPERTY, ...NO_STDIO_PROPERTIES],
      'no-restricted-imports': ['error', { paths: [NO_CHILD_PROCESS, ...NO_STDIO_IMPORTS] }],
    },
  },
  {
    // The CLIs print their results to stdout; they still may not use console.
    files: ['src/main/cli/**/*.ts'],
    rules: { 'no-restricted-properties': ['error', NO_CONSOLE_PROPERTY] },
  },
);
