/* eslint-disable security/detect-non-literal-fs-filename -- every path is under the capture and report folders the caller names */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  applyDelta,
  comparePixels,
  diffStyles,
  unusedSelectors,
  type PixelComparison,
  type StyleDifference,
  type StyleTable,
} from './diff';
import { CaptureIndex, StyleTableSchema } from './recorder';

/** What compareCaptures found. */
export interface Verdict {
  /** True only when every count below is zero. */
  readonly ok: boolean;
  readonly report: string;
  /** Selectors in head's CSS that matched no element in any moment. */
  readonly unused: readonly string[];
  /** Moments one walk has and the other lacks: a control appeared, vanished or moved in Tab order. */
  readonly onlyBase: readonly string[];
  readonly onlyHead: readonly string[];
  /** Computed-style differences (and moments whose focus or hover target differs). */
  readonly styleCount: number;
  /** Moments whose screenshots differ. */
  readonly pixelCount: number;
}

/** How many style differences the report lists in full; the count is always exact. */
const LISTED = 200;

/**
 * The capture in `dir` as one index: every index*.json there (one per part of the walk, in
 * name order), their moments in a row and their selectors pooled. A selector counts as
 * matched if any part matched it. Two parts must not name the same moment.
 */
function readIndex(dir: string): CaptureIndex {
  const files = readdirSync(dir)
    .filter((f) => f === 'index.json' || /^index\.[a-z0-9-]+\.json$/.test(f))
    .sort();
  if (files.length === 0) throw new Error(`No capture index in ${dir}.`);
  const moments: CaptureIndex['moments'] = [];
  const ids = new Set<string>();
  const selectors = new Set<string>();
  const matched = new Set<string>();
  for (const file of files) {
    const part = CaptureIndex.parse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
    for (const m of part.moments) {
      if (ids.has(m.id)) throw new Error(`Two parts of ${dir} captured ${m.id}.`);
      ids.add(m.id);
      moments.push(m);
    }
    for (const s of part.selectors) selectors.add(s);
    for (const s of part.matched) matched.add(s);
  }
  return { moments, selectors: [...selectors], matched: [...matched] };
}

/** Every moment's whole style table (deltas laid over their state), by moment id. */
function tables(dir: string, index: CaptureIndex): Map<string, StyleTable> {
  const read = (file: string) =>
    StyleTableSchema.parse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
  const out = new Map<string, StyleTable>();
  for (const m of index.moments) {
    const stored = read(m.styles);
    if (m.deltaOf === undefined) {
      out.set(m.id, stored);
      continue;
    }
    const state = out.get(m.deltaOf);
    if (state === undefined) throw new Error(`${m.id} is a delta of ${m.deltaOf}, not captured.`);
    out.set(m.id, applyDelta({ state, delta: stored }));
  }
  return out;
}

async function pixelsOf(file: string) {
  const { data, info } = await sharp(file)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8Array(data) };
}

function describePixels(c: Exclude<PixelComparison, { kind: 'same' }>): string {
  return c.kind === 'size'
    ? `screenshot size ${c.base} → ${c.head}`
    : `${String(c.count)} pixels differ, first at (${String(c.first.x)}, ${String(c.first.y)})`;
}

function describeStyle(d: StyleDifference): string {
  return `  ${d.element}  ${d.property}: ${d.base} → ${d.head}`;
}

/**
 * Compares two captures from the walk (tests/visual/walk): `base` (the base build; undefined
 * for --capture-only, which checks only head's selectors) and `head` (the tree being checked).
 * With `partial` (only some parts of the walk were captured, --part), unused selectors can't
 * be judged, so none are reported and the report says so.
 * Writes report.txt, and both screenshots of each moment that differs, to `reportDir`.
 * compare.spec.ts runs it in the container; tests/unit/compareCaptures.test.ts runs it on small
 * captures made in the test.
 */
