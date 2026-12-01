import { createHash } from 'node:crypto'
import { QueryTypes, Sequelize, Transaction } from 'sequelize'
import * as initialSchema from './migrations/001-initial-schema.js'
import * as purgeAndTransitions from './migrations/002-fence-purges-and-track-provisional-transitions.js'

const memoryColumns = {
  id: 'id',
  userId: 'user_id',
  applicationId: 'application_id',
  category: 'category',
  topic: 'topic',
  content: 'content',
  claim: 'claim',
  replacement: 'replacement',
  sourceType: 'source_type',
  evidenceAuthority: 'evidence_authority',
  confidence: 'confidence',
  importance: 'importance',
  status: 'status',
  suppressedAt: 'suppressed_at',
  observedAt: 'observed_at',
  validFrom: 'valid_from',
  originalValidUntil: 'original_valid_until',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  correctedAt: 'corrected_at',
  version: 'version',
}

const dateFields = [
  'suppressedAt', 'observedAt', 'validFrom', 'originalValidUntil',
  'createdAt', 'updatedAt', 'correctedAt', 'transitionAt', 'prefixTransitionAt',
]

const memoryProjection = Object.entries(memoryColumns)
  .map(([field, column]) => `m.${column} AS "${field}"`).join(', ')
const precedesAnchor = 't.effective_at < (m.replacement ->> \'effectiveAt\')::timestamptz'

const userDigest = (userId) => createHash('sha256').update(userId).digest('hex')

function scopePredicate({ applicationId, mode }, alias) {
  const exactApp = `${alias}.application_id IS NOT DISTINCT FROM $applicationId`
  if (mode === 'combined' && applicationId != null) {
    return `${alias}.user_id = $userId AND (${exactApp} OR ${alias}.application_id IS NULL)`
  }
  return `${alias}.user_id = $userId AND ${exactApp}`
}

function scopeBind({ userId, applicationId }) {
  return { userId, applicationId: applicationId ?? null }
}

function isoDates(row) {
  for (const field of dateFields) {
    if (row[field] != null) {
      row[field] = new Date(row[field]).toISOString()
    }
  }
  return row
}

export function effectiveMemory(record, now) {
  const { originalValidUntil, transitionAt, prefixTransitionAt, replacement, ...memory } = record
  const timestamp = Number(new Date(now))
  const pastPrefix = prefixTransitionAt != null && Date.parse(prefixTransitionAt) <= timestamp
  const hasAnchoredPeriod = replacement != null
    && (originalValidUntil === null || replacement.effectiveAt < originalValidUntil)
  const returnsAtAnchor = pastPrefix && hasAnchoredPeriod
  const cutoff = prefixTransitionAt != null && !returnsAtAnchor ? prefixTransitionAt : transitionAt
  if (returnsAtAnchor && memory.validFrom < replacement.effectiveAt) memory.validFrom = replacement.effectiveAt
  let validUntil = originalValidUntil
  if (cutoff != null && (validUntil === null || cutoff < validUntil)) {
    validUntil = cutoff
  }
  if (memory.status === 'active' && cutoff != null && Date.parse(cutoff) <= timestamp) {
    memory.status = 'superseded'
  }
  return { ...memory, validUntil }
}

