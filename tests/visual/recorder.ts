/* eslint-disable security/detect-non-literal-fs-filename -- every path is under the capture folder the run names */
import type { Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';
import {
  matchableSelector,
  splitSelectorList,
  styleDelta,
  VisualCaptureError,
  type StyleTable,
} from './diff';

/**
 * Records one build's walk through the app for scripts/check-no-visual-change. Each `state()`
 * is captured in every MODE: the state as it is, then each control focused by keyboard (Tab from
 * the top), then each control hovered. A moment is a screenshot plus every element's computed
 * style; focus and hover moments store only the elements that changed (styleDelta). Every
 * moment also records which of the built CSS's selectors match an element right then.
 */

/** The colour schemes and motion settings every state is captured in. */
export const MODES = [
  { name: 'light', media: { colorScheme: 'light', reducedMotion: 'no-preference' } },
  { name: 'dark', media: { colorScheme: 'dark', reducedMotion: 'no-preference' } },
  { name: 'reduced-motion', media: { colorScheme: 'light', reducedMotion: 'reduce' } },
] as const;

/** The window size both builds are captured at. */
export const VIEWPORT = { width: 1200, height: 860 };

/** How far past a focused or hovered control its screenshot reaches (focus rings, shadows). */
const CLIP_MARGIN = 12;
/** How many times a screenshot is retaken while two in a row still differ. */
const MAX_SHOTS = 5;
/** More Tab stops than any screen has; past this, focus is assumed to cycle. */
const MAX_TAB_STOPS = 80;

/** What capture.spec.ts writes and compare.spec.ts reads: index.json in the capture folder. */
export const CaptureIndex = z.object({
  moments: z.array(
    z.object({
      id: z.string(),
      /** The state moment this one's styles are a delta from; absent for a state moment. */
      deltaOf: z.string().optional(),
      /** What was focused or hovered, as an element key. */
      target: z.string().optional(),
      styles: z.string(),
      shot: z.string(),
    }),
  ),
  /** Every selector in the built CSS, in stylesheet order, one per comma-separated part. */
  selectors: z.array(z.string()),
  /** The selectors that matched an element in some moment. */
  matched: z.array(z.string()),
});
export type CaptureIndex = z.infer<typeof CaptureIndex>;

export const StyleTableSchema = z.object({
  props: z.array(z.string()),
  elements: z.record(z.string(), z.array(z.string())),
});

const Box = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });
type Box = z.infer<typeof Box>;
const Target = z.object({ key: z.string(), box: Box });
type Target = z.infer<typeof Target>;

/**
 * The in-page half, as source: this project's e2e types have no DOM, so page code is a string
 * (as in tests/e2e/attach.spec.ts). `visual` is an object of functions; each evaluate builds it
 * again, so a reload never leaves it stale.
 *
 * An element's key is its path from <body> by tag and position among its element siblings,
 * leaving out the elements a build adds for itself (script, link, style, template, noscript),
 * whose number can change with how a build splits its chunks. Class names never appear in a
 * key, so moving a rule into a CSS module renames nothing.
 */
