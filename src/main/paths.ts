import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AppEnv } from '../shared/env.js';

export function dataDir(env: AppEnv): string {
  return env.APOCO_DATA_DIR ?? join(homedir(), 'Library', 'Application Support', 'Apoco');
}

export function dbPath(dir: string): string {
  return join(dir, 'tutor.db');
}
