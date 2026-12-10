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
   * 'fake-markdown' streams a scripted reply written in Markdown, with HTML and links in it.
   */
  APOCO_TEST_CLAUDE: z.enum(['fake', 'fake-markdown']).optional(),
  /** e2e only: 'fake' answers every utterance with a fixed line. Same gating as APOCO_TEST_CLAUDE. */
  APOCO_TEST_WHISPER: z.enum(['fake']).optional(),
});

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
  });
}

function blank(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}
