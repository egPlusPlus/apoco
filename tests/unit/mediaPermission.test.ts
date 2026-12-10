import { describe, expect, it } from 'vitest';
import { allowPermission } from '../../src/main/mediaPermission.js';

const APP = 'app://apoco/session';

describe('allowPermission', () => {
  it('allows the microphone, alone, to the app’s own pages', () => {
    expect(allowPermission('media', { mediaTypes: ['audio'], requestingUrl: APP })).toBe(true);
    expect(allowPermission('media', { mediaTypes: ['audio'], requestingUrl: 'app://apoco/' })).toBe(
      true,
    );
  });

  it.each([
    ['the camera', 'media', { mediaTypes: ['video'], requestingUrl: APP }],
    ['camera and mic together', 'media', { mediaTypes: ['audio', 'video'], requestingUrl: APP }],
    ['media of no stated type', 'media', { mediaTypes: [], requestingUrl: APP }],
    ['media with no types at all', 'media', { requestingUrl: APP }],
    ['another origin', 'media', { mediaTypes: ['audio'], requestingUrl: 'https://evil.example/' }],
    ['a lookalike host', 'media', { mediaTypes: ['audio'], requestingUrl: 'app://apoco.evil/' }],
    ['no url', 'media', { mediaTypes: ['audio'] }],
    ['notifications', 'notifications', { requestingUrl: APP }],
    ['geolocation', 'geolocation', { requestingUrl: APP }],
    ['the clipboard', 'clipboard-read', { requestingUrl: APP }],
    ['screen capture', 'display-capture', { requestingUrl: APP }],
  ] as const)('refuses %s', (_label, permission, details) => {
    expect(allowPermission(permission, details)).toBe(false);
  });
});
