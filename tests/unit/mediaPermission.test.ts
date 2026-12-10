import { describe, expect, it } from 'vitest';
import {
  allowPermission,
  allowPermissionCheck,
  lockPermissions,
  type CheckDetails,
  type PermissionDetails,
} from '../../src/main/mediaPermission.js';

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

describe('allowPermissionCheck', () => {
  it('answers yes only for the microphone, asked about by the app’s own pages', () => {
    expect(allowPermissionCheck('media', 'app://apoco', { mediaType: 'audio' })).toBe(true);
  });

  it.each([
    ['the camera', 'media', 'app://apoco', { mediaType: 'video' }],
    ['media of unknown type', 'media', 'app://apoco', { mediaType: 'unknown' }],
    ['media of no type', 'media', 'app://apoco', {}],
    ['another origin', 'media', 'https://evil.example', { mediaType: 'audio' }],
    ['a lookalike host', 'media', 'app://apoco.evil', { mediaType: 'audio' }],
    ['notifications', 'notifications', 'app://apoco', {}],
    ['geolocation', 'geolocation', 'app://apoco', {}],
    ['the clipboard', 'clipboard-read', 'app://apoco', {}],
  ] as const)('answers no for %s', (_label, permission, origin, details) => {
    expect(allowPermissionCheck(permission, origin, details)).toBe(false);
  });
});

describe('lockPermissions', () => {
  it('sets both the request and the check handler on a session', () => {
    let request:
      | ((wc: unknown, p: string, cb: (ok: boolean) => void, d: PermissionDetails) => void)
      | undefined;
    let check: ((wc: unknown, p: string, o: string, d: CheckDetails) => boolean) | undefined;
    lockPermissions({
      setPermissionRequestHandler: (h) => {
        request = h;
      },
      setPermissionCheckHandler: (h) => {
        check = h;
      },
    });
    const answers: boolean[] = [];
    request?.(null, 'media', (ok) => answers.push(ok), {
      mediaTypes: ['audio'],
      requestingUrl: APP,
    });
    request?.(null, 'media', (ok) => answers.push(ok), {
      mediaTypes: ['video'],
      requestingUrl: APP,
    });
    expect(answers).toEqual([true, false]);
    expect(check?.(null, 'media', 'app://apoco', { mediaType: 'audio' })).toBe(true);
    expect(check?.(null, 'geolocation', 'app://apoco', {})).toBe(false);
  });
});
