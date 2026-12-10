/* eslint-disable security/detect-non-literal-fs-filename -- every path is main.log or a rotation of it under the logs folder from paths.ts */
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { isCredentialName, REDACTED, redactText } from './redact.js';

export type Level = 'debug' | 'info' | 'warn' | 'error';
export type Fields = Readonly<Record<string, unknown>>;

export interface Logger {
  debug(msg: string | Error, fields?: Fields): void;
  info(msg: string | Error, fields?: Fields): void;
  warn(msg: string | Error, fields?: Fields): void;
  error(msg: string | Error, fields?: Fields): void;
}

export interface LoggerOptions {
  /** The logs folder, e.g. <dataDir>/logs. Created 0700; refused if it is a symlink. */
  readonly dir: string;
  readonly level?: Level;
  /** main.log rotates before a write would take it past this size. */
  readonly maxBytes?: number;
  /** Files kept, main.log included: main.log, main.log.1 … main.log.(maxFiles-1). */
  readonly maxFiles?: number;
  /** Also write each (redacted) line to stderr, for dev and CI. */
  readonly stderr?: boolean;
}

export const LOG_FILE = 'main.log';
export const MAX_FIELD_STRING = 2000;
export const MAX_LINE = 8192;
const MAX_DEPTH = 6;
const LEVELS: readonly Level[] = ['debug', 'info', 'warn', 'error'];

// O_NOFOLLOW: a main.log that is a symlink fails with ELOOP instead of writing (or chmodding)
// wherever it points. O_NONBLOCK: a FIFO with no reader fails at once instead of blocking main
// forever. Whatever opens is then checked to be a regular file. A failure drops the line.
const NOFOLLOW = constants.O_NOFOLLOW; // macOS and Linux, the only platforms this app runs on.
const SAFE = NOFOLLOW | constants.O_NONBLOCK;
const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | SAFE;

