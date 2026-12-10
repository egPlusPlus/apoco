/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { openLog } from '../../src/main/boot.js';
import { ApiKey } from '../../src/main/key/apiKey.js';
import {
  createLogger,
  MAX_FIELD_STRING,
  MAX_LINE,
  type Logger,
} from '../../src/main/log/logger.js';
import { REDACTED } from '../../src/main/log/redact.js';

// Built from pieces so no fixture looks like a real key to secret scanners.
const FAKE_KEY = 'sk-' + 'ant-' + 'test-' + 'x'.repeat(20);
const SECRET_TAIL = 'x'.repeat(20);

const Line = z.object({
  t: z.string(),
  level: z.enum(['debug', 'info', 'warn', 'error']),
  msg: z.string(),
  fields: z.record(z.string(), z.unknown()).optional(),
});

let root: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'apoco-log-'));
  dir = join(root, 'logs');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function logFile(): string {
  return join(dir, 'main.log');
}

function lines(file = logFile()): z.infer<typeof Line>[] {
  return readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .map((l) => Line.parse(JSON.parse(l)));
}

function raw(): string {
  return readFileSync(logFile(), 'utf8');
}

describe('logger output', () => {
  it('writes one JSON line per call with level, message and fields', () => {
    const log = createLogger({ dir });
    log.info('app.boot', { version: '1.2.3', env: 'ci' });
    log.warn('second');
    const [first, second] = lines();
    expect(first).toMatchObject({ level: 'info', msg: 'app.boot', fields: { version: '1.2.3' } });
    expect(Number.isNaN(Date.parse(first?.t ?? ''))).toBe(false);
    expect(second).toMatchObject({ level: 'warn', msg: 'second' });
  });

  it('drops lines below the configured level', () => {
    const log = createLogger({ dir, level: 'warn' });
    log.debug('d');
    log.info('i');
    log.error('e');
    expect(lines().map((l) => l.msg)).toEqual(['e']);
  });
});

describe('logger redaction', () => {
  let log: Logger;
  beforeEach(() => {
    log = createLogger({ dir, level: 'debug' });
  });

  it('redacts keys in the message', () => {
    log.info(`saving ${FAKE_KEY} now`);
    expect(lines()[0]?.msg).toBe(`saving ${REDACTED} now`);
    expect(raw()).not.toContain(SECRET_TAIL);
  });

  it('redacts keys in nested fields and arrays', () => {
    log.info('nested', {
      a: { b: { c: `k=${FAKE_KEY}` } },
      list: ['ok', FAKE_KEY, { deep: [FAKE_KEY] }],
    });
    expect(lines()[0]?.fields).toEqual({
      a: { b: { c: `k=${REDACTED}` } },
      list: ['ok', REDACTED, { deep: [REDACTED] }],
    });
  });

  it('redacts keys inside field names', () => {
    log.info('names', { [FAKE_KEY]: 1 });
    expect(raw()).not.toContain(SECRET_TAIL);
  });

  it('redacts an Error message and stack, and drops its other properties', () => {
    const error = Object.assign(new Error(`bad key ${FAKE_KEY}`), {
      headers: { authorization: `Bearer ${FAKE_KEY}` },
    });
    log.error('failed', { error });
    const fields = z
      .object({ error: z.object({ name: z.string(), message: z.string(), stack: z.string() }) })
      .parse(lines()[0]?.fields);
    expect(fields.error.name).toBe('Error');
    expect(fields.error.message).toBe(`bad key ${REDACTED}`);
    expect(fields.error.stack).toContain(`bad key ${REDACTED}`);
    expect(fields.error).not.toHaveProperty('headers');
    expect(raw()).not.toContain(SECRET_TAIL);
  });

  it('redacts an Error cause chain', () => {
    log.error('failed', { error: new Error('outer', { cause: new Error(FAKE_KEY) }) });
    expect(raw()).toContain('outer');
    expect(raw()).not.toContain(SECRET_TAIL);
  });

  it('redacts an Error passed as the message', () => {
    log.error(new Error(`boom ${FAKE_KEY}`));
    expect(lines()[0]?.msg).toBe(`Error: boom ${REDACTED}`);
    expect(raw()).not.toContain(SECRET_TAIL);
  });

  it('redacts a Bearer header string and x-api-key values', () => {
    log.info('request', {
      header: 'Authorization: Bearer opaque.token-value_1',
      text: 'x-api-key: opaque-token-value-2',
    });
    expect(lines()[0]?.fields).toEqual({
      header: `Authorization: Bearer ${REDACTED}`,
      text: `x-api-key: ${REDACTED}`,
    });
  });

  it('redacts whole values under credential field names', () => {
    log.info('headers', {
      headers: { Authorization: 'opaque-1', 'x-api-key': 'opaque-2', apiKey: 'opaque-3' },
    });
    expect(lines()[0]?.fields).toEqual({
      headers: { Authorization: REDACTED, 'x-api-key': REDACTED, apiKey: REDACTED },
    });
  });

  it('logs an ApiKey as its redacted form', () => {
    const key = ApiKey.parse(FAKE_KEY);
    log.info('key', { key });
    expect(raw()).not.toContain(SECRET_TAIL);
  });
});

