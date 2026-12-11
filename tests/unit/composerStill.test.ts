import { describe, expect, it } from 'vitest';
import { keepComposerStillBy } from '../../src/shared/composer.js';

// bug-027: while a reply streams, the composer (and Hold to talk in it) stays where it was on
// screen; the page scrolls by what the thread grew.
describe('keepComposerStillBy', () => {
  const at = (before: number, after: number) =>
    keepComposerStillBy({ before, after, height: 190, viewportHeight: 800 });

  it('scrolls by how far the composer was pushed down while it was in view', () => {
    expect(at(600, 624)).toBe(24);
  });

  it('scrolls back when the thread shrinks above an in-view composer', () => {
    expect(at(600, 580)).toBe(-20);
  });

  it('does nothing when the composer did not move', () => {
    expect(at(600, 600)).toBe(0);
  });

  it('holds a composer that is only partly in view, at either edge', () => {
    expect(at(790, 814)).toBe(24);
    expect(at(-180, -156)).toBe(24);
  });

  it('leaves a composer that was below the window where the page puts it', () => {
    expect(at(800, 824)).toBe(0);
    expect(at(1200, 1224)).toBe(0);
  });

  it('leaves a composer that was scrolled off the top where the page puts it', () => {
    expect(at(-190, -166)).toBe(0);
  });
});
