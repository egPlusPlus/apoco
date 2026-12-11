import { ESLint } from 'eslint';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Agent worktrees are checked out under .claude/worktrees/ (git-ignored). Linting the main
// checkout must not walk into them: their files come and go while another agent works, and
// eslint fails on a file that vanishes between listing and reading it (bug-025).

const ROOT = join(__dirname, '..', '..');

describe('eslint ignores agent worktrees', () => {
  it('ignores files under .claude/', async () => {
    const eslint = new ESLint({ cwd: ROOT });
    expect(await eslint.isPathIgnored(join(ROOT, '.claude', 'worktrees', 'x', 'src', 'a.ts'))).toBe(
      true,
    );
  });

  it('still lints the repo’s own sources', async () => {
    const eslint = new ESLint({ cwd: ROOT });
    expect(await eslint.isPathIgnored(join(ROOT, 'src', 'main', 'main.ts'))).toBe(false);
  });
});
