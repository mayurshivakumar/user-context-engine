import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EngineError } from '../src/errors.js'
import { candidate, dbFixture, preference, userTurn } from './db-fixtures.js'

const setup = dbFixture()

test('suppression is sticky, scoped by mutation and target, and creates no version', async () => {
  const h = setup()
  const id = await h.seed('I prefer JavaScript.')
  const other = await h.seed('I prefer JavaScript for tests.', { claim: preference('JavaScript', { task: 'tests' }) })
  const options = { idempotencyKey: 'repeat-on-each-operation' }
  const firstAt = h.clock().toISOString()
  assert.equal((await h.mutations.suppress(id, options)).statusCode, 204)
  h.setTime('2026-11-30T00:20:00Z')
  assert.equal((await h.mutations.suppress(id, options)).statusCode, 204)
  assert.equal((await h.mutations.suppress(id)).statusCode, 204)
  assert.equal((await h.mutations.suppress(other, options)).statusCode, 204)
  let memory = await h.store.findMemory(id, h.clock())
  assert.equal(memory.suppressedAt, firstAt)
  assert.equal(memory.version, 1)
  assert.deepEqual(memory.versions, [])
  assert.notEqual((await h.store.findMemory(other, h.clock())).suppressedAt, firstAt)
  assert.equal(await h.seed('I still prefer JavaScript.'), id)
  const patch = { content: 'I prefer TypeScript.', claim: preference('TypeScript') }
  const result = await h.mutations.patch(id, patch, options)
  assert.deepEqual(await h.mutations.patch(id, { claim: patch.claim, content: patch.content }, options), result)
  await assert.rejects(h.mutations.patch(id, { claim: patch.claim, content: 'Something else' }, options), { statusCode: 409 })
  memory = await h.store.findMemory(id, h.clock())
  assert.equal(memory.suppressedAt, firstAt)
  assert.equal(memory.version, 2)
  assert.equal(Object.hasOwn(memory.versions[0], 'suppressedAt'), false)
  assert.equal((await h.store.listScope(h.scope, h.clock())).find(row => row.id === id).suppressedAt, firstAt)
})

test('claim correction archives previous evidence, preserves validity and importance, and refreshes conflicts', async () => {
  const h = setup()
  const id = await h.seed('I prefer JavaScript.', { sourceType: 'inferred', confidence: 0.55, importance: 'low' })
  const other = await h.seed('I prefer TypeScript.', { claim: preference('TypeScript') })
  assert.equal((await h.store.listConflicts(h.scope)).length, 1)
  const before = await h.store.findMemory(id, h.clock())
  h.setTime('2026-11-29T12:00:00Z')
  const patch = { content: 'I prefer Python.', claim: preference('Python') }
  const { body } = await h.mutations.patch(id, patch)
  assert.equal(body.id, id)
  assert.equal(body.version, 2)
  assert.equal(body.content, patch.content)
  assert.equal(body.correctedAt, h.clock().toISOString())
  assert.equal(body.validFrom, before.validFrom)
  assert.equal(body.validUntil, before.validUntil)
  assert.equal(body.importance, 'low')
  assert.equal(body.sourceType, 'explicit')
  assert.equal(body.evidenceAuthority, 'correction')
  assert.equal(body.confidence, 1)
  assert.equal(body.evidence[0].extractionMethod, 'correction')
  assert.equal(body.evidence[0].content, patch.content)
  assert.deepEqual(body.versions[0].evidence, before.evidence)
  assert.equal(body.versions[0].content, before.content)
  assert.equal((await h.store.listConflicts(h.scope)).length, 1)
  const archived = await h.mutations.patch(other, { status: 'archived' })
  assert.equal(archived.body.status, 'archived')
  assert.equal(archived.body.version, 1)
  assert.deepEqual(await h.store.listConflicts(h.scope), [])
})

test('a validity-only correction keeps inferred claim evidence and stores date evidence separately', async () => {
  const h = setup()
  const id = await h.seed('The repo is mostly JavaScript.', { sourceType: 'inferred', confidence: 0.55 })
  const before = await h.store.findMemory(id, h.clock())
  h.setTime('2026-11-29T01:00:00Z')
  const validUntil = '2026-11-30T12:00:00.000Z'
  const { body } = await h.mutations.patch(id, { validUntil })
  assert.equal(body.validUntil, validUntil)
  assert.equal(body.sourceType, 'inferred')
  assert.equal(body.evidenceAuthority, 'inferred')
  assert.equal(body.confidence, 0.55)
  assert.equal(body.version, 2)
  assert.deepEqual(body.evidence, before.evidence)
  assert.deepEqual(body.validityEvidence, [{
    validFrom: before.validFrom, validUntil, correctedAt: h.clock().toISOString(), extractionMethod: 'correction'
  }])
  assert.deepEqual(body.versions[0].evidence, before.evidence)
  assert.deepEqual(body.versions[0].validityEvidence, [])
  assert.equal(h.calls.filter(({ operation }) => operation === 'embedding').length, 1)
  await assert.rejects(h.mutations.patch(id, { validUntil: '2020-04-01T00:00:00Z' }), { statusCode: 400 })
  assert.equal((await h.store.findMemory(id, h.clock())).version, 2)
})

