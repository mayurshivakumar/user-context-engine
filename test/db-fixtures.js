import { randomUUID } from 'node:crypto'
import { after, before } from 'node:test'
import { QueryTypes } from 'sequelize'
import { createIngestion } from '../src/ingestion.js'
import { createMutations } from '../src/mutations.js'
import { createScratchDatabase } from '../src/scratch-database.js'

export const dimensions = 1536
export const preference = (value, qualifiers = { project: 'Atlas', task: 'backend' }) => ({
  relationship: 'preferredLanguage', qualifiers, value
})

export function vector(text) {
  const values = Array(dimensions).fill(0)
  values[0] = 1
  for (const character of text.toLowerCase()) {
    values[1 + character.charCodeAt(0) % 32]++
  }
  return values
}

export function candidate(excerpt, options = {}) {
  return {
    category: 'preferences',
    topic: 'Atlas backend',
    content: excerpt,
    claim: preference('JavaScript'),
    sourceType: 'explicit',
    confidence: 0.96,
    importance: 'high',
    conversation: { primary: { turnRef: 'turn_1', excerpt }, context: [] },
    ...options
  }
}

export const userTurn = (content, observedAt) => ({ role: 'user', content, ...(observedAt && { observedAt }) })
export const assistantTurn = (content, observedAt) => ({ role: 'assistant', content, ...(observedAt && { observedAt }) })
export const retrievedMemoryIds = ({ context }) => context.map(({ memoryId }) => memoryId)

export function testDatabaseUrl(environment = process.env) {
  const url = environment.TEST_DATABASE_URL?.trim() || environment.DATABASE_URL?.trim()
  if (!url) {
    throw new Error('Set TEST_DATABASE_URL or DATABASE_URL to run the PostgreSQL integration tests.')
  }
  return url
}

export function dbFixture() {
  let database
  before(async () => { database = await createScratchDatabase(testDatabaseUrl()) })
  after(() => database?.close())

  function setup() {
    const { store } = database
    const scope = { userId: `test_${randomUUID()}` }
    const calls = []
    let candidates = []
    let now = new Date('2026-11-29T00:20:00Z')
    const clock = () => now
    const provider = {
      async extractClaims(input) {
        calls.push({ operation: 'extraction', input })
        return { modelId: 'fixture', promptVersion: 'v1', candidates, inputTokens: 1 }
      },
      async embed(texts) {
        calls.push({ operation: 'embedding', texts })
        return texts.map(vector)
      }
    }
    const ingest = createIngestion({ store, provider, clock })
    const mutations = createMutations({ store, provider, clock })
    const payload = (...messages) => ({ ...scope, messages })
    async function seed(excerpt, options = {}, event = {}, meta = {}) {
      candidates = [candidate(excerpt, options)]
      const result = await ingest({ ...payload(userTurn(excerpt)), ...event }, meta)
      return result.body.memoryIds[0]
    }

    async function durableRecords() {
      const [counts] = await store.sequelize.query(`
        SELECT
          (SELECT count(*)::integer FROM users WHERE id = $id) AS users,
          (SELECT count(*)::integer FROM conversation_events WHERE user_id = $id) AS events,
          (SELECT count(*)::integer FROM memories WHERE user_id = $id) AS memories,
          (SELECT count(*)::integer FROM idempotency_records WHERE user_id = $id) AS replays,
          (SELECT count(*)::integer FROM memory_evidence e JOIN memories m ON m.id = e.memory_id WHERE m.user_id = $id) AS evidence,
          (SELECT count(*)::integer FROM memory_versions v JOIN memories m ON m.id = v.memory_id WHERE m.user_id = $id) AS versions,
          (SELECT count(*)::integer FROM memory_conflicts c JOIN memories m ON m.id = c.left_id WHERE m.user_id = $id) AS conflicts,
          (SELECT count(*)::integer FROM embeddings e JOIN memories m ON m.id = e.memory_id WHERE m.user_id = $id) AS embeddings
      `, { type: QueryTypes.SELECT, bind: { id: scope.userId } })
      return counts
    }

    return {
      scope, clock, provider, calls, ingest, mutations, payload, seed, store, durableRecords,
      setTime: (value) => { now = new Date(value) },
      setCandidates: (...value) => { candidates = value }
    }
  }

  return setup
}