const PROBE = String.raw`(() => {
  const SKIP = new Set(['SCRIPT', 'LINK', 'STYLE', 'TEMPLATE', 'NOSCRIPT']);
  const kept = (el) => Array.from(el.children).filter((c) => !SKIP.has(c.tagName));
  const keyOf = (el) => {
    if (el === document.documentElement) return 'html';
    const parts = [];
    let node = el;
    while (node && node !== document.body) {
      const parent = node.parentElement;
      if (!parent) return null;
      parts.unshift(node.tagName.toLowerCase() + ':' + kept(parent).indexOf(node));
      node = parent;
    }
    return node === document.body ? ['body', ...parts].join('>') : null;
  };
  const boxOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const props = () =>
    Array.from(getComputedStyle(document.documentElement))
      .filter((p) => !p.startsWith('--'))
      .sort();
  return {
    styles() {
      const names = props();
      const elements = {};
      const read = (el, pseudo, key) => {
        const cs = getComputedStyle(el, pseudo);
        elements[key] = names.map((p) => cs.getPropertyValue(p));
        return cs;
      };
      const walk = (el, key) => {
        const cs = read(el, null, key);
        for (const pseudo of ['::before', '::after']) {
          const content = getComputedStyle(el, pseudo).getPropertyValue('content');
          if (content !== 'none' && content !== 'normal') read(el, pseudo, key + pseudo);
        }
        if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && el.hasAttribute('placeholder')) {
          read(el, '::placeholder', key + '::placeholder');
        }
        if (cs.getPropertyValue('display') === 'list-item') read(el, '::marker', key + '::marker');
        kept(el).forEach((child, i) => walk(child, key + '>' + child.tagName.toLowerCase() + ':' + i));
      };
      read(document.documentElement, null, 'html');
      walk(document.body, 'body');
      return { props: names, elements };
    },
    selectors() {
      const out = [];
      const visit = (rules) => {
        for (const rule of Array.from(rules)) {
          if (rule instanceof CSSStyleRule) {
            out.push(rule.selectorText);
            if (rule.cssRules && rule.cssRules.length > 0) out.push('(nested rules in ' + rule.selectorText + ')');
          } else if (rule instanceof CSSKeyframesRule || rule instanceof CSSFontFaceRule) {
            // Not selectors.
          } else if (rule instanceof CSSImportRule) {
            if (rule.styleSheet) visit(rule.styleSheet.cssRules);
          } else if ('cssRules' in rule) {
            visit(rule.cssRules);
          }
        }
      };
      for (const sheet of Array.from(document.styleSheets)) visit(sheet.cssRules);
      return out;
    },
    matches(selectors) {
      return selectors.map((s) => {
        try {
          return document.querySelector(s) !== null;
        } catch {
          return null;
        }
      });
    },
    active() {
      const el = document.activeElement;
      if (!el || el === document.body || el === document.documentElement) return null;
      const key = keyOf(el);
      return key === null ? null : { key, box: boxOf(el) };
    },
    blur() {
      const el = document.activeElement;
      if (el && typeof el.blur === 'function') el.blur();
    },
    async hovering(x, y) {
      // Chromium applies :hover on a later frame than the pointer move, sometimes several later.
      // Wait until the element under the pointer matches it, so nothing is read before then.
      const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
      for (let round = 0; round < 120; round += 1) {
        const el = document.elementFromPoint(x, y);
        if (el === null || el.matches(':hover')) return null;
        await frame();
      }
      throw new Error('The element under the pointer never matched :hover.');
    },
    stillHovering(x, y) {
      const el = document.elementFromPoint(x, y);
      return el !== null && el.matches(':hover');
    },
    targets() {
      const CONTROLS =
        'button, a[href], input:not([type="hidden"]), textarea, select, label, summary, ' +
        '[role="switch"], [role="checkbox"], [tabindex]:not([tabindex="-1"])';
      const out = [];
      for (const el of Array.from(document.querySelectorAll(CONTROLS))) {
        const box = boxOf(el);
        const cx = box.x + box.width / 2;
        const cy = box.y + box.height / 2;
        if (box.width <= 0 || box.height <= 0) continue;
        if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) continue;
        const key = keyOf(el);
        if (key !== null) out.push({ key, box });
      }
      return out;
    },
    async settle() {
      // Hover and focus take effect on the next frame, and may start transitions then. So:
      // wait two frames, jump every running transition and animation to its end (an endless
      // one is cancelled), as the screenshot's animations: 'disabled' does, and repeat until
      // nothing is running. Styles are then read at rest, never part-way through a transition.
      await document.fonts.ready;
      const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
      for (let round = 0; round < 10; round += 1) {
        await frame();
        await frame();
        const running = document.getAnimations().filter((a) => a.playState !== 'finished');
        if (running.length === 0) return null;
        for (const animation of running) {
          const timing = animation.effect ? animation.effect.getComputedTiming() : undefined;
          if (timing && timing.iterations === Infinity) animation.cancel();
          else animation.finish();
        }
      }
      throw new Error('Animations kept starting for 10 rounds of settling.');
    },
  };
})()`;

