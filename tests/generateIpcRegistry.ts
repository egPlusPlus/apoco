import { generate } from '../scripts/ipc-registry.mjs';

/** vitest globalSetup: the IPC feature registries (git-ignored) exist before any test imports them. */
export default function setup(): void {
  generate();
}
