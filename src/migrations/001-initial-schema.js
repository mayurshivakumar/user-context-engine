export const version = 1

export const up = `
  CREATE EXTENSION IF NOT EXISTS vector;

  CREATE TABLE users (id text PRIMARY KEY);
  CREATE TABLE applications (id text PRIMARY KEY);

  CREATE TABLE user_purge_generations (
    user_digest text PRIMARY KEY,
    generation bigint NOT NULL CHECK (generation > 0)
  );

  CREATE TABLE conversation_events (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    application_id text REFERENCES applications (id),
    input_type text NOT NULL CHECK (input_type IN ('messages', 'profileFields')),
    received_at timestamptz NOT NULL,
    observed_at timestamptz,
    time_zone text NOT NULL
  );
  CREATE INDEX conversation_events_scope ON conversation_events (user_id, application_id);

  CREATE TABLE memories (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    application_id text REFERENCES applications (id),
    category text NOT NULL CHECK (category IN (
      'profile', 'preferences', 'skills', 'interests', 'goals',
      'constraints', 'projects', 'decisions', 'events'
    )),
    topic text NOT NULL,
    content text NOT NULL,
    claim jsonb,
    replacement jsonb,
    source_type text NOT NULL CHECK (source_type IN ('explicit', 'confirmed', 'inferred')),
    evidence_authority text NOT NULL CHECK (evidence_authority IN ('explicit', 'inferred', 'correction')),
    confidence double precision NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    importance text NOT NULL CHECK (importance IN ('high', 'medium', 'low')),
    status text NOT NULL CHECK (status IN ('active', 'archived', 'superseded')),
    suppressed_at timestamptz,
    observed_at timestamptz NOT NULL,
    valid_from timestamptz NOT NULL,
    original_valid_until timestamptz,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    corrected_at timestamptz,
    version integer NOT NULL CHECK (version > 0),
    CHECK (original_valid_until IS NULL OR valid_from < original_valid_until)
  );
  CREATE INDEX memories_scope ON memories (user_id, application_id);

  CREATE TABLE memory_evidence (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    memory_id text NOT NULL REFERENCES memories (id) ON DELETE CASCADE,
    version integer NOT NULL CHECK (version > 0),
    event_id text REFERENCES conversation_events (id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('claim', 'validity')),
    data jsonb NOT NULL
  );
  CREATE INDEX memory_evidence_memory ON memory_evidence (memory_id, version, id);

  CREATE TABLE memory_versions (
    memory_id text NOT NULL REFERENCES memories (id) ON DELETE CASCADE,
    version integer NOT NULL CHECK (version > 0),
    snapshot jsonb NOT NULL,
    PRIMARY KEY (memory_id, version)
  );

  CREATE TABLE memory_conflicts (
    left_id text NOT NULL REFERENCES memories (id) ON DELETE CASCADE,
    right_id text NOT NULL REFERENCES memories (id) ON DELETE CASCADE,
    CHECK (left_id < right_id),
    PRIMARY KEY (left_id, right_id)
  );
  CREATE INDEX memory_conflicts_right ON memory_conflicts (right_id);

  CREATE TABLE memory_transitions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    predecessor_id text NOT NULL REFERENCES memories (id) ON DELETE CASCADE,
    replacement_id text REFERENCES memories (id) ON DELETE SET NULL,
    effective_at timestamptz NOT NULL,
    UNIQUE (predecessor_id, replacement_id),
    CHECK (predecessor_id <> replacement_id)
  );
  CREATE INDEX memory_transitions_replacement ON memory_transitions (replacement_id);

  CREATE TABLE embeddings (
    memory_id text PRIMARY KEY REFERENCES memories (id) ON DELETE CASCADE,
    embedding vector(1536) NOT NULL
  );

  CREATE TABLE idempotency_records (
    user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    operation text NOT NULL,
    target text NOT NULL,
    key text NOT NULL,
    digest text NOT NULL,
    status_code integer NOT NULL,
    response jsonb,
    PRIMARY KEY (operation, target, key)
  );
  CREATE INDEX idempotency_records_user ON idempotency_records (user_id);
`
