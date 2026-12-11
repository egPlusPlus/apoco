import { useEffect, type RefObject } from 'react';
import { keepComposerStillBy } from '../../src/shared/composer';

/**
 * Keeps the composer where it is on screen while the thread above it grows or shrinks, by
 * scrolling the page the same amount (bug-027): a reply streaming in would otherwise push Hold
 * to talk out from under a press aimed at it. ResizeObserver runs after layout and before paint,
 * so the composer never shows in between. Scrolls only while the composer is in view; the user's
 * own scrolling, a resize and the composer's own size changes just move the mark.
 */
export function useComposerStaysPut(
  thread: RefObject<HTMLElement | null>,
  composer: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    const list = thread.current;
    const box = composer.current;
    if (list === null || box === null) return;
    let top = box.getBoundingClientRect().top;
    const mark = () => {
      top = box.getBoundingClientRect().top;
    };
    const observer = new ResizeObserver((entries) => {
      if (entries.some((e) => e.target === list)) {
        const now = box.getBoundingClientRect();
        const by = keepComposerStillBy({
          before: top,
          after: now.top,
          height: now.height,
          viewportHeight: window.innerHeight,
        });
        if (by !== 0) window.scrollBy(0, by);
      }
      mark();
    });
    observer.observe(list);
    observer.observe(box);
    window.addEventListener('scroll', mark, { passive: true });
    window.addEventListener('resize', mark);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', mark);
      window.removeEventListener('resize', mark);
    };
  }, [thread, composer]);
}
