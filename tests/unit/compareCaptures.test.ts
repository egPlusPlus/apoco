/* eslint-disable security/detect-non-literal-fs-filename -- every path is a fresh mkdtemp folder made by this test */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import type { StyleTable } from '../visual/diff.js';
import { compareCaptures } from '../visual/compareCaptures.js';
import type { CaptureIndex } from '../visual/recorder.js';

// Written from the css-01 entry and its review: the check fails on any computed-style or pixel
// difference, on any moment only one walk has (a control appeared, vanished or changed Tab
// order), and on any selector in head's CSS that matched nothing. These captures are written
// here in the shape the walk (tests/visual/walk) writes, so compareCaptures runs on its real input.

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Moment {
  id: string;
  deltaOf?: string;
  styles: StyleTable;
  /** A solid colour for the screenshot. */
  colour: string;
}

const STATE: StyleTable = {
  props: ['color', 'display'],
  elements: { body: ['rgb(0, 0, 0)', 'block'], 'body>div:0': ['rgb(0, 0, 0)', 'flex'] },
};

const stateMoment: Moment = { id: 's/light/state', styles: STATE, colour: '#ffffff' };
const hoverMoment: Moment = {
  id: 's/light/hover-0',
  deltaOf: 's/light/state',
  styles: { props: STATE.props, elements: { 'body>div:0': ['rgb(9, 9, 9)', 'flex'] } },
  colour: '#eeeeee',
};
const moments: Moment[] = [stateMoment, hoverMoment];

async function capture(
  walk: readonly Moment[],
  selectors = { all: ['.a', '.b:hover'], matched: ['.a', '.b:hover'] },
  /** To write one part of a capture made in parts: the folder so far (none yet for the first). */
  into?: { dir?: string; part: string },
): Promise<string> {
  const dir = into?.dir ?? mkdtempSync(join(tmpdir(), 'apoco-visual-test-'));
  if (into?.dir === undefined) made.push(dir);
  const prefix = into === undefined ? '' : `${into.part}-`;
  mkdirSync(join(dir, 'styles'), { recursive: true });
  mkdirSync(join(dir, 'shots'), { recursive: true });
  const index: CaptureIndex = { moments: [], selectors: selectors.all, matched: selectors.matched };
  for (const [i, m] of walk.entries()) {
    const styles = `styles/${prefix}${String(i)}.json`;
    const shot = `shots/${prefix}${String(i)}.png`;
    writeFileSync(join(dir, styles), JSON.stringify(m.styles));
    const png = await sharp({
      create: { width: 4, height: 3, channels: 4, background: m.colour },
    })
      .png()
      .toBuffer();
    writeFileSync(join(dir, shot), png);
    index.moments.push({
      id: m.id,
      ...(m.deltaOf === undefined ? {} : { deltaOf: m.deltaOf }),
      styles,
      shot,
    });
  }
  const name = into === undefined ? 'index.json' : `index.${into.part}.json`;
  writeFileSync(join(dir, name), JSON.stringify(index));
  return dir;
}

function reportDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'apoco-visual-report-'));
  made.push(dir);
  return dir;
}

