import type { EventChannel } from '../shared/ipc.js';
import { isAppSender } from './ipcSender.js';

/** main → window events. Sending never throws. */
export interface EventSink {
  send(channel: EventChannel, payload: unknown): void;
}

/** A window's contents as the broadcast reads them. Electron's WebContents fits. */
export interface EventTarget {
  isDestroyed(): boolean;
  getURL(): string;
  send(channel: string, ...args: unknown[]): void;
}

/**
 * Sends each event to every live window showing the app's own pages, and nowhere else. A turn
 * outlives the window that started it (closed, then reopened), so its events go to whichever
 * app window is open now; each window keeps only its session's events (payloads carry the
 * sessionId). Windows on another origin never get them.
 */
export function appWindowsSink(contents: () => readonly EventTarget[]): EventSink {
  return {
    send(channel, payload) {
      let targets: readonly EventTarget[];
      try {
        targets = contents();
      } catch {
        return;
      }
      for (const target of targets) {
        try {
          if (!target.isDestroyed() && isAppSender(target.getURL())) target.send(channel, payload);
        } catch {
          // A window closing mid-send no longer wants events.
        }
      }
    },
  };
}
