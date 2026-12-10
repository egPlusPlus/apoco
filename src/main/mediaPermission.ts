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