describe('compareCaptures', () => {
  it('passes identical captures', async () => {
    const verdict = await compareCaptures({
      base: await capture(moments),
      head: await capture(moments),
      reportDir: reportDir(),
    });
    expect(verdict).toMatchObject({
      ok: true,
      unused: [],
      onlyBase: [],
      onlyHead: [],
      styleCount: 0,
      pixelCount: 0,
    });
  });

  it('fails when head lacks a moment base has', async () => {
    const verdict = await compareCaptures({
      base: await capture(moments),
      head: await capture(moments.slice(0, 1)),
      reportDir: reportDir(),
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.onlyBase).toEqual(['s/light/hover-0']);
    expect(verdict.onlyHead).toEqual([]);
    expect(verdict.report).toContain('only in base: s/light/hover-0');
  });

  it('fails when head has a moment base lacks', async () => {
    const extra: Moment = { ...hoverMoment, id: 's/light/hover-1' };
    const verdict = await compareCaptures({
      base: await capture(moments),
      head: await capture([...moments, extra]),
      reportDir: reportDir(),
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.onlyHead).toEqual(['s/light/hover-1']);
    expect(verdict.onlyBase).toEqual([]);
    expect(verdict.report).toContain('only in head: s/light/hover-1');
  });

  it('fails on one property of one element in a hover moment', async () => {
    const changed: Moment[] = [
      stateMoment,
      {
        ...hoverMoment,
        styles: { props: STATE.props, elements: { 'body>div:0': ['rgb(9, 9, 9)', 'grid'] } },
      },
    ];
    const verdict = await compareCaptures({
      base: await capture(moments),
      head: await capture(changed),
      reportDir: reportDir(),
    });
    expect(verdict).toMatchObject({ ok: false, styleCount: 1, pixelCount: 0 });
    expect(verdict.report).toContain('body>div:0  display: flex → grid');
  });

  it('fails on a screenshot that differs', async () => {
    const changed: Moment[] = [{ ...stateMoment, colour: '#fffffe' }, hoverMoment];
    const verdict = await compareCaptures({
      base: await capture(moments),
      head: await capture(changed),
      reportDir: reportDir(),
    });
    expect(verdict).toMatchObject({ ok: false, styleCount: 0, pixelCount: 1 });
    expect(verdict.report).toContain('s/light/state: 12 pixels differ');
  });

  it('fails on a selector in head that matched nothing, with or without a base', async () => {
    const selectors = { all: ['.a', '.b:hover'], matched: ['.a'] };
    for (const base of [await capture(moments), undefined]) {
      const verdict = await compareCaptures({
        base,
        head: await capture(moments, selectors),
        reportDir: reportDir(),
      });
      expect(verdict.ok).toBe(false);
      expect(verdict.unused).toEqual(['.b:hover']);
    }
  });

  // The walk is captured in parts (tests/visual/walk), each writing its own index into the
  // same folder.
  describe('a capture made in parts', () => {
    const other: Moment = { id: 't/light/state', styles: STATE, colour: '#dddddd' };

    it("reads as one: every part's moments, and a selector any part matched is used", async () => {
      const inParts = async () => {
        const dir = await capture(
          moments,
          { all: ['.a', '.b:hover'], matched: ['.a'] },
          { part: 'one' },
        );
        return capture(
          [other],
          { all: ['.a', '.b:hover'], matched: ['.b:hover'] },
          { dir, part: 'two' },
        );
      };
      const verdict = await compareCaptures({
        base: await inParts(),
        head: await inParts(),
        reportDir: reportDir(),
      });
      expect(verdict).toMatchObject({ ok: true, unused: [], styleCount: 0, pixelCount: 0 });
      expect(verdict.report).toContain('Compared 3 moments (3 in base).');
    });

    it('fails when head lacks a part base has', async () => {
      const base = await capture(moments, undefined, { part: 'one' });
      await capture([other], undefined, { dir: base, part: 'two' });
      const verdict = await compareCaptures({
        base,
        head: await capture(moments, undefined, { part: 'one' }),
        reportDir: reportDir(),
      });
      expect(verdict.ok).toBe(false);
      expect(verdict.onlyBase).toEqual(['t/light/state']);
    });

    it('refuses two parts that captured the same moment', async () => {
      const dir = await capture(moments, undefined, { part: 'one' });
      await capture(moments, undefined, { dir, part: 'two' });
      await expect(
        compareCaptures({ base: undefined, head: dir, reportDir: reportDir() }),
      ).rejects.toThrow('s/light/state');
    });

    it('refuses a folder with no capture in it', async () => {
      await expect(
        compareCaptures({ base: undefined, head: reportDir(), reportDir: reportDir() }),
      ).rejects.toThrow('No capture index');
    });
  });

  it('with only part of the walk captured, reports no unused selectors and says so', async () => {
    const some = { all: ['.a', '.never'], matched: ['.a'] };
    const verdict = await compareCaptures({
      base: await capture(moments, some),
      head: await capture(moments, some),
      reportDir: reportDir(),
      partial: true,
    });
    expect(verdict).toMatchObject({ ok: true, unused: [] });
    expect(verdict.report).toContain('Selectors not checked');
  });

  it('with only part of the walk captured, still fails on a difference', async () => {
    const changed: Moment = { ...hoverMoment, colour: '#123456' };
    const verdict = await compareCaptures({
      base: await capture(moments),
      head: await capture([stateMoment, changed]),
      reportDir: reportDir(),
      partial: true,
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.pixelCount).toBe(1);
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
