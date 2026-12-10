import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { openWindowRequest } from '../../src/main/externalLinks.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';

// Written from the chat-06 entry: links open in the default browser, never in the app. Every
// request from a page to open a window is denied; only web links go to the browser.
const SpanRow = z.object({ name: z.string(), attributes: z.string(), status: z.string() });

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup(open: (url: string) => Promise<void> = () => Promise.resolve()) {
  const db: Db = openDb(':memory:');
  migrate(db);
  const t = startTelemetry(db, { APOCO_ENV: 'ci' });
  telemetry = t;
  const opened: string[] = [];
  const deps = {
    open: async (url: string) => {
      opened.push(url);
      await open(url);
    },
    tracer: () => t.tracer,
  };
  const spans = () =>
    z
      .array(SpanRow)
      .parse(db.prepare('SELECT name, attributes, status FROM spans ORDER BY start_ms').all());
  return { deps, opened, spans };
}

describe('openWindowRequest', () => {
  it('denies the window and opens a web link in the default browser', async () => {
    const { deps, opened, spans } = setup();
    const { decision, done } = openWindowRequest('https://example.com/a?q=secret', deps);
    expect(decision).toEqual({ action: 'deny' });
    await done;
    expect(opened).toEqual(['https://example.com/a?q=secret']);
    const span = spans().find((s) => s.name === 'link.open_external');
    expect(span?.status).toBe('ok');
    expect(JSON.parse(span?.attributes ?? '{}')).toEqual({
      'link.allowed': true,
      'link.scheme': 'https',
    });
    // The address itself is never stored.
    expect(JSON.stringify(spans())).not.toMatch(/example\.com|secret/);
  });

  it.each([
    ['HTTPS://Example.com/a', 'https://example.com/a'],
    [' https://e.com ', 'https://e.com/'],
    ['http://example.com', 'http://example.com/'],
  ])('opens the normalized address for %j', async (url, href) => {
    const { deps, opened } = setup();
    await openWindowRequest(url, deps).done;
    expect(opened).toEqual([href]);
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'app://apoco/',
    'mailto:a@example.com',
    'about:blank',
    'https://user:pass@example.com/',
  ])('denies %j and opens nothing', async (url) => {
    const { deps, opened, spans } = setup();
    const { decision, done } = openWindowRequest(url, deps);
    expect(decision).toEqual({ action: 'deny' });
    await done;
    expect(opened).toEqual([]);
    const span = spans().find((s) => s.name === 'link.open_external');
    expect(JSON.parse(span?.attributes ?? '{}')).toEqual({ 'link.allowed': false });
  });

  it('records a browser that fails to open as an error, without rejecting', async () => {
    const { deps, spans } = setup(() => Promise.reject(new Error('no browser')));
    const { done } = openWindowRequest('http://example.com/', deps);
    await expect(done).resolves.toBeUndefined();
    expect(spans().find((s) => s.name === 'link.open_external')?.status).toBe('error');
  });

  it('still denies and opens web links before telemetry exists', async () => {
    const opened: string[] = [];
    const { decision, done } = openWindowRequest('https://example.com/', {
      open: (url) => {
        opened.push(url);
        return Promise.resolve();
      },
      tracer: () => undefined,
    });
    expect(decision).toEqual({ action: 'deny' });
    await done;
    expect(opened).toEqual(['https://example.com/']);
  });
});
