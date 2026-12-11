import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { composerScrollTo } from '../../src/shared/composer';

interface Place {
  /** Where the composer's top should stay on screen, unrounded; null until first laid out. */
  target: number | null;
  /** The scroll this hook last set, so its own scroll event isn't taken for the user's. */
  set: number | null;
}

/**
 * Keeps the composer where it is on screen while the thread above it changes, by scrolling the
 * page the same amount (bug-027): a reply streaming in would otherwise push Hold to talk out from
 * under a press aimed at it. Only while the composer is in view.
 *
 * Every commit of the screen is corrected in a layout effect, in the same task as the change, so
 * neither a press nor a paint ever sees the pushed composer. A ResizeObserver on the thread
 * catches what changes without a commit (an image loading). The user's own scroll, a resize and
 * the composer's own size changes set a new target instead.
 */
export function useComposerStaysPut(
  thread: RefObject<HTMLElement | null>,
  composer: RefObject<HTMLElement | null>,
): void {
  const place = useRef<Place>({ target: null, set: null });

  const hold = useRef(() => {
    const box = composer.current;
    if (box === null) return;
    const now = box.getBoundingClientRect();
    const p = place.current;
    if (p.target === null) {
      p.target = now.top;
      return;
    }
    const to = composerScrollTo({
      target: p.target,
      top: now.top,
      height: now.height,
      scrollY: window.scrollY,
      viewportHeight: window.innerHeight,
    });
    if (to === null) return;
    window.scrollTo(0, to);
    p.set = window.scrollY;
  });

  useLayoutEffect(() => {
    hold.current();
  });

  useEffect(() => {
    const list = thread.current;
    const box = composer.current;
    if (list === null || box === null) return;
    const p = place.current;
    const retarget = () => {
      p.target = box.getBoundingClientRect().top;
    };
    const onScroll = () => {
      const own = p.set !== null && Math.abs(window.scrollY - p.set) < 1;
      p.set = null;
      if (!own) retarget();
    };
    const observer = new ResizeObserver((entries) => {
      if (entries.some((e) => e.target === list)) hold.current();
      else retarget();
    });
    observer.observe(list);
    observer.observe(box);
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', retarget);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', retarget);
    };
  }, [thread, composer]);
}
