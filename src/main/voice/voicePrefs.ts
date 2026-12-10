import { z } from 'zod';
import type { VoicePrefs } from '../../shared/listenIpc.js';
import type { Db } from '../db/db.js';

const REVIEW_FIRST_SETTING = 'voice_review_first';

/** The voice settings; anything missing or not a boolean reads as off. */
export function readVoicePrefs(db: Db): VoicePrefs {
  const row = z
    .object({ value: z.string() })
    .optional()
    .parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(REVIEW_FIRST_SETTING));
  const parsed = z.boolean().safeParse(row === undefined ? false : JSON.parse(row.value));
  return { reviewFirst: parsed.success && parsed.data };
}

export function saveVoicePrefs(db: Db, prefs: VoicePrefs): void {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(REVIEW_FIRST_SETTING, JSON.stringify(prefs.reviewFirst));
}
