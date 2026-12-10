import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/shared/env.js';

describe('parseEnv', () => {
  it('defaults to dev and treats empty strings as unset', () => {
    expect(parseEnv({ APOCO_DATA_DIR: '' })).toEqual({ APOCO_ENV: 'dev' });
  });

  it('rejects an unknown environment', () => {
    expect(() => parseEnv({ APOCO_ENV: 'staging' })).toThrow();
  });

  it('rejects a malformed OTLP endpoint', () => {
    expect(() => parseEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'not a url' })).toThrow();
  });
});
