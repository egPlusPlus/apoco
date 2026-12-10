// Lint fixture: imports src/shared may use. sharedImportLint.test.ts expects no import errors.
import { z } from 'zod';
import type { Kind } from '../lib/sibling.js';
export type { Kind as K2 } from '../lib/sibling.js';
export type K = Kind;
export const s = z.string();
