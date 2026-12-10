import { isAppSender } from './ipcSender.js';

/** The parts of Electron's permission request details this reads. */
export interface PermissionDetails {
  readonly mediaTypes?: readonly string[];
  readonly requestingUrl?: string;
}

/**
 * Electron's permission policy: the microphone alone, asked for by the app's own pages, for
 * hold-to-talk. Everything else (camera, screen, notifications, other origins) is refused.
 * macOS still asks the learner the first time the mic opens.
 */
export function allowPermission(permission: string, details: PermissionDetails): boolean {
  const types = details.mediaTypes ?? [];
  return (
    permission === 'media' &&
    types.length > 0 &&
    types.every((t) => t === 'audio') &&
    isAppSender(details.requestingUrl)
  );
}

/** The parts of Electron's permission check details this reads. */
export interface CheckDetails {
  readonly mediaType?: string;
}

/**
 * The same policy for permission checks (permissions.query, device labels): yes for the
 * microphone on the app's own pages, no to everything else, so a page can't learn camera
 * labels or see a granted notification or location permission.
 */
export function allowPermissionCheck(
  permission: string,
  requestingOrigin: string,
  details: CheckDetails,
): boolean {
  return permission === 'media' && details.mediaType === 'audio' && isAppSender(requestingOrigin);
}

/** The part of an Electron Session the policy is set on. */
export interface PermissionSession {
  setPermissionRequestHandler(
    handler: (
      wc: unknown,
      permission: string,
      callback: (granted: boolean) => void,
      details: PermissionDetails,
    ) => void,
  ): void;
  setPermissionCheckHandler(
    handler: (wc: unknown, permission: string, origin: string, details: CheckDetails) => boolean,
  ): void;
}

/** Puts the policy on a session: main calls it for the default session and every later one. */
export function lockPermissions(session: PermissionSession): void {
  session.setPermissionRequestHandler((_wc, permission, callback, details) => {
    callback(allowPermission(permission, details));
  });
  session.setPermissionCheckHandler((_wc, permission, origin, details) =>
    allowPermissionCheck(permission, origin, details),
  );
}