describe('logger limits', () => {
  it('truncates a 10k-char message and field', () => {
    const log = createLogger({ dir });
    log.info('y'.repeat(10_000), { body: 'z'.repeat(10_000) });
    const [line] = lines();
    expect(line?.msg.length).toBeLessThan(MAX_FIELD_STRING + 40);
    expect(line?.msg).toContain('[truncated 10000]');
    const body = z.object({ body: z.string() }).parse(line?.fields).body;
    expect(body.length).toBeLessThan(MAX_FIELD_STRING + 40);
  });

  it('keeps every line under MAX_LINE even with many large fields', () => {
    const log = createLogger({ dir });
    const fields = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`f${String(i)}`, 'q'.repeat(5000)]),
    );
    log.info('wide', fields);
    const text = raw();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_LINE + 1);
    expect(lines()[0]).toMatchObject({ msg: 'wide', fields: { truncated: true } });
  });

  it('survives circular fields and throwing getters', () => {
    const log = createLogger({ dir });
    const loop: Record<string, unknown> = { name: 'loop' };
    loop['self'] = loop;
    const hostile = {
      get boom(): string {
        throw new Error('getter');
      },
    };
    expect(() => {
      log.info('odd', { loop, hostile });
    }).not.toThrow();
    expect(lines()[0]?.msg).toBe('odd');
  });
});

describe('logger rotation', () => {
  it('rotates at the size limit and keeps maxFiles files', () => {
    const maxBytes = 2000;
    const log = createLogger({ dir, maxBytes, maxFiles: 3 });
    for (let i = 0; i < 200; i++)
      log.info(`line-${String(i).padStart(4, '0')}`, { pad: 'p'.repeat(80) });
    expect(readdirSync(dir).sort()).toEqual(['main.log', 'main.log.1', 'main.log.2']);
    for (const name of readdirSync(dir)) {
      expect(statSync(join(dir, name)).size).toBeLessThanOrEqual(maxBytes);
    }
    expect(lines().at(-1)?.msg).toBe('line-0199');
    const oldest = lines(join(dir, 'main.log.2'))[0]?.msg ?? '';
    const newestOfOldest = lines(join(dir, 'main.log.2')).at(-1)?.msg ?? '';
    const firstOfMiddle = lines(join(dir, 'main.log.1'))[0]?.msg ?? '';
    expect(oldest > 'line-0000').toBe(true);
    // Files are contiguous: the middle file starts right after the oldest file ends.
    expect(Number(firstOfMiddle.slice(5))).toBe(Number(newestOfOldest.slice(5)) + 1);
  });

  it('defaults to 1 MB files and 5 files', () => {
    const log = createLogger({ dir });
    const pad = 'p'.repeat(900);
    for (let i = 0; i < 7000; i++) log.info('fill', { pad });
    const names = readdirSync(dir).sort();
    expect(names).toEqual(['main.log', 'main.log.1', 'main.log.2', 'main.log.3', 'main.log.4']);
    for (const name of names) {
      expect(statSync(join(dir, name)).size).toBeLessThanOrEqual(1_000_000);
    }
  });
});

describe('logger file safety', () => {
  it('creates the dir 0700 and the files 0600, rotated ones too', () => {
    const log = createLogger({ dir, maxBytes: 500, maxFiles: 2 });
    for (let i = 0; i < 20; i++) log.info('line', { pad: 'p'.repeat(60) });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'main.log')).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'main.log.1')).mode & 0o777).toBe(0o600);
  });

  it('tightens an existing dir and file that were too open', () => {
    mkdirSync(dir, { mode: 0o755 });
    writeFileSync(logFile(), '', { mode: 0o644 });
    createLogger({ dir }).info('x');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(logFile()).mode & 0o777).toBe(0o600);
  });

  it('never throws when the log dir cannot be created', () => {
    writeFileSync(join(root, 'blocked'), 'a file, not a dir');
    const log = createLogger({ dir: join(root, 'blocked', 'logs') });
    expect(() => {
      log.error('nowhere to go', { error: new Error('x') });
    }).not.toThrow();
  });

  it('never throws when main.log cannot be opened', () => {
    mkdirSync(join(dir, 'main.log'), { recursive: true });
    const log = createLogger({ dir });
    expect(() => {
      log.info('nowhere to go');
    }).not.toThrow();
  });
});

describe('openLog', () => {
  it('writes to <dataDir>/logs/main.log', () => {
    const log = openLog({ APOCO_DATA_DIR: root, APOCO_ENV: 'prod' });
    log.info('app.boot', { env: 'prod' });
    expect(lines(join(root, 'logs', 'main.log'))[0]).toMatchObject({ msg: 'app.boot' });
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