/** Runs `visual.<call>` in the page and parses what comes back. */
async function probe<T>(page: Page, call: string, schema: z.ZodType<T>): Promise<T> {
  return schema.parse(await page.evaluate(`${PROBE}.${call}`));
}

export class Recorder {
  private readonly moments: CaptureIndex['moments'] = [];
  private readonly selectors: string[] = [];
  private readonly matched = new Set<string>();
  private readonly ids = new Set<string>();

  private current: Page | undefined;

  constructor(private readonly dir: string) {
    mkdirSync(join(dir, 'styles'), { recursive: true });
    mkdirSync(join(dir, 'shots'), { recursive: true });
  }

  /** The window the next states are captured from (each scenario launches its own app). */
  usePage(page: Page): void {
    this.current = page;
  }

  private get page(): Page {
    if (this.current === undefined) throw new VisualCaptureError('No page to capture yet.');
    return this.current;
  }

  /**
   * Captures the state the app is in now, in every MODE, with every focus and hover; with
   * `still`, only the state itself, for a state that focus or a pointer move would end.
   */
  async state(name: string, options: { still?: boolean } = {}): Promise<void> {
    await this.page.setViewportSize(VIEWPORT);
    await this.readSelectors();
    for (const mode of MODES) {
      await this.page.emulateMedia(mode.media);
      const prefix = `${name}/${mode.name}`;
      const stateId = `${prefix}/state`;
      const state = await this.moment({ id: stateId });
      if (options.still === true) continue;
      await this.focusEach({ prefix, stateId, state });
      await this.hoverEach({ prefix, stateId, state });
      await this.page.mouse.move(0, 0);
    }
    await this.page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  }

  /** Writes index.json: call once, after the last state. */
  finish(): void {
    const index: CaptureIndex = {
      moments: this.moments,
      selectors: [...new Set(this.selectors)],
      matched: [...this.matched],
    };
    writeFileSync(join(this.dir, 'index.json'), JSON.stringify(index));
  }

  private async focusEach(args: { prefix: string; stateId: string; state: StyleTable }) {
    await probe(this.page, 'blur()', z.unknown());
    const seen = new Set<string>();
    for (let stop = 0; stop < MAX_TAB_STOPS; stop += 1) {
      await this.page.keyboard.press('Tab');
      const active = await probe(this.page, 'active()', Target.nullable());
      if (active === null || seen.has(active.key)) break;
      seen.add(active.key);
      await this.moment({
        id: `${args.prefix}/focus-${String(stop)}`,
        delta: { of: args.stateId, state: args.state },
        target: active,
      });
    }
    await probe(this.page, 'blur()', z.unknown());
  }

  private async hoverEach(args: { prefix: string; stateId: string; state: StyleTable }) {
    const targets = await probe(this.page, 'targets()', z.array(Target));
    for (const [i, target] of targets.entries()) {
      const x = target.box.x + target.box.width / 2;
      const y = target.box.y + target.box.height / 2;
      await this.page.mouse.move(x, y);
      await probe(this.page, `hovering(${JSON.stringify(x)}, ${JSON.stringify(y)})`, z.unknown());
      await this.moment({
        id: `${args.prefix}/hover-${String(i)}`,
        delta: { of: args.stateId, state: args.state },
        target,
        pointer: { x, y },
      });
    }
  }