export async function compareCaptures(args: {
  base: string | undefined;
  head: string;
  reportDir: string;
  partial?: boolean;
}): Promise<Verdict> {
  mkdirSync(args.reportDir, { recursive: true });
  const head = readIndex(args.head);
  const lines: string[] = [];

  const unused =
    args.partial === true
      ? []
      : unusedSelectors({ all: head.selectors, matched: new Set(head.matched) });
  if (unused.length > 0) {
    lines.push(`${String(unused.length)} selector(s) in the built CSS matched no element:`);
    for (const s of unused) lines.push(`  ${s}`);
    lines.push('');
  }

  let styleCount = 0;
  let pixelCount = 0;
  let onlyBase: string[] = [];
  let onlyHead: string[] = [];
  if (args.base !== undefined) {
    const base = readIndex(args.base);
    const baseIds = new Set(base.moments.map((m) => m.id));
    const headIds = new Set(head.moments.map((m) => m.id));
    onlyBase = [...baseIds].filter((id) => !headIds.has(id));
    onlyHead = [...headIds].filter((id) => !baseIds.has(id));
    if (onlyBase.length > 0 || onlyHead.length > 0) {
      lines.push('The walks differ (a control appeared, vanished or changed Tab order):');
      for (const id of onlyBase) lines.push(`  only in base: ${id}`);
      for (const id of onlyHead) lines.push(`  only in head: ${id}`);
      lines.push('');
    }
    const baseTables = tables(args.base, base);
    const headTables = tables(args.head, head);
    const baseById = new Map(base.moments.map((m) => [m.id, m]));
    const styleLines: string[] = [];
    const pixelLines: string[] = [];
    for (const h of head.moments) {
      const b = baseById.get(h.id);
      const bTable = baseTables.get(h.id);
      const hTable = headTables.get(h.id);
      if (b === undefined || bTable === undefined || hTable === undefined) continue;
      if (b.target !== h.target) {
        styleLines.push(
          `${h.id}: targets ${String(b.target)} in base, ${String(h.target)} in head`,
        );
        styleCount += 1;
      }
      const differences = diffStyles({ moment: h.id, base: bTable, head: hTable });
      if (differences.length > 0) {
        styleLines.push(`${h.id}${h.target === undefined ? '' : ` (${h.target})`}:`);
        for (const d of differences) {
          if (styleCount < LISTED) styleLines.push(describeStyle(d));
          styleCount += 1;
        }
      }
      const baseShot = join(args.base, b.shot);
      const headShot = join(args.head, h.shot);
      if (readFileSync(baseShot).equals(readFileSync(headShot))) continue;
      const pixels = comparePixels({
        base: await pixelsOf(baseShot),
        head: await pixelsOf(headShot),
      });
      if (pixels.kind === 'same') continue;
      pixelCount += 1;
      const stem = h.id.replaceAll('/', '__');
      copyFileSync(baseShot, join(args.reportDir, `${stem}.base.png`));
      copyFileSync(headShot, join(args.reportDir, `${stem}.head.png`));
      pixelLines.push(`  ${h.id}: ${describePixels(pixels)} (${stem}.base.png / .head.png)`);
    }
    if (styleCount > 0) {
      lines.push(`${String(styleCount)} computed-style difference(s):`);
      lines.push(...styleLines);
      if (styleCount > LISTED) lines.push(`  … and ${String(styleCount - LISTED)} more`);
      lines.push('');
    }
    if (pixelCount > 0) {
      lines.push(`${String(pixelCount)} screenshot(s) differ:`);
      lines.push(...pixelLines);
      lines.push('');
    }
    lines.push(
      `Compared ${String(head.moments.length)} moments (${String(base.moments.length)} in base).`,
    );
  } else {
    lines.push(`Captured ${String(head.moments.length)} moments; no base to compare with.`);
  }
  lines.push(
    args.partial === true
      ? 'Selectors not checked: only part of the walk was captured.'
      : `Selectors: ${String(head.selectors.length)}, unused: ${String(unused.length)}.`,
  );

  const report = lines.join('\n');
  writeFileSync(join(args.reportDir, 'report.txt'), `${report}\n`);
  const ok =
    unused.length === 0 &&
    onlyBase.length === 0 &&
    onlyHead.length === 0 &&
    styleCount === 0 &&
    pixelCount === 0;
  return { ok, report, unused, onlyBase, onlyHead, styleCount, pixelCount };
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