function makeConnection(sequelize, transaction) {
  const query = (sql, bind) => sequelize.query(sql, { bind, transaction })
  const select = (sql, bind) => sequelize.query(sql, { bind, transaction, type: QueryTypes.SELECT })

  async function readMemories(predicate, bind) {
    const rows = await select(`
      SELECT ${memoryProjection}, timeline."transitionAt", timeline."prefixTransitionAt"
      FROM memories m
      CROSS JOIN LATERAL (
        SELECT min(t.effective_at) FILTER (WHERE (${precedesAnchor}) IS NOT TRUE) AS "transitionAt",
          min(t.effective_at) FILTER (WHERE ${precedesAnchor}) AS "prefixTransitionAt"
        FROM memory_transitions t WHERE t.predecessor_id = m.id
      ) timeline
      WHERE ${predicate} ORDER BY m.created_at, m.id
    `, bind)
    return rows.map(isoDates)
  }

  const readMemory = async (id) => (await readMemories('m.id = $id', { id }))[0] ?? null
  const readScope = (scope) => readMemories(scopePredicate(scope, 'm'), scopeBind(scope))

  async function loadEvidence(memories) {
    const evidence = new Map()
    if (!memories.length) {
      return evidence
    }
    const rows = await select(`
      SELECT memory_id AS "memoryId", version, kind, data FROM memory_evidence
      WHERE memory_id = ANY($ids::text[]) ORDER BY id
    `, { ids: memories.map((memory) => memory.id) })
    for (const { memoryId, version, kind, data } of rows) {
      const key = `${memoryId}:${version}`
      const group = evidence.get(key) ?? { evidence: [], validityEvidence: [] }
      group[kind === 'claim' ? 'evidence' : 'validityEvidence'].push(data)
      evidence.set(key, group)
    }
    return evidence
  }

  function withEvidence(memory, evidence) {
    return {
      ...memory,
      ...(evidence.get(`${memory.id}:${memory.version}`) ?? { evidence: [], validityEvidence: [] }),
    }
  }

  async function findMemory(id, now = new Date()) {
    const current = await readMemory(id)
    if (current === null) {
      return null
    }
    const evidence = await loadEvidence([current])
    const history = await select(`
      SELECT snapshot FROM memory_versions WHERE memory_id = $id ORDER BY version
    `, { id })
    return {
      ...withEvidence(effectiveMemory(current, now), evidence),
      versions: history.map(({ snapshot }) => withEvidence(snapshot, evidence)),
    }
  }

  async function listSelected(scope, now = new Date()) {
    const memories = await readScope(scope)
    const evidence = await loadEvidence(memories)
    return memories.map((memory) => withEvidence(effectiveMemory(memory, now), evidence))
  }

  async function listConflicts(scope) {
    return select(`
      SELECT c.left_id AS "leftId", c.right_id AS "rightId"
      FROM memory_conflicts c JOIN memories m ON m.id = c.left_id
      WHERE ${scopePredicate(scope, 'm')}
      ORDER BY c.left_id, c.right_id
    `, scopeBind(scope))
  }

  async function searchVectors(scope, embedding, limit) {
    const maxRows = limit === undefined ? '' : 'LIMIT $limit'
    const bind = { ...scopeBind(scope), vector: JSON.stringify(embedding) }
    if (limit !== undefined) {
      bind.limit = limit
    }
    const rows = await select(`
      SELECT m.id AS "memoryId", 1 - (e.embedding <=> $vector::vector) AS similarity
      FROM embeddings e JOIN memories m ON m.id = e.memory_id
      WHERE ${scopePredicate(scope, 'm')}
      ORDER BY e.embedding <=> $vector::vector, m.id ${maxRows}
    `, bind)
    return rows.filter(({ similarity }) => Number.isFinite(similarity))
  }

  async function generation(userId) {
    const rows = await select(`
      SELECT generation FROM user_purge_generations WHERE user_digest = $digest
    `, { digest: userDigest(userId) })
    return rows[0]?.generation ?? '0'
  }

  async function readPurgeEpoch() {
    const [row] = await select('SELECT epoch FROM purge_epoch')
    return row.epoch
  }

  async function readReplay(operation, target, key) {
    if (key === undefined) {
      return null
    }
    const rows = await select(`
      SELECT digest, status_code AS "statusCode", response AS body FROM idempotency_records
      WHERE operation = $operation AND target = $target AND key = $key
    `, { operation, target, key })
    return rows[0] ?? null
  }

  async function saveReplay({ userId, operation, target, key, digest, statusCode, body }) {
    if (key !== undefined) {
      await query(`
        INSERT INTO idempotency_records (user_id, operation, target, key, digest, status_code, response)
        VALUES ($userId, $operation, $target, $key, $digest, $statusCode, $body::jsonb)
      `, { userId, operation, target, key, digest, statusCode, body: JSON.stringify(body ?? null) })
    }
  }

  async function saveEvent(event) {
    await query('INSERT INTO users (id) VALUES ($userId) ON CONFLICT DO NOTHING', event)
    if (event.applicationId !== null) {
      await query('INSERT INTO applications (id) VALUES ($applicationId) ON CONFLICT DO NOTHING', event)
    }
    await query(`
      INSERT INTO conversation_events (id, user_id, application_id, input_type, received_at, observed_at, time_zone)
      VALUES ($id, $userId, $applicationId, $inputType, $receivedAt, $observedAt, $timeZone)
    `, event)
  }

  async function saveMemory(memory) {
    const fields = Object.keys(memoryColumns)
    const columns = Object.values(memoryColumns)
    const values = fields.map((field) => `$${field}`)
    const mutable = columns.slice(3).map((column) => `${column} = EXCLUDED.${column}`)
    const bind = Object.fromEntries(fields.map((field) => [field, memory[field] ?? null]))
    bind.claim = JSON.stringify(bind.claim)
    bind.replacement = JSON.stringify(bind.replacement)
    await query(`
      INSERT INTO memories (${columns.join(', ')}) VALUES (${values.join(', ')})
      ON CONFLICT (id) DO UPDATE SET ${mutable.join(', ')}
    `, bind)
  }

  async function appendEvidence(memoryId, version, kind, evidence) {
    await query(`
      INSERT INTO memory_evidence (memory_id, version, event_id, kind, data)
      VALUES ($memoryId, $version, $eventId, $kind, $data::jsonb)
    `, { memoryId, version, eventId: evidence.eventId ?? null, kind, data: JSON.stringify(evidence) })
  }

  async function saveVersion(snapshot) {
    await query(`
      INSERT INTO memory_versions (memory_id, version, snapshot)
      VALUES ($id, $version, $snapshot::jsonb)
    `, { id: snapshot.id, version: snapshot.version, snapshot: JSON.stringify(snapshot) })
  }

  async function saveEmbedding(memoryId, embedding) {
    await query(`
      INSERT INTO embeddings (memory_id, embedding) VALUES ($memoryId, $embedding::vector)
      ON CONFLICT (memory_id) DO UPDATE SET embedding = EXCLUDED.embedding
    `, { memoryId, embedding: JSON.stringify(embedding) })
  }

  async function replaceConflicts(scope, links) {
    await query(`
      DELETE FROM memory_conflicts c USING memories m
      WHERE c.left_id = m.id AND ${scopePredicate(scope, 'm')}
    `, scopeBind(scope))
    for (const [first, second] of links) {
      await query(`
        INSERT INTO memory_conflicts (left_id, right_id) VALUES (least($first::text, $second), greatest($first, $second))
      `, { first, second })
    }
  }

  async function saveTransition({ predecessorId, replacementId, effectiveAt, provisional = false }) {
    await query(`
      INSERT INTO memory_transitions (predecessor_id, replacement_id, effective_at, provisional)
      VALUES ($predecessorId, $replacementId, $effectiveAt, $provisional)
      ON CONFLICT (predecessor_id, replacement_id) DO UPDATE
      SET effective_at = least(memory_transitions.effective_at, EXCLUDED.effective_at)
      WHERE NOT EXCLUDED.provisional
    `, { predecessorId, replacementId, effectiveAt, provisional })
  }

  async function readCompletedTransitions(scope, now) {
    const rows = await select(`
      SELECT t.predecessor_id AS "predecessorId", t.effective_at AS "effectiveAt"
      FROM memory_transitions t JOIN memories m ON m.id = t.predecessor_id
      WHERE ${scopePredicate(scope, 'm')} AND NOT t.provisional AND t.effective_at <= $now
    `, { ...scopeBind(scope), now })
    return rows.map(({ predecessorId, effectiveAt }) => ({ predecessorId, effectiveAt: new Date(effectiveAt).toISOString() }))
  }

  async function clearPendingTransitions(scope, now) {
    await query(`
      DELETE FROM memory_transitions t USING memories m
      WHERE t.predecessor_id = m.id AND ${scopePredicate(scope, 'm')} AND (t.provisional OR t.effective_at > $now)
    `, { ...scopeBind(scope), now })
  }

  async function removeMutationReplays(userId, target) {
    await query(`
      DELETE FROM idempotency_records WHERE user_id = $userId AND target = $target
        AND operation IN ('patch', 'suppress')
    `, { userId, target })
  }

  const removeMemory = (id) => query('DELETE FROM memories WHERE id = $id', { id })

  async function purgeUser(userId) {
    await query('DELETE FROM users WHERE id = $userId', { userId })
    await query(`
      WITH next_purge AS (
        UPDATE purge_epoch SET epoch = epoch + 1 RETURNING epoch
      )
      INSERT INTO user_purge_generations (user_digest, generation)
      SELECT $digest, epoch FROM next_purge
      ON CONFLICT (user_digest) DO UPDATE SET generation = EXCLUDED.generation
    `, { digest: userDigest(userId) })
  }

  return {
    query, findMemory, readMemory, readScope, listSelected, listConflicts, searchVectors,
    listScope: (scope, now) => listSelected({ ...scope, mode: 'exact' }, now),
    generation, readPurgeEpoch, readReplay, saveReplay, saveEvent, saveMemory, appendEvidence,
    saveVersion, saveEmbedding, replaceConflicts, saveTransition, readCompletedTransitions,
    clearPendingTransitions, removeMutationReplays, removeMemory, purgeUser,
  }
}

