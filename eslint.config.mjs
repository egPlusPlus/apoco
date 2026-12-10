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

// Main-process output goes through the logger, which redacts keys; console and raw stdio skip it.
const NO_RAW_STDIO = [
  { object: 'process', property: 'stdout', message: 'Log through src/main/log/logger.ts.' },
  { object: 'process', property: 'stderr', message: 'Log through src/main/log/logger.ts.' },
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
      'no-restricted-syntax': ['error', NO_PROCESS_ENV, NO_KEY_REVEAL],
    },
  },
  {
    files: ['src/shared/env.ts', 'src/main/boot.ts', 'src/main/cli/**', 'tests/e2e/**'],
    rules: { 'no-restricted-syntax': ['error', NO_KEY_REVEAL] },
  },
  {
    files: ['src/main/key/**', 'tests/unit/apiKey.test.ts'],
    rules: { 'no-restricted-syntax': ['error', NO_PROCESS_ENV] },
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
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'child_process', message: 'Use node:child_process execFile with fixed args.' },
          ],
        },
      ],
    },
  },
  {
    files: ['src/main/**/*.ts'],
    ignores: ['src/main/log/logger.ts'],
    rules: { 'no-console': 'error' },
  },
  {
    files: ['src/main/**/*.ts'],
    ignores: ['src/main/log/logger.ts', 'src/main/cli/**'],
    rules: { 'no-restricted-properties': ['error', ...NO_RAW_STDIO] },
  },
);