test('correction embedding failure leaves previous claim, version, vector, and conflict links intact', async () => {
  const h = setup()
  const id = await h.seed('I prefer JavaScript.')
  const other = await h.seed('I prefer TypeScript.', { claim: preference('TypeScript') })
  const before = await h.store.findMemory(id, h.clock())
  const links = await h.store.listConflicts(h.scope)
  const vector = await h.provider.embed([before.content])
  const scores = await h.store.searchVectors(h.scope, vector[0])
  const embed = h.provider.embed
  const failure = new EngineError(503, 'OPENAI_CONNECTION_ERROR', 'Test connection failure')
  h.provider.embed = async () => { throw failure }
  const patch = { content: 'Prefers Go for the backend', claim: preference('Go') }
  const options = { idempotencyKey: 'correction-with-transient-failure' }
  await assert.rejects(h.mutations.patch(id, patch, options), error => error === failure)
  assert.deepEqual(await h.store.findMemory(id, h.clock()), before)
  assert.deepEqual(await h.store.listConflicts(h.scope), links)
  assert.deepEqual(await h.store.searchVectors(h.scope, vector[0]), scores)
  h.provider.embed = embed
  const { body } = await h.mutations.patch(id, patch, options)
  assert.equal(body.version, 2)
  assert.equal(body.content, patch.content)
  assert.deepEqual(await h.store.listConflicts(h.scope), links)
  assert.notDeepEqual(await h.store.searchVectors(h.scope, vector[0]), scores)
  await assert.rejects(h.mutations.patch(id, { content: 'Prefers TypeScript', claim: preference('TypeScript') }), {
    statusCode: 409, details: { existingMemoryId: other }
  })
})

test('a delayed correction checks its version and preserves concurrent suppression on retry', async () => {
  const h = setup()
  const id = await h.seed('I prefer JavaScript.')
  const update = { content: 'Prefers Python for Atlas', claim: preference('Python') }
  const options = { idempotencyKey: 'slow-correction' }
  const embed = h.provider.embed
  let started = Promise.withResolvers()
  let gate = Promise.withResolvers()
  h.provider.embed = async (texts) => {
    started.resolve()
    await gate.promise
    return embed(texts)
  }
  const stale = h.mutations.patch(id, update, options)
  await started.promise
  const validUntil = '2026-12-05T10:00:00.000Z'
  try {
    assert.equal((await h.mutations.patch(id, { validUntil })).body.version, 2)
  } finally {
    gate.resolve()
  }
  await assert.rejects(stale, { statusCode: 409, code: 'MEMORY_CHANGED' })

  started = Promise.withResolvers()
  gate = Promise.withResolvers()
  const retry = h.mutations.patch(id, update, options)
  await started.promise
  try {
    await h.mutations.suppress(id)
  } finally {
    gate.resolve()
  }
  const { body } = await retry
  assert.equal(body.version, 3)
  assert.equal(body.validUntil, validUntil)
  assert.equal(body.suppressedAt, h.clock().toISOString())
})

test('a scheduled transition takes effect at midnight, and removal behaves differently on either side', async () => {
  const h = setup()
  const oldEnd = '2026-12-15T12:00:00.000Z'
  const id = await h.seed('I prefer JavaScript.', { validUntil: { kind: 'instant', value: oldEnd } })
  const switchToTypeScript = 'Starting December 1, I am switching from JavaScript to TypeScript.'
  const replacement = {
    claim: preference('TypeScript'), validFrom: { kind: 'date', value: '2026-12-01' },
    replacement: { fromValue: 'JavaScript' }
  }
  const event = { timeZone: 'America/Chicago' }
  const switchAt = '2026-12-01T06:00:00.000Z'
  let scheduled = await h.seed(switchToTypeScript, replacement, event)
  assert.equal((await h.store.findMemory(id, new Date('2026-12-01T05:59:59.999Z'))).status, 'active')
  assert.equal((await h.store.findMemory(id, new Date(switchAt))).status, 'superseded')
  assert.equal((await h.store.findMemory(id, h.clock())).validUntil, switchAt)

  await h.mutations.patch(scheduled, { status: 'archived' })
  assert.equal((await h.store.findMemory(id, new Date(switchAt))).status, 'active')
  assert.equal((await h.store.findMemory(id, h.clock())).validUntil, oldEnd)
  scheduled = await h.seed(switchToTypeScript, replacement, event)
  await h.mutations.deleteMemory(scheduled)
  assert.equal((await h.store.findMemory(id, h.clock())).validUntil, oldEnd)

  scheduled = await h.seed(switchToTypeScript, replacement, event)
  h.setTime(switchAt)
  await h.mutations.deleteMemory(scheduled)
  const historical = await h.store.findMemory(id, h.clock())
  assert.equal(historical.validUntil, switchAt)
  assert.equal(historical.status, 'superseded')
})

