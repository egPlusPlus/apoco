import { z } from 'zod';

/**
 * Session channels (architecture "IPC"). main parses every payload and result with these.
 * Kept apart from ipc.ts so session work and key work don't edit the same lines.
 */
export const sessionChannels = {
  create: 'session:create',
  draft: 'session:draft',
  get: 'query:session',
  questions: 'query:questions',
} as const;

/** Session and message ids: ULIDs, upper-case Crockford base32. */
export const UlidSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);

/** The longest question or draft main accepts, in UTF-16 units. */
export const MAX_TURN_TEXT = 20_000;

/** A question as stored in sessions.origin_text: trimmed, never blank. */
export const QuestionTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_TURN_TEXT)
  .brand<'QuestionText'>();
export type QuestionText = z.infer<typeof QuestionTextSchema>;

/** session:create's payload. Only ask sessions start from Home; other kinds come later. */
export const SessionCreateRequestSchema = z.strictObject({
  kind: z.literal('ask'),
  originText: QuestionTextSchema,
});
export type SessionCreateRequest = z.input<typeof SessionCreateRequestSchema>;

export const SESSION_KINDS = ['ask', 'case', 'review', 'quiz', 'mock', 'dispute'] as const;
export const SESSION_STATUSES = ['open', 'done', 'abandoned'] as const;

/** What the window gets to draw a session. */
export const SessionViewSchema = z.strictObject({
  id: UlidSchema,
  kind: z.enum(SESSION_KINDS),
  originText: z.string(),
  draft: z.string(),
  status: z.enum(SESSION_STATUSES),
});
export type SessionView = z.infer<typeof SessionViewSchema>;

/** session:draft's payload: the composer's unsent text, kept as typed (not trimmed). */
export const SessionDraftRequestSchema = z.strictObject({
  sessionId: UlidSchema,
  draft: z.string().max(MAX_TURN_TEXT),
});
export type SessionDraftRequest = z.infer<typeof SessionDraftRequestSchema>;

/** saved is false when the session is unknown or no longer open. */
export const SessionDraftResultSchema = z.strictObject({ saved: z.boolean() });
export type SessionDraftResult = z.infer<typeof SessionDraftResultSchema>;

export const SessionGetResultSchema = SessionViewSchema.nullable();

/** An open ask session, for Home's list of questions to come back to. */
export const OpenQuestionSchema = z.strictObject({
  id: UlidSchema,
  originText: z.string(),
  updatedAt: z.number().int().nonnegative(),
});
export type OpenQuestion = z.infer<typeof OpenQuestionSchema>;

export const MAX_OPEN_QUESTIONS = 20;
export const OpenQuestionsResultSchema = z.array(OpenQuestionSchema).max(MAX_OPEN_QUESTIONS);

/** The session half of window.apoco. */
export interface SessionBridge {
  createSession(request: SessionCreateRequest): Promise<SessionView>;
  saveDraft(request: SessionDraftRequest): Promise<SessionDraftResult>;
  getSession(sessionId: string): Promise<SessionView | null>;
  openQuestions(): Promise<OpenQuestion[]>;
}
