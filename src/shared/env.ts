import { z } from 'zod';

/** Process environment, parsed once at the edge. Nothing else reads process.env. */
const EnvSchema = z.object({
  APOCO_DATA_DIR: z.string().min(1).optional(),
  APOCO_ENV: z.enum(['dev', 'ci', 'prod']).default('dev'),
  APOCO_VERSION: z.string().min(1).optional(),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  /** e2e only: a scripted key verifier. Ignored unless APOCO_ENV=ci and the app is unpackaged. */
  APOCO_TEST_KEY_VERIFIER: z.enum(['accept', 'reject', 'unreachable']).optional(),
  /**
   * e2e only: 'fake' streams a scripted tutor reply instead of calling Anthropic. Ignored unless
   * APOCO_ENV=ci and the app is unpackaged; with APOCO_ENV=ci Claude is never called anyway.
   * 'fake-markdown' streams a scripted reply written in Markdown, with HTML and links in it;
   * 'fake-markdown-all' one that also uses every block the tutor's Markdown can render;
   * 'fake-stall' starts a reply and sends no words, so the app stays mid-stream (css-01).
   */
  APOCO_TEST_CLAUDE: z
    .enum(['fake', 'fake-markdown', 'fake-markdown-all', 'fake-stall'])
    .optional(),
  /** e2e only: 'fake' answers every utterance with a fixed line. Same gating as APOCO_TEST_CLAUDE. */
  APOCO_TEST_WHISPER: z.enum(['fake']).optional(),
  /**
   * Owner only (test-01, docs/recording.md): save every Claude request and reply into this empty
   * folder. Dropped unless APOCO_ENV is set to exactly dev (not by default); honoured only in an unpackaged app; agents and CI never set it.
   */
  APOCO_RECORD: absolutePath('APOCO_RECORD').optional(),
  /**
   * Tests only: serve Claude's replies from this recording instead of calling Anthropic. Ignored
   * unless APOCO_ENV=ci and the app is unpackaged; it wins over APOCO_TEST_CLAUDE.
   */
  APOCO_TEST_REPLAY: absolutePath('APOCO_TEST_REPLAY').optional(),
});

/** macOS and Linux paths only: the app runs nowhere else. */
function absolutePath(name: string) {
  return z.string().refine((p) => p.startsWith('/'), `${name} must be an absolute path`);
}

export type AppEnv = z.infer<typeof EnvSchema>;

export function parseEnv(raw: NodeJS.ProcessEnv): AppEnv {
  return EnvSchema.parse({
    APOCO_DATA_DIR: blank(raw['APOCO_DATA_DIR']),
    APOCO_ENV: blank(raw['APOCO_ENV']),
    APOCO_VERSION: blank(raw['APOCO_VERSION']),
    OTEL_EXPORTER_OTLP_ENDPOINT: blank(raw['OTEL_EXPORTER_OTLP_ENDPOINT']),
    APOCO_TEST_KEY_VERIFIER: blank(raw['APOCO_TEST_KEY_VERIFIER']),
    APOCO_TEST_CLAUDE: blank(raw['APOCO_TEST_CLAUDE']),
    APOCO_TEST_WHISPER: blank(raw['APOCO_TEST_WHISPER']),
    // Only an APOCO_ENV set to exactly dev, never the default: record mode spends tokens.
    APOCO_RECORD: raw['APOCO_ENV'] === 'dev' ? blank(raw['APOCO_RECORD']) : undefined,
    APOCO_TEST_REPLAY: blank(raw['APOCO_TEST_REPLAY']),
  });
}

function blank(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}