test('correcting a future replacement to the past closes its predecessor at the new time', async () => {
  const h = setup()
  const id = await h.seed('I prefer JavaScript.', {}, { observedAt: '2026-11-25T00:00:00Z' })
  const replacement = await h.seed('Starting December 1, I am switching to TypeScript.', {
    claim: preference('TypeScript'), validFrom: { kind: 'date', value: '2026-12-01' },
    replacement: { fromValue: 'JavaScript' }
  })
  const validFrom = '2026-11-27T10:00:00.000Z'
  const { body } = await h.mutations.patch(replacement, { validFrom })
  assert.equal(body.validFrom, validFrom)
  const former = await h.store.findMemory(id, h.clock())
  assert.equal(former.validUntil, validFrom)
  assert.equal(former.status, 'superseded')
})

test('individual deletion cascades memory data and preserves ingestion and deletion replays', async () => {
  const h = setup()
  const first = 'I prefer JavaScript.'
  const second = 'I also prefer TypeScript for the same backend.'
  h.setCandidates(candidate(first), candidate(second, {
    claim: preference('TypeScript'), conversation: { primary: { turnRef: 'turn_2', excerpt: second }, context: [] }
  }))
  const request = h.payload(userTurn(first), userTurn(second))
  const options = { idempotencyKey: 'shared-event' }
  const result = await h.ingest(request, options)
  const [id, remaining] = result.body.memoryIds
  assert.deepEqual(result.body.profileFields, {})
  const correction = { content: first, claim: preference('JavaScript') }
  await h.mutations.patch(id, correction, options)
  await h.mutations.suppress(id, options)
  let records = await h.durableRecords()
  assert.equal(records.versions, 1)
  assert.equal(records.conflicts, 1)
  assert.equal((await h.mutations.deleteMemory(id, options)).statusCode, 204)
  assert.equal((await h.mutations.deleteMemory(id, options)).statusCode, 204)
  assert.deepEqual(await h.ingest(request, options), {
    ...result,
    body: { ...result.body, profileFields: { preferredLanguage: [{
      memoryId: remaining, value: 'TypeScript', qualifiers: { project: 'Atlas', task: 'backend' }, sourceType: 'explicit', confidence: 0.96,
    }] } },
  })
  assert.equal(await h.store.findMemory(id, h.clock()), null)
  assert.equal((await h.store.findMemory(remaining, h.clock())).content, second)
  await assert.rejects(h.mutations.patch(id, correction, options), { statusCode: 404 })
  await assert.rejects(h.mutations.suppress(id, options), { statusCode: 404 })
  records = await h.durableRecords()
  assert.deepEqual(records, {
    users: 1, events: 1, memories: 1, replays: 2, evidence: 1, versions: 0, conflicts: 0, embeddings: 1
  })
  await assert.rejects(h.mutations.deleteMemory(id), { statusCode: 404 })
})

test('user purge removes all scopes and committed replays and every new call acts on current data', async () => {
  const h = setup()
  const other = setup()
  const retained = await other.seed('I prefer JavaScript.')
  const ids = []
  for (const applicationId of [undefined, 'app-one', 'app-two']) {
    ids.push(await h.seed('I prefer JavaScript.', {}, { applicationId }, { idempotencyKey: 'once-per-scope' }))
  }
  await h.mutations.patch(ids[0], { validUntil: '2026-12-01T00:00:00Z' })
  await h.mutations.suppress(ids[1], { idempotencyKey: 'suppress-only' })
  assert.equal((await h.mutations.purge(h.scope.userId)).statusCode, 204)
  for (const id of ids) {
    assert.equal(await h.store.findMemory(id, h.clock()), null)
  }
  assert.equal((await other.store.findMemory(retained, other.clock())).id, retained)
  for (const count of Object.values(await h.durableRecords())) {
    assert.equal(count, 0)
  }
  const newId = await h.seed('I prefer JavaScript.', {}, {}, { idempotencyKey: 'once-per-scope' })
  assert.notEqual(newId, ids[0])
  assert.equal((await h.mutations.purge(h.scope.userId)).statusCode, 204)
  assert.equal((await h.mutations.purge(h.scope.userId)).statusCode, 204)
  assert.equal(await h.store.findMemory(newId, h.clock()), null)
})
