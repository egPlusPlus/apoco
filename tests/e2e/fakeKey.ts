import { expect, type Page } from '@playwright/test';

/** A fake Claude key for e2e runs with a scripted verifier. Never a real key (AGENTS.md). */
export const FAKE_KEY = { text: 'sk-ant-fake-e2e-0123456789-abcdefghij-WXYZ', last4: 'WXYZ' };

/**
 * Saves FAKE_KEY through the bridge and reloads, so a test about something else starts past the
 * key gate. The app must run with APOCO_TEST_KEY_VERIFIER=accept, so Anthropic is never asked.
 */
export async function startWithFakeKey(win: Page): Promise<void> {
  const result = await win.evaluate(
    (text) =>
      (globalThis as unknown as { apoco: { setKey(k: string): Promise<unknown> } }).apoco.setKey(
        text,
      ),
    FAKE_KEY.text,
  );
  expect(result).toEqual({ ok: true, status: { state: 'ok', last4: FAKE_KEY.last4 } });
  await win.reload();
}
