import { describe, expect, it } from 'vitest';
import { composerScrollTo } from '../../src/shared/composer.js';

// bug-027: while a reply streams, the composer (and Hold to talk in it) stays where it was on
// screen; the page scrolls by what the thread grew.
describe('composerScrollTo', () => {
  const place = (target: number, top: number, scrollY = 100) =>
    composerScrollTo({ target, top, height: 190, scrollY, viewportHeight: 800 });

  it('scrolls down by how far the composer was pushed while it was in view', () => {
    expect(place(600, 624)).toBe(124);
  });

  it('scrolls back up when the thread shrinks above an in-view composer', () => {
    expect(place(600, 580)).toBe(80);
  });

  it('leaves the page alone when the composer is where it should be', () => {
    expect(place(600, 600)).toBeNull();
  });

  it('holds a composer that is only partly in view, at either edge', () => {
    expect(place(790, 814)).toBe(124);
    expect(place(-180, -156)).toBe(124);
  });

  it('leaves a composer that was below the window or off the top where the page puts it', () => {
    expect(place(800, 824)).toBeNull();
    expect(place(1200, 1224)).toBeNull();
    expect(place(-190, -166)).toBeNull();
  });

  it('aims at the unrounded target, so whole-pixel scroll snapping never adds up', () => {
    // Pushed 17.19 px; the page could only scroll 17, so the composer sits 0.19 px low.
    expect(place(600, 617.19, 100)).toBeCloseTo(117.19, 6);
    expect(place(600, 600.19, 117)).toBeCloseTo(117.19, 6);
    // The next line: still aimed at 600, not at the 600.19 it landed on.
    expect(place(600, 617.38, 117)).toBeCloseTo(134.38, 6);
  });
});
