/* eslint-disable security/detect-non-literal-fs-filename -- every path is under the capture folder the run names */
import type { CDPSession, Page } from '@playwright/test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';
import { matchableSelector, splitSelectorList, VisualCaptureError } from './diff';

/**
 * Records one part of one build's walk through the app (tests/visual/walk) for
 * scripts/check-no-visual-change; every part writes into the same capture folder, its files
 * and its index named after it, and compareCaptures.ts reads them as one. Each `state()`
 * is captured in every MODE: the state as it is, then each control focused by keyboard (Tab from
 * the top), then each control hovered. A moment is a screenshot plus every element's computed
 * style; focus and hover moments store only the elements that changed since their state (as
 * diff.ts's styleDelta would give), worked out in the page so the whole table crosses to Node
 * once per state, not once per moment: that crossing was over half of a capture's time. Every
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

/**
 * What each part of the walk writes and compare.spec.ts reads: index.<part>.json in the
 * capture folder (a capture made in one piece may name it index.json).
 */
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
    // With no deltaOf: every element's values, which the page also keeps under stateId. With
    // deltaOf: every element is still read, but only those new or changed since that state are
    // returned. The kept table is gone after a reload, and then a delta throws.
    styles(stateId, deltaOf) {
      const names = props();
      const elements = {};
      const held = deltaOf === null ? null : window.__apocoVisualState;
      if (deltaOf !== null && (!held || held.id !== deltaOf)) {
        throw new Error('The page holds no styles for ' + deltaOf + ' to take a delta from.');
      }
      if (held && (held.names.length !== names.length || held.names.some((p, i) => p !== names[i]))) {
        throw new Error('A moment was captured with different style properties.');
      }
      const read = (el, pseudo, key) => {
        const cs = getComputedStyle(el, pseudo);
        const values = names.map((p) => cs.getPropertyValue(p));
        const was = held ? held.elements[key] : undefined;
        if (!was || was.some((v, i) => v !== values[i])) elements[key] = values;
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
      if (deltaOf === null) window.__apocoVisualState = { id: stateId, names, elements };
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
    async activeSoon() {
      for (let tries = 0; tries < 40; tries += 1) {
        const found = this.active();
        if (found !== null) return found;
        await new Promise((r) => setTimeout(r, 25));
      }
      return null;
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

/**
 * Page code that hides the text caret while a moment's screenshots are taken (it blinks), as
 * Playwright's `caret: 'hide'` does, and takes the rule away again before anything else is read.
 */
const HIDE_CARET = String.raw`(() => {
  const style = document.createElement('style');
  style.id = 'apoco-visual-hide-caret';
  style.textContent = '* { caret-color: transparent !important; }';
  document.head.appendChild(style);
})()`;
const SHOW_CARET = String.raw`document.getElementById('apoco-visual-hide-caret').remove()`;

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
  private session: { page: Page; cdp: CDPSession } | undefined;

  /** `part` names this part of the walk: its files are `styles/<part>-N.json` and so on. */
  constructor(
    private readonly dir: string,
    private readonly part: string,
  ) {
    if (!/^[a-z0-9-]+$/.test(part)) throw new VisualCaptureError(`Bad part name ${part}.`);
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
    const tabStops: string[][] = [];
    for (const mode of MODES) {
      await this.page.emulateMedia(mode.media);
      const prefix = `${name}/${mode.name}`;
      const stateId = `${prefix}/state`;
      await this.moment({ id: stateId });
      if (options.still === true) continue;
      tabStops.push(await this.focusEach({ prefix, stateId }));
      await this.hoverEach({ prefix, stateId });
      await this.page.mouse.move(0, 0);
    }
    // A colour scheme or motion setting adds no control, so a mode that Tab walked differently
    // was walked wrongly: fail here, by name, not as a puzzling difference at compare.
    // The same controls, that is: each mode's walk starts where the last one stopped.
    const walks = new Set(tabStops.map((stops) => [...stops].sort().join(' ')));
    if (walks.size > 1) {
      const lines = MODES.map((m, i) => `  ${m.name}: ${(tabStops.at(i) ?? []).join(' ')}`);
      throw new VisualCaptureError(
        `${name}: Tab reached different controls in different modes:\n${lines.join('\n')}`,
      );
    }
    await this.page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  }

  /** Writes this part's index: call once, after the last state. Never replaces an index. */
  finish(): void {
    const index: CaptureIndex = {
      moments: this.moments,
      selectors: [...new Set(this.selectors)],
      matched: [...this.matched],
    };
    const file = join(this.dir, `index.${this.part}.json`);
    if (existsSync(file))
      throw new VisualCaptureError(`The part ${this.part} was already captured into ${this.dir}.`);
    writeFileSync(file, JSON.stringify(index));
  }

  /** Captures each Tab stop; resolves to the controls reached, in order. */
  private async focusEach(args: { prefix: string; stateId: string }): Promise<string[]> {
    await probe(this.page, 'blur()', z.unknown());
    const seen = new Set<string>();
    for (let stop = 0; stop < MAX_TAB_STOPS; stop += 1) {
      await this.page.keyboard.press('Tab');
      let active = await probe(this.page, 'active()', Target.nullable());
      // Tab from the page's last control wraps to its first by way of the browser process, so
      // for a moment nothing is focused. On a busy machine that moment can outlast this read,
      // and the walk would end early (or never start); so nothing focused is given a second
      // to become something. state() still fails if the modes end up reaching different
      // controls.
      active ??= await probe(this.page, 'activeSoon()', Target.nullable());
      if (active === null || seen.has(active.key)) break;
      seen.add(active.key);
      await this.moment({
        id: `${args.prefix}/focus-${String(stop)}`,
        deltaOf: args.stateId,
        target: active,
      });
    }
    await probe(this.page, 'blur()', z.unknown());
    return [...seen];
  }

  private async hoverEach(args: { prefix: string; stateId: string }) {
    const targets = await probe(this.page, 'targets()', z.array(Target));
    for (const [i, target] of targets.entries()) {
      const x = target.box.x + target.box.width / 2;
      const y = target.box.y + target.box.height / 2;
      await this.page.mouse.move(x, y);
      await probe(this.page, `hovering(${JSON.stringify(x)}, ${JSON.stringify(y)})`, z.unknown());
      await this.moment({
        id: `${args.prefix}/hover-${String(i)}`,
        deltaOf: args.stateId,
        target,
        pointer: { x, y },
      });
    }
  }

  /** One moment: styles (whole, or as a delta of a state), the screenshot, the matching selectors. */
  private async moment(args: {
    id: string;
    deltaOf?: string;
    target?: Target;
    /** For a hover moment: where the pointer is, so every shot can prove :hover still holds. */
    pointer?: { x: number; y: number };
  }): Promise<void> {
    if (this.ids.has(args.id)) throw new VisualCaptureError(`Two moments named ${args.id}.`);
    this.ids.add(args.id);
    await probe(this.page, 'settle()', z.unknown());
    const stored = await probe(
      this.page,
      `styles(${JSON.stringify(args.id)}, ${JSON.stringify(args.deltaOf ?? null)})`,
      StyleTableSchema,
    );
    const n = String(this.moments.length).padStart(5, '0');
    const styles = `styles/${this.part}-${n}.json`;
    const shot = `shots/${this.part}-${n}.png`;
    writeFileSync(join(this.dir, styles), JSON.stringify(stored));
    const clip = args.target === undefined ? undefined : clipAround(args.target.box);
    await this.page.evaluate(HIDE_CARET);
    const png = await this.stableScreenshot({ clip, pointer: args.pointer, id: args.id });
    await this.page.evaluate(SHOW_CARET);
    writeFileSync(join(this.dir, shot), png);
    await this.recordMatches();
    this.moments.push({
      id: args.id,
      ...(args.deltaOf === undefined ? {} : { deltaOf: args.deltaOf }),
      ...(args.target === undefined ? {} : { target: args.target.key }),
      styles,
      shot,
    });
  }

  /**
   * A screenshot that two shots, a settle apart, agree on. The painted frame can lag the
   * settled style (a hover transition just finished, say), so one shot alone isn't trusted.
   * The whole viewport is always shot, then cropped here: a clipped shot ends :hover in this
   * Electron (Playwright's clip and CDP's alike), so a hover moment would show the control at
   * rest. After each shot of a hover moment, :hover must still hold, or the capture fails.
   * Shots go straight through the DevTools protocol, with the PNG encoded for speed (the same
   * pixels as Playwright's screenshot, in about three quarters of the time); settle() has
   * already ended every animation, and moment() hides the caret around the shots.
   */
  private async stableScreenshot(args: {
    clip: Box | undefined;
    pointer: { x: number; y: number } | undefined;
    id: string;
  }): Promise<Buffer> {
    const { clip, pointer } = args;
    const shoot = async () => {
      const session = await this.devtools();
      const { data } = await session.send('Page.captureScreenshot', {
        format: 'png',
        optimizeForSpeed: true,
      });
      const png = Buffer.from(data, 'base64');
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

  /** The current page's DevTools session, opened once per page. */
  private async devtools(): Promise<CDPSession> {
    const page = this.page;
    if (this.session?.page !== page) {
      this.session = { page, cdp: await page.context().newCDPSession(page) };
    }
    return this.session.cdp;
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
