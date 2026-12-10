import { z } from 'zod';

/** Process environment, parsed once at the edge. Nothing else reads process.env. */
const EnvSchema = z.object({
  APOCO_DATA_DIR: z.string().min(1).optional(),
  APOCO_ENV: z.enum(['dev', 'ci', 'prod']).default('dev'),
  APOCO_VERSION: z.string().min(1).optional(),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
});

export type AppEnv = z.infer<typeof EnvSchema>;

export function parseEnv(raw: NodeJS.ProcessEnv): AppEnv {
  return EnvSchema.parse({
    APOCO_DATA_DIR: blank(raw['APOCO_DATA_DIR']),
    APOCO_ENV: blank(raw['APOCO_ENV']),
    APOCO_VERSION: blank(raw['APOCO_VERSION']),
    OTEL_EXPORTER_OTLP_ENDPOINT: blank(raw['OTEL_EXPORTER_OTLP_ENDPOINT']),
  });
}

function blank(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}