export function createStore(databaseUrl) {
  const sequelize = new Sequelize(databaseUrl, { dialect: 'postgres', logging: false })
  const connection = makeConnection(sequelize)
  let admission = Promise.resolve()

  // Complete earlier receipt reads before a local purge can advance the epoch.
  function orderPurge(operation) {
    const result = admission.then(operation)
    admission = result.catch(() => {})
    return result
  }

  async function snapshot(operation) {
    return sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ }, async (transaction) => {
      const reader = makeConnection(sequelize, transaction)
      await reader.query('SET TRANSACTION READ ONLY')
      return operation(reader)
    })
  }

  async function writeUser(userId, operation) {
    return sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, async (transaction) => {
      const writer = makeConnection(sequelize, transaction)
      await writer.query('SELECT pg_advisory_xact_lock(hashtextextended($digest, 0))', { digest: userDigest(userId) })
      return operation(writer)
    })
  }

  return {
    sequelize,
    snapshot,
    writeUser,
    capturePurgeEpoch: () => orderPurge(connection.readPurgeEpoch),
    orderPurge,
    findMemory: (id, now) => snapshot((reader) => reader.findMemory(id, now)),
    listScope: (scope, now) => snapshot((reader) => reader.listScope(scope, now)),
    listSelected: (scope, now) => snapshot((reader) => reader.listSelected(scope, now)),
    listConflicts: connection.listConflicts,
    searchVectors: connection.searchVectors,
    close: () => sequelize.close(),
  }
}

export async function migrate(store) {
  const sequelize = store.sequelize ?? store
  await sequelize.transaction(async (transaction) => {
    const connection = makeConnection(sequelize, transaction)
    await connection.query('SELECT pg_advisory_xact_lock(2718281828)')
    await connection.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())
    `)
    const [applied] = await connection.query('SELECT version FROM schema_migrations')
    const versions = new Set(applied.map(({ version }) => version))
    for (const migration of [initialSchema, purgeAndTransitions]) {
      if (!versions.has(migration.version)) {
        await connection.query(migration.up)
        await connection.query('INSERT INTO schema_migrations (version) VALUES ($version)', { version: migration.version })
      }
    }
  })
}
