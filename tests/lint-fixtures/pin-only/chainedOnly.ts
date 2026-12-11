import { describe, it } from 'vitest';

describe.concurrent.only('runs alone', () => {
  it('a', () => undefined);
});