  /** One moment: styles (whole, or as a delta), the screenshot, the matching selectors. */
  private async moment(args: {
    id: string;
    delta?: { of: string; state: StyleTable };
    target?: Target;
    /** For a hover moment: where the pointer is, so every shot can prove :hover still holds. */
    pointer?: { x: number; y: number };
  }): Promise<StyleTable> {
    if (this.ids.has(args.id)) throw new VisualCaptureError(`Two moments named ${args.id}.`);
    this.ids.add(args.id);
    await probe(this.page, 'settle()', z.unknown());
    const full = await probe(this.page, 'styles()', StyleTableSchema);
    const stored = args.delta === undefined ? full : styleDelta({ state: args.delta.state, full });
    const n = String(this.moments.length).padStart(5, '0');
    const styles = `styles/${n}.json`;
    const shot = `shots/${n}.png`;
    writeFileSync(join(this.dir, styles), JSON.stringify(stored));
    const clip = args.target === undefined ? undefined : clipAround(args.target.box);
    const png = await this.stableScreenshot({ clip, pointer: args.pointer, id: args.id });
    writeFileSync(join(this.dir, shot), png);
    await this.recordMatches();
    this.moments.push({
      id: args.id,
      ...(args.delta === undefined ? {} : { deltaOf: args.delta.of }),
      ...(args.target === undefined ? {} : { target: args.target.key }),
      styles,
      shot,
    });
    return full;
  }

  /**
   * A screenshot that two shots, a settle apart, agree on. The painted frame can lag the
   * settled style (a hover transition just finished, say), so one shot alone isn't trusted.
   * The whole viewport is always shot, then cropped here: a clipped shot ends :hover in this
   * Electron (Playwright's clip and CDP's alike), so a hover moment would show the control at
   * rest. After each shot of a hover moment, :hover must still hold, or the capture fails.
   */
  private async stableScreenshot(args: {
    clip: Box | undefined;
    pointer: { x: number; y: number } | undefined;
    id: string;
  }): Promise<Buffer> {
    const { clip, pointer } = args;
    const shoot = async () => {
      const png = await this.page.screenshot({ animations: 'disabled', caret: 'hide' });
      if (pointer !== undefined) {
        const held = await probe(
          this.page,
          `stillHovering(${JSON.stringify(pointer.x)}, ${JSON.stringify(pointer.y)})`,
          z.boolean(),
        );
        if (!held) throw new VisualCaptureError(`Taking ${args.id}'s screenshot ended :hover.`);
      }
      return png;
    };
    let previous = await shoot();
    for (let attempt = 0; attempt < MAX_SHOTS; attempt += 1) {
      await probe(this.page, 'settle()', z.unknown());
      const next = await shoot();
      if (next.equals(previous)) {
        if (clip === undefined) return next;
        return sharp(next)
          .extract({ left: clip.x, top: clip.y, width: clip.width, height: clip.height })
          .png()
          .toBuffer();
      }
      previous = next;
    }
    throw new VisualCaptureError(`The screen kept changing over ${String(MAX_SHOTS)} shots.`);
  }

  private async readSelectors(): Promise<void> {
    const texts = await probe(this.page, 'selectors()', z.array(z.string()));
    for (const text of texts) this.selectors.push(...splitSelectorList(text));
  }

  private async recordMatches(): Promise<void> {
    const pending = [...new Set(this.selectors)].filter((s) => !this.matched.has(s));
    if (pending.length === 0) return;
    const queries = pending.map(matchableSelector);
    const found = await probe(
      this.page,
      `matches(${JSON.stringify(queries)})`,
      z.array(z.boolean().nullable()),
    );
    for (const [i, hit] of found.entries()) {
      const selector = pending.at(i);
      if (selector === undefined) continue;
      if (hit === null) {
        throw new VisualCaptureError(
          `querySelector refused ${JSON.stringify(queries.at(i))} (from ${JSON.stringify(selector)}).`,
        );
      }
      if (hit) this.matched.add(selector);
    }
  }
}

/** The box around a control, with room for its focus ring, inside the viewport; or none. */
function clipAround(box: Box): Box | undefined {
  const x = Math.max(0, Math.floor(box.x - CLIP_MARGIN));
  const y = Math.max(0, Math.floor(box.y - CLIP_MARGIN));
  const right = Math.min(VIEWPORT.width, Math.ceil(box.x + box.width + CLIP_MARGIN));
  const bottom = Math.min(VIEWPORT.height, Math.ceil(box.y + box.height + CLIP_MARGIN));
  if (right <= x || bottom <= y) return undefined;
  return { x, y, width: right - x, height: bottom - y };
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
