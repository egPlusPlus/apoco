import type { AppEnv } from '../../shared/env.js';
import { AnthropicKeyVerifier } from './anthropicVerifier.js';
import type { KeyVerifier, VerifyOutcome } from './keyStore.js';

function scriptedOutcome(verdict: NonNullable<AppEnv['APOCO_TEST_KEY_VERIFIER']>): VerifyOutcome {
  switch (verdict) {
    case 'accept':
      return 'ok';
    case 'reject':
      return 'rejected';
    case 'unreachable':
      return 'unreachable';
  }
}

/** Answers the same for every key and never touches the network. For e2e tests only. */
class ScriptedVerifier implements KeyVerifier {
  constructor(private readonly outcome: VerifyOutcome) {}
  verify(): Promise<VerifyOutcome> {
    return Promise.resolve(this.outcome);
  }
}

/**
 * The real verifier, unless an e2e run asks for a scripted one. That switch only works when
 * APOCO_ENV is ci AND the app is unpackaged, so a shipped build always asks Anthropic.
 */
export function selectVerifier(env: AppEnv, app: { readonly isPackaged: boolean }): KeyVerifier {
  const scripted = env.APOCO_TEST_KEY_VERIFIER;
  if (scripted !== undefined && env.APOCO_ENV === 'ci' && !app.isPackaged) {
    return new ScriptedVerifier(scriptedOutcome(scripted));
  }
  return new AnthropicKeyVerifier();
}
