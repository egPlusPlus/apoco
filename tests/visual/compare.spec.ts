import { expect, test } from '@playwright/test';
import { z } from 'zod';
import { compareCaptures } from './compareCaptures';

// Written from the css-01 entry: compares two captures from the walk (APOCO_VISUAL_BASE,
// the base build; APOCO_VISUAL_HEAD, the tree being checked) and fails on any computed-style or
// pixel difference in any moment, any moment only one walk has, and any selector in head's CSS
// that matched nothing. Without APOCO_VISUAL_BASE only the selectors are checked
// (--capture-only), and with APOCO_VISUAL_PARTIAL=1 (--part) the selectors aren't checked at
// all. The report and differing screenshots go to APOCO_VISUAL_REPORT.

const Env = z.object({
  APOCO_VISUAL_BASE: z.string().startsWith('/').optional(),
  APOCO_VISUAL_HEAD: z.string().startsWith('/'),
  APOCO_VISUAL_REPORT: z.string().startsWith('/'),
  APOCO_VISUAL_PARTIAL: z.enum(['', '1']).optional(),
});

test('head looks exactly like base, and uses every selector in its CSS', async () => {
  const env = Env.parse(process.env);
  const verdict = await compareCaptures({
    base: env.APOCO_VISUAL_BASE,
    head: env.APOCO_VISUAL_HEAD,
    reportDir: env.APOCO_VISUAL_REPORT,
    partial: env.APOCO_VISUAL_PARTIAL === '1',
  });
  expect(verdict.ok, verdict.report).toBe(true);
});
