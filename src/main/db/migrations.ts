/**
 * Numbered migrations, applied in order inside one transaction at launch.
 * Never edit a shipped migration; add a new one.
 */
import { z } from 'zod';
import type { Db } from './db.js';

export interface Migration {
  readonly id: number;
  readonly name: string;
  readonly sql: string;
  /** Runs right after sql, in the same transaction, for a step SQL can't express. */
  readonly after?: (db: Db) => void;
}

const LegacyPassage = z.object({ id: z.string(), text: z.string() });

export const migrations: readonly Migration[] = [
  {
    id: 1,
    name: 'spans',
    sql: `
      CREATE TABLE spans (
        span_id        TEXT PRIMARY KEY,
        trace_id       TEXT NOT NULL,
        parent_span_id TEXT,
        name           TEXT NOT NULL,
        service_name   TEXT NOT NULL,
        start_ms       REAL NOT NULL,
        duration_ms    REAL NOT NULL,
        status         TEXT NOT NULL CHECK (status IN ('unset', 'ok', 'error')),
        attributes     TEXT NOT NULL
      ) STRICT;
      CREATE INDEX spans_trace ON spans (trace_id);
      CREATE INDEX spans_name_start ON spans (name, start_ms);
    `,
  },
  {
    id: 2,
    name: 'tutor schema',
    // The 23 tables of architecture/ (gen.py SCHEMA). IDs are ULID TEXT, times unix ms INTEGER.
    // Foreign keys use the default NO ACTION: deleting a parent that learning data points at fails.
    sql: `
      -- Knowledge graph ------------------------------------------------------------

      CREATE TABLE sources (
        id       TEXT PRIMARY KEY CHECK (length(id) = 26),
        kind     TEXT NOT NULL CHECK (kind IN ('note', 'pdf', 'url', 'suggested')),
        title    TEXT NOT NULL,
        path     TEXT,
        url      TEXT,
        sha256   TEXT CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
        status   TEXT NOT NULL CHECK (status IN ('approved', 'pending', 'rejected')),
        added_at INTEGER NOT NULL,
        CHECK (path IS NOT NULL OR url IS NOT NULL),
        CHECK (sha256 IS NOT NULL OR kind = 'suggested')
      ) STRICT;

      CREATE TABLE passages (
        id        TEXT PRIMARY KEY CHECK (length(id) = 26),
        source_id TEXT NOT NULL REFERENCES sources (id),
        heading   TEXT NOT NULL,
        ord       INTEGER NOT NULL CHECK (ord >= 0),
        text      TEXT NOT NULL,
        UNIQUE (source_id, ord)
      ) STRICT;

      CREATE VIRTUAL TABLE passages_fts USING fts5 (
        passage_id UNINDEXED,
        heading,
        text,
        tokenize = 'porter unicode61 remove_diacritics 2'
      );
      CREATE TRIGGER passages_fts_insert AFTER INSERT ON passages BEGIN
        INSERT INTO passages_fts (passage_id, heading, text) VALUES (NEW.id, NEW.heading, NEW.text);
      END;
      CREATE TRIGGER passages_fts_update AFTER UPDATE OF id, heading, text ON passages BEGIN
        DELETE FROM passages_fts WHERE passage_id = OLD.id;
        INSERT INTO passages_fts (passage_id, heading, text) VALUES (NEW.id, NEW.heading, NEW.text);
      END;
      CREATE TRIGGER passages_fts_delete AFTER DELETE ON passages BEGIN
        DELETE FROM passages_fts WHERE passage_id = OLD.id;
      END;

      CREATE TABLE concepts (
        id      TEXT PRIMARY KEY CHECK (length(id) = 26),
        name    TEXT NOT NULL UNIQUE,
        summary TEXT NOT NULL,
        status  TEXT NOT NULL CHECK (status IN ('verified', 'unverified')),
        origin  TEXT NOT NULL CHECK (origin IN ('notes', 'explore'))
      ) STRICT;

      CREATE TABLE claims (
        id           TEXT PRIMARY KEY CHECK (length(id) = 26),
        concept_id   TEXT NOT NULL REFERENCES concepts (id),
        text         TEXT NOT NULL,
        rubric       TEXT NOT NULL,
        status       TEXT NOT NULL CHECK (status IN ('active', 'disputed', 'dismissed')),
        agent_run_id TEXT NOT NULL REFERENCES agent_runs (id)
      ) STRICT;
      CREATE INDEX claims_concept ON claims (concept_id);
      CREATE INDEX claims_agent_run ON claims (agent_run_id);

      CREATE TABLE claim_passages (
        claim_id   TEXT NOT NULL REFERENCES claims (id),
        passage_id TEXT NOT NULL REFERENCES passages (id),
        PRIMARY KEY (claim_id, passage_id)
      ) STRICT;
      CREATE INDEX claim_passages_passage ON claim_passages (passage_id);

      CREATE TABLE concept_edges (
        from_id TEXT NOT NULL REFERENCES concepts (id),
        to_id   TEXT NOT NULL REFERENCES concepts (id),
        kind    TEXT NOT NULL CHECK (kind IN ('prereq', 'related', 'contrast')),
        PRIMARY KEY (from_id, to_id, kind),
        CHECK (from_id <> to_id)
      ) STRICT;
      CREATE INDEX concept_edges_to ON concept_edges (to_id);

      CREATE TABLE findings (
        id          TEXT PRIMARY KEY CHECK (length(id) = 26),
        kind        TEXT NOT NULL CHECK (kind IN ('dispute', 'orphan', 'gap', 'conflict')),
        claim_id    TEXT REFERENCES claims (id),
        passage_id  TEXT REFERENCES passages (id),
        detail      TEXT NOT NULL,
        status      TEXT NOT NULL CHECK (status IN ('open', 'accepted', 'dismissed')),
        resolved_at INTEGER,
        CHECK ((status = 'open') = (resolved_at IS NULL))
      ) STRICT;
      CREATE INDEX findings_claim ON findings (claim_id);
      CREATE INDEX findings_passage ON findings (passage_id);

      CREATE TABLE finding_messages (
        id         TEXT PRIMARY KEY CHECK (length(id) = 26),
        finding_id TEXT NOT NULL REFERENCES findings (id),
        role       TEXT NOT NULL CHECK (role IN ('user', 'verifier')),
        text       TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX finding_messages_finding ON finding_messages (finding_id, created_at);

      -- Courses --------------------------------------------------------------------

      CREATE TABLE courses (
        id             TEXT PRIMARY KEY CHECK (length(id) = 26),
        title          TEXT NOT NULL,
        intensity      TEXT NOT NULL CHECK (intensity IN ('sharp', 'exploring')),
        source_mode    TEXT NOT NULL CHECK (source_mode IN ('notes', 'explore')),
        outline_locked INTEGER NOT NULL DEFAULT 0 CHECK (outline_locked IN (0, 1)),
        created_at     INTEGER NOT NULL,
        archived_at    INTEGER,
        CHECK (source_mode <> 'explore' OR intensity <> 'sharp' OR outline_locked = 1)
      ) STRICT;

      CREATE TABLE course_sources (
        course_id TEXT NOT NULL REFERENCES courses (id),
        source_id TEXT NOT NULL REFERENCES sources (id),
        PRIMARY KEY (course_id, source_id)
      ) STRICT;
      CREATE INDEX course_sources_source ON course_sources (source_id);

      CREATE TABLE problems (
        id        TEXT PRIMARY KEY CHECK (length(id) = 26),
        course_id TEXT NOT NULL REFERENCES courses (id),
        n         INTEGER NOT NULL CHECK (n >= 1),
        title     TEXT NOT NULL,
        kind      TEXT NOT NULL CHECK (kind IN ('problem', 'mock')),
        gx        REAL NOT NULL,
        gy        REAL NOT NULL,
        UNIQUE (course_id, n)
      ) STRICT;

      CREATE TABLE problem_prereqs (
        problem_id  TEXT NOT NULL REFERENCES problems (id),
        requires_id TEXT NOT NULL REFERENCES problems (id),
        PRIMARY KEY (problem_id, requires_id),
        CHECK (problem_id <> requires_id)
      ) STRICT;
      CREATE INDEX problem_prereqs_requires ON problem_prereqs (requires_id);

      CREATE TABLE cases (
        id          TEXT PRIMARY KEY CHECK (length(id) = 26),
        problem_id  TEXT NOT NULL REFERENCES problems (id),
        n           INTEGER NOT NULL CHECK (n >= 1),
        title       TEXT NOT NULL,
        setup       TEXT NOT NULL,
        symptom     TEXT NOT NULL,
        root_cause  TEXT NOT NULL,
        red_herring TEXT,
        status      TEXT NOT NULL CHECK (status IN ('draft', 'ready')),
        UNIQUE (problem_id, n)
      ) STRICT;

      CREATE TABLE case_concepts (
        case_id    TEXT NOT NULL REFERENCES cases (id),
        concept_id TEXT NOT NULL REFERENCES concepts (id),
        role       TEXT NOT NULL CHECK (role IN ('target', 'background', 'culprit')),
        PRIMARY KEY (case_id, concept_id)
      ) STRICT;
      CREATE INDEX case_concepts_concept ON case_concepts (concept_id);

      -- Learning -------------------------------------------------------------------

      CREATE TABLE sessions (
        id                   TEXT PRIMARY KEY CHECK (length(id) = 26),
        kind                 TEXT NOT NULL
                               CHECK (kind IN ('ask', 'case', 'review', 'quiz', 'mock', 'dispute')),
        course_id            TEXT REFERENCES courses (id),
        case_id              TEXT REFERENCES cases (id),
        origin_text          TEXT NOT NULL,
        origin_attachment_id TEXT REFERENCES attachments (id),
        status               TEXT NOT NULL CHECK (status IN ('open', 'done', 'abandoned')),
        summary              TEXT,
        summary_upto         TEXT,
        draft                TEXT NOT NULL DEFAULT '',
        updated_at           INTEGER NOT NULL,
        -- the summary covers a message of this same session
        FOREIGN KEY (summary_upto, id) REFERENCES messages (id, session_id),
        CHECK ((summary IS NULL) = (summary_upto IS NULL))
      ) STRICT;
      CREATE INDEX sessions_course ON sessions (course_id);
      CREATE INDEX sessions_case ON sessions (case_id);
      CREATE INDEX sessions_attachment ON sessions (origin_attachment_id);

      CREATE TABLE messages (
        id            TEXT PRIMARY KEY CHECK (length(id) = 26),
        session_id    TEXT NOT NULL REFERENCES sessions (id),
        role          TEXT NOT NULL CHECK (role IN ('user', 'tutor')),
        text          TEXT NOT NULL,
        content_json  TEXT CHECK (json_valid(content_json)),
        attachment_id TEXT REFERENCES attachments (id),
        via           TEXT NOT NULL CHECK (via IN ('typed', 'voice')),
        interrupted   INTEGER NOT NULL DEFAULT 0 CHECK (interrupted IN (0, 1)),
        agent_run_id  TEXT REFERENCES agent_runs (id),
        created_at    INTEGER NOT NULL,
        UNIQUE (id, session_id)
      ) STRICT;
      CREATE INDEX messages_session ON messages (session_id, created_at);
      CREATE INDEX messages_attachment ON messages (attachment_id);
      CREATE INDEX messages_agent_run ON messages (agent_run_id);

      CREATE TABLE attachments (
        id     TEXT PRIMARY KEY CHECK (length(id) = 26),
        sha256 TEXT NOT NULL UNIQUE CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
        mime   TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
        path   TEXT NOT NULL,
        bytes  INTEGER NOT NULL CHECK (bytes > 0)
      ) STRICT;

      CREATE TABLE evidence (
        id           TEXT PRIMARY KEY CHECK (length(id) = 26),
        claim_id     TEXT NOT NULL REFERENCES claims (id),
        session_id   TEXT NOT NULL REFERENCES sessions (id),
        message_id   TEXT NOT NULL,
        kind         TEXT NOT NULL CHECK (kind IN ('explained', 'applied', 'recalled', 'quiz')),
        result       TEXT NOT NULL CHECK (result IN ('solid', 'partial', 'miss')),
        hinted       INTEGER NOT NULL CHECK (hinted IN (0, 1)),
        note         TEXT NOT NULL,
        agent_run_id TEXT NOT NULL REFERENCES agent_runs (id),
        created_at   INTEGER NOT NULL,
        -- the turn that showed it belongs to this session
        FOREIGN KEY (message_id, session_id) REFERENCES messages (id, session_id)
      ) STRICT;
      CREATE INDEX evidence_claim ON evidence (claim_id, created_at);
      CREATE INDEX evidence_session ON evidence (session_id);
      CREATE INDEX evidence_message ON evidence (message_id, session_id);
      CREATE INDEX evidence_agent_run ON evidence (agent_run_id);

      -- Append-only. The insert guard stops INSERT OR REPLACE, which deletes without firing
      -- DELETE triggers while recursive_triggers is off.
      CREATE TRIGGER evidence_no_update BEFORE UPDATE ON evidence BEGIN
        SELECT RAISE(ABORT, 'evidence is append-only');
      END;
      CREATE TRIGGER evidence_no_delete BEFORE DELETE ON evidence BEGIN
        SELECT RAISE(ABORT, 'evidence is append-only');
      END;
      CREATE TRIGGER evidence_no_replace BEFORE INSERT ON evidence
        WHEN EXISTS (SELECT 1 FROM evidence WHERE id = NEW.id) BEGIN
        SELECT RAISE(ABORT, 'evidence is append-only');
      END;

      CREATE TABLE review_queue (
        claim_id      TEXT PRIMARY KEY REFERENCES claims (id),
        due_at        INTEGER NOT NULL,
        interval_days REAL NOT NULL CHECK (interval_days >= 0),
        last_result   TEXT NOT NULL CHECK (last_result IN ('solid', 'partial', 'miss'))
      ) STRICT;
      CREATE INDEX review_queue_due ON review_queue (due_at);

      -- App ------------------------------------------------------------------------

      CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL CHECK (json_valid(value))
      ) STRICT;

      CREATE TABLE voice_models (
        id          TEXT PRIMARY KEY CHECK (length(id) = 26),
        kind        TEXT NOT NULL CHECK (kind IN ('whisper', 'piper')),
        path        TEXT NOT NULL,
        sha256      TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
        sample_rate INTEGER NOT NULL CHECK (sample_rate > 0),
        added_at    INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE agent_runs (
        id             TEXT PRIMARY KEY CHECK (length(id) = 26),
        agent          TEXT NOT NULL CHECK (agent <> ''),
        model          TEXT NOT NULL CHECK (model <> ''),
        effort         TEXT NOT NULL CHECK (effort IN ('low', 'medium', 'high', 'max')),
        session_id     TEXT REFERENCES sessions (id),
        prompt_version INTEGER NOT NULL CHECK (prompt_version >= 0),
        input_tokens   INTEGER NOT NULL CHECK (input_tokens >= 0),
        output_tokens  INTEGER NOT NULL CHECK (output_tokens >= 0),
        cache_read     INTEGER NOT NULL CHECK (cache_read >= 0),
        cache_write    INTEGER NOT NULL CHECK (cache_write >= 0),
        stop_reason    TEXT CHECK (stop_reason IN (
                         'end_turn', 'max_tokens', 'refusal', 'stop_sequence', 'tool_use', 'pause_turn')),
        error          TEXT,
        latency_ms     INTEGER NOT NULL CHECK (latency_ms >= 0),
        created_at     INTEGER NOT NULL,
        CHECK (stop_reason IS NOT NULL OR error IS NOT NULL)
      ) STRICT;
      CREATE INDEX agent_runs_session ON agent_runs (session_id);
      CREATE INDEX agent_runs_created ON agent_runs (created_at);

      CREATE TABLE prompt_versions (
        agent       TEXT NOT NULL CHECK (agent <> ''),
        version     INTEGER NOT NULL CHECK (version >= 1),
        system_text TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (agent, version)
      ) STRICT;
    `,
  },
  {
    id: 3,
    name: 'progress views',
    // architecture/index.html "From evidence to progress", with two fixes the tests prove:
    // unverified target concepts block done, and a problem with no target concepts isn't done.
    sql: `
      CREATE VIEW claim_state AS
      SELECT c.id AS claim_id, c.concept_id,
        EXISTS (SELECT 1 FROM evidence e WHERE e.claim_id = c.id
                AND e.result = 'solid' AND e.hinted = 0)            AS solid,
        (SELECT e.result FROM evidence e WHERE e.claim_id = c.id
         ORDER BY e.created_at DESC LIMIT 1)                        AS last_result,
        (SELECT MAX(e.created_at) FROM evidence e WHERE e.claim_id = c.id) AS last_seen
      FROM claims c WHERE c.status = 'active';

      -- One row per concept (unverified ones are 0), so problem_done can't skip a target
      -- concept by failing to join it.
      CREATE VIEW concept_ringed AS
      SELECT k.id AS concept_id,
        (k.status = 'verified' AND COUNT(cs.claim_id) > 0
         AND COALESCE(MIN(cs.solid), 0) = 1)                      AS ringed
      FROM concepts k LEFT JOIN claim_state cs ON cs.concept_id = k.id
      GROUP BY k.id, k.status;

      -- Done needs at least one target concept: a problem whose cases aren't written yet
      -- (or have no targets) is not vacuously done.
      CREATE VIEW problem_done AS
      SELECT p.id AS problem_id,
        (EXISTS (SELECT 1 FROM cases x
                 JOIN case_concepts cc ON cc.case_id = x.id AND cc.role = 'target'
                 WHERE x.problem_id = p.id)
         AND NOT EXISTS (SELECT 1 FROM cases x
                    JOIN case_concepts cc ON cc.case_id = x.id AND cc.role = 'target'
                    JOIN concept_ringed r ON r.concept_id = cc.concept_id
                    WHERE x.problem_id = p.id AND r.ringed = 0))    AS done
      FROM problems p;

      CREATE VIEW problem_state AS
      SELECT p.id AS problem_id,
        CASE
          WHEN d.done THEN 'done'
          WHEN EXISTS (SELECT 1 FROM problem_prereqs q
                       JOIN problem_done pd ON pd.problem_id = q.requires_id
                       WHERE q.problem_id = p.id AND pd.done = 0)   THEN 'locked'
          WHEN EXISTS (SELECT 1 FROM sessions s JOIN cases x ON x.id = s.case_id
                       WHERE x.problem_id = p.id)                   THEN 'current'
          ELSE 'ready'
        END AS state
      FROM problems p JOIN problem_done d ON d.problem_id = p.id;
    `,
  },
  {
    id: 4,
    name: 'agent_runs stop_reason matches the SDK',
    // @anthropic-ai/sdk 1.19.0's BetaStopReason adds 'compaction' and
    // 'model_context_window_exceeded' to migration 2's list; a call that ended with one must
    // still get its row. SQLite can't alter a CHECK, so the table is rebuilt (the documented
    // 12-step way: migrate() runs this with foreign keys off and checks them before commit).
    sql: `
      CREATE TABLE agent_runs_new (
        id             TEXT PRIMARY KEY CHECK (length(id) = 26),
        agent          TEXT NOT NULL CHECK (agent <> ''),
        model          TEXT NOT NULL CHECK (model <> ''),
        effort         TEXT NOT NULL CHECK (effort IN ('low', 'medium', 'high', 'max')),
        session_id     TEXT REFERENCES sessions (id),
        prompt_version INTEGER NOT NULL CHECK (prompt_version >= 0),
        input_tokens   INTEGER NOT NULL CHECK (input_tokens >= 0),
        output_tokens  INTEGER NOT NULL CHECK (output_tokens >= 0),
        cache_read     INTEGER NOT NULL CHECK (cache_read >= 0),
        cache_write    INTEGER NOT NULL CHECK (cache_write >= 0),
        stop_reason    TEXT CHECK (stop_reason IN (
                         'end_turn', 'max_tokens', 'refusal', 'stop_sequence', 'tool_use', 'pause_turn',
                         'compaction', 'model_context_window_exceeded')),
        error          TEXT,
        latency_ms     INTEGER NOT NULL CHECK (latency_ms >= 0),
        created_at     INTEGER NOT NULL,
        CHECK (stop_reason IS NOT NULL OR error IS NOT NULL)
      ) STRICT;
      INSERT INTO agent_runs_new SELECT * FROM agent_runs;
      DROP TABLE agent_runs;
      ALTER TABLE agent_runs_new RENAME TO agent_runs;
      CREATE INDEX agent_runs_session ON agent_runs (session_id);
      CREATE INDEX agent_runs_created ON agent_runs (created_at);
    `,
  },
  {
    id: 5,
    name: 'notes folder: one source per file, and the extraction queue',
    // notes-01, and architecture/'s extraction_queue (the 24th table, added with it).
    // sources.sha256 is the file's current hash, recorded as soon as it is seen; a queue row is
    // the hash waiting for the extractor;
    // the extractor deletes it when it has read those bytes. Rows outlive a deleted file, so a
    // file put back before it was extracted is still waiting.
    sql: `
      CREATE UNIQUE INDEX sources_file_path ON sources (path)
        WHERE kind IN ('note', 'pdf') AND path IS NOT NULL;

      CREATE TABLE extraction_queue (
        source_id TEXT PRIMARY KEY REFERENCES sources (id),
        sha256    TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
        queued_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    id: 6,
    name: 'passages: offsets, and superseded passages kept for what cites them',
    // notes-02a. Code splits a note into passages (src/main/notes/passageSplit.ts); each records
    // where it sits in the note's text: [start_offset, end_offset) in UTF-16 code units. When a
    // note is split again, a passage a claim or finding still points at is kept with
    // superseded_at set, so (source_id, ord) is unique only among current passages. That needs
    // a rebuild (12-step, like migration 4); dropping the table drops its index triggers, so
    // they are made again. Rows from before had no offsets: they span their own text, measured
    // in JS (after), because SQLite's length() counts code points, not UTF-16 units.
    // length() is only a valid placeholder. The empty span 0..0 is allowed only for such a row
    // with empty text; new passages are never empty (replaceSourcePassages refuses them).
    sql: `
      CREATE TABLE passages_new (
        id            TEXT PRIMARY KEY CHECK (length(id) = 26),
        source_id     TEXT NOT NULL REFERENCES sources (id),
        heading       TEXT NOT NULL,
        ord           INTEGER NOT NULL CHECK (ord >= 0),
        text          TEXT NOT NULL,
        start_offset  INTEGER NOT NULL CHECK (start_offset >= 0),
        end_offset    INTEGER NOT NULL,
        superseded_at INTEGER,
        -- A passage spans text; only a legacy row with empty text has the empty span 0..0.
        CHECK ((text <> '' AND end_offset > start_offset)
            OR (text = '' AND start_offset = 0 AND end_offset = 0))
      ) STRICT;
      INSERT INTO passages_new (id, source_id, heading, ord, text, start_offset, end_offset)
        SELECT id, source_id, heading, ord, text, 0, length(text) FROM passages;
      DROP TABLE passages;
      ALTER TABLE passages_new RENAME TO passages;
      CREATE UNIQUE INDEX passages_current_ord ON passages (source_id, ord)
        WHERE superseded_at IS NULL;
      CREATE INDEX passages_source ON passages (source_id);

      CREATE TRIGGER passages_fts_insert AFTER INSERT ON passages BEGIN
        INSERT INTO passages_fts (passage_id, heading, text) VALUES (NEW.id, NEW.heading, NEW.text);
      END;
      CREATE TRIGGER passages_fts_update AFTER UPDATE OF id, heading, text ON passages BEGIN
        DELETE FROM passages_fts WHERE passage_id = OLD.id;
        INSERT INTO passages_fts (passage_id, heading, text) VALUES (NEW.id, NEW.heading, NEW.text);
      END;
      CREATE TRIGGER passages_fts_delete AFTER DELETE ON passages BEGIN
        DELETE FROM passages_fts WHERE passage_id = OLD.id;
      END;
    `,
    after: (db) => {
      const setEnd = db.prepare('UPDATE passages SET end_offset = ? WHERE id = ?');
      const rows = z.array(LegacyPassage).parse(db.prepare('SELECT id, text FROM passages').all());
      for (const row of rows) setEnd.run(row.text.length, row.id);
    },
  },
  {
    id: 7,
    name: 'prompt_versions is append-only',
    // agents-01. Builder mode saves every edit as a new version and agent_runs.prompt_version
    // names the text that ran, so no row may change or go. As for evidence (migration 2): the
    // insert guard stops INSERT OR REPLACE (which deletes without firing DELETE triggers while
    // recursive_triggers is off) and an upsert's DO UPDATE (the guard fires before the conflict).
    sql: `
      CREATE TRIGGER prompt_versions_no_update BEFORE UPDATE ON prompt_versions BEGIN
        SELECT RAISE(ABORT, 'prompt_versions is append-only');
      END;
      CREATE TRIGGER prompt_versions_no_delete BEFORE DELETE ON prompt_versions BEGIN
        SELECT RAISE(ABORT, 'prompt_versions is append-only');
      END;
      CREATE TRIGGER prompt_versions_no_replace BEFORE INSERT ON prompt_versions
        WHEN EXISTS (SELECT 1 FROM prompt_versions
                     WHERE agent = NEW.agent AND version = NEW.version) BEGIN
        SELECT RAISE(ABORT, 'prompt_versions is append-only');
      END;
    `,
  },
  {
    id: 8,
    name: 'extraction_queue: tries, when the next may start, and why it was given up on',
    // notes-02c. Extraction spends tokens, so a queued hash is tried at most twice
    // (src/main/notes/extractionRunner.ts, MAX_TRIES), the second after a backoff. Kept in the
    // database so quitting and relaunching doesn't start the count again. failure is set when
    // the hash is given up on, one of NOTE_FAILURES (src/shared/notesIpc.ts), never text. A new
    // hash for the source (applyScan) starts again with neither.
    sql: `
      ALTER TABLE extraction_queue ADD COLUMN tries INTEGER NOT NULL DEFAULT 0 CHECK (tries >= 0);
      ALTER TABLE extraction_queue ADD COLUMN retry_at INTEGER;
      ALTER TABLE extraction_queue ADD COLUMN failure TEXT CHECK (failure IN
        ('too-large', 'cut-off', 'refused', 'unusable-reply', 'rejected', 'not-saved'));
    `,
  },
];