/** Opens path and returns its fd and size, or throws (fd closed) unless it is a regular file. */
function openRegular(path: string, flags: number): { fd: number; size: number } {
  const fd = openSync(path, flags, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('not a regular file');
    return { fd, size: stat.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * The main-process log: JSON lines in <dir>/main.log, size-rotated, owner-only.
 * Every string that reaches the file or the stderr copy (message, field names and values, Error
 * messages and stacks) goes through redactText in the one render path, so no caller can skip it.
 * Logging never throws.
 */
export function createLogger(options: LoggerOptions): Logger {
  const { dir, level = 'info', maxBytes = 1_000_000, maxFiles = 5, stderr = false } = options;
  const file = join(dir, LOG_FILE);
  const name = (i: number): string => (i === 0 ? file : `${file}.${String(i)}`);
  let dirReady = false;

  function write(lineLevel: Level, msg: string | Error, fields: Fields | undefined): void {
    try {
      if (LEVELS.indexOf(lineLevel) < LEVELS.indexOf(level)) return;
      const line = `${render(lineLevel, msg, fields)}\n`;
      if (stderr) copyToStderr(line);
      if (!dirReady) {
        prepareDir();
        dirReady = true;
      }
      append(line);
    } catch {
      // Fail silent: a broken log must never take the app down.
    }
  }

  function prepareDir(): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('logs dir is not a folder');
    chmodSync(dir, 0o700);
  }

  function append(line: string): void {
    const bytes = Buffer.byteLength(line);
    const { fd, size } = openRegular(file, APPEND_FLAGS);
    if (size > 0 && size + bytes > maxBytes) {
      closeSync(fd);
      rotate();
      writeLine(openRegular(file, APPEND_FLAGS).fd, line);
    } else {
      writeLine(fd, line);
    }
  }

  function writeLine(fd: number, line: string): void {
    try {
      fchmodSync(fd, 0o600);
      writeSync(fd, line);
    } finally {
      closeSync(fd);
    }
  }

  function rotate(): void {
    rmSync(name(maxFiles - 1), { force: true });
    for (let i = maxFiles - 2; i >= 0; i--) {
      try {
        renameSync(name(i), name(i + 1));
      } catch {
        // A gap in the sequence: nothing to move.
      }
    }
    for (let i = 1; i < maxFiles; i++) tighten(name(i));
  }

  /** Rotated files stay 0600, even ones left too open by something else. Never follows links. */
  function tighten(path: string): void {
    try {
      const { fd } = openRegular(path, constants.O_RDONLY | SAFE);
      try {
        fchmodSync(fd, 0o600);
      } finally {
        closeSync(fd);
      }
    } catch {
      // Missing, a symlink or not a regular file: leave it.
    }
  }

  return {
    debug: (msg, fields) => {
      write('debug', msg, fields);
    },
    info: (msg, fields) => {
      write('info', msg, fields);
    },
    warn: (msg, fields) => {
      write('warn', msg, fields);
    },
    error: (msg, fields) => {
      write('error', msg, fields);
    },
  };
}

// The stderr copy is best effort. A closed pipe (EPIPE) arrives as an async 'error' event that
// would otherwise be an uncaught exception, so listen for it once and stop copying after a failure.
let stderrBroken = false;
let stderrGuarded = false;

function copyToStderr(line: string): void {
  if (stderrBroken) return;
  try {
    if (!stderrGuarded) {
      process.stderr.on('error', () => {
        stderrBroken = true;
      });
      stderrGuarded = true;
    }
    process.stderr.write(line, (error) => {
      if (error) stderrBroken = true;
    });
  } catch {
    stderrBroken = true;
  }
}

function render(level: Level, msg: string | Error, fields: Fields | undefined): string {
  const t = new Date().toISOString();
  const text = clean(msg instanceof Error ? `${msg.name}: ${msg.message}` : msg);
  const entry: Record<string, unknown> = { t, level, msg: text };
  if (fields !== undefined) entry['fields'] = sanitize(fields, 0, new WeakSet());
  const line = JSON.stringify(entry);
  if (Buffer.byteLength(line) <= MAX_LINE) return line;
  return JSON.stringify({ t, level, msg: text, fields: { truncated: true, bytes: line.length } });
}

/** Redact, then cut: redacting first means a cut can't leave part of a key behind. */
function clean(text: string): string {
  const redacted = redactText(text);
  return redacted.length > MAX_FIELD_STRING
    ? `${redacted.slice(0, MAX_FIELD_STRING)}…[truncated ${String(redacted.length)}]`
    : redacted;
}

function sanitize(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  try {
    if (typeof value === 'string') return clean(value);
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
    if (value === undefined) return null;
    if (typeof value === 'bigint') return value.toString();
    if (typeof value !== 'object') return `[${typeof value}]`;
    if (seen.has(value)) return '[circular]';
    if (depth >= MAX_DEPTH) return '[depth]';
    seen.add(value);
    // Bytes are never written: a Buffer of a request could hold a key in any encoding.
    if (ArrayBuffer.isView(value)) return `[binary ${String(value.byteLength)} bytes]`;
    if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
      return `[binary ${String(value.byteLength)} bytes]`;
    }
    if (value instanceof Error) return sanitizeError(value, depth, seen);
    if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1, seen));
    if ('toJSON' in value && typeof value.toJSON === 'function') {
      return sanitize((value.toJSON as () => unknown)(), depth + 1, seen);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[clean(k)] = isCredentialName(k) ? REDACTED : sanitize(v, depth + 1, seen);
    }
    return out;
  } catch {
    return '[unserializable]';
  }
}

/** Only name, message, stack and cause: SDK errors carry request headers in other fields. */
function sanitizeError(error: Error, depth: number, seen: WeakSet<object>): unknown {
  const out: Record<string, unknown> = {
    name: clean(error.name),
    message: clean(error.message),
    stack: clean(error.stack ?? ''),
  };
  if (error.cause !== undefined) out['cause'] = sanitize(error.cause, depth + 1, seen);
  return out;
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
