import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { test } from 'node:test'
import { EngineError } from '../src/errors.js'
import { createIngestion, requestDigest } from '../src/ingestion.js'
import { createMutations } from '../src/mutations.js'
import { createOpenAIProvider } from '../src/provider.js'
import { createScratchDatabase } from '../src/scratch-database.js'
import { createApp } from '../src/server.js'
import { migrate } from '../src/store.js'
import { assistantTurn, candidate, dbFixture, preference, testDatabaseUrl, userTurn, vector } from './db-fixtures.js'

const setup = dbFixture()
const empty = { users: 0, events: 0, memories: 0, replays: 0, evidence: 0, versions: 0, conflicts: 0, embeddings: 0 }

test('serves Swagger, memory inspection, and structured retrieval with a blank OpenAI key', async t => {
  const h = setup()
  const memoryId = await h.seed('I prefer JavaScript.')
  const provider = createOpenAIProvider({ apiKey: '', textModel: 'fixture-text-model', embeddingModel: 'fixture-embedding-model' })
  const app = await createApp({ store: h.store, provider, clock: h.clock, port: 0 })
  t.after(() => app.stop())
  await app.initialize()

  const swagger = await app.inject('/swagger.json')
  assert.equal(swagger.statusCode, 200)
  const memory = await app.inject(`/v1/memories/${memoryId}`)
  assert.equal(memory.statusCode, 200)
  assert.equal(memory.result.id, memoryId)
  assert.equal(memory.result.evidence[0].excerpt, 'I prefer JavaScript.')

  const rejected = await app.inject({ method: 'POST', url: '/v1/events', payload: h.payload(userTurn('I prefer TypeScript.')) })
  assert.equal(rejected.statusCode, 503)
  assert.equal(rejected.result.error.code, 'OPENAI_NOT_CONFIGURED')

  const retrieved = await app.inject({ method: 'POST', url: '/v1/context/retrieve', payload: { ...h.scope, query: 'JavaScript' } })
  assert.equal(retrieved.statusCode, 200)
  assert.match(retrieved.headers['x-request-id'], /^req_/)
  assert.deepEqual(retrieved.result, {
    context: [{
      memoryId, category: 'preferences', content: 'I prefer JavaScript.', confidence: 0.96, sourceType: 'explicit',
    }],
    warnings: [{ code: 'SEMANTIC_SEARCH_UNAVAILABLE' }],
  })
  const { ContextPackage, RetrievedMemory } = swagger.result.components.schemas
  assert.deepEqual(Object.keys(retrieved.result), ContextPackage.required)
  assert.deepEqual(Object.keys(retrieved.result.context[0]), RetrievedMemory.required)
})

test('commits event metadata for an empty extraction and avoids embedding', async () => {
  const h = setup()
  const request = h.payload(userTurn('Yes.'))
  const key = { idempotencyKey: 'confirm-without-context' }
  const result = await h.ingest(request, key)
  assert.equal(result.statusCode, 201)
  assert.deepEqual(result.body.memoryIds, [])
  assert.deepEqual(result.body.profileFields, {})
  assert.deepEqual(await h.ingest(request, key), result)
  assert.deepEqual(h.calls.map(({ operation }) => operation), ['extraction'])
  assert.deepEqual(await h.durableRecords(), { ...empty, users: 1, events: 1, replays: 1 })
  const [rows] = await h.store.sequelize.query('SELECT * FROM conversation_events WHERE id = $id', {
    bind: { id: result.body.eventId }
  })
  assert.deepEqual(Object.keys(rows[0]).sort(), [
    'application_id', 'id', 'input_type', 'observed_at', 'received_at', 'time_zone', 'user_id'
  ])
})

test('message events return the documented fields for eligible memories in the receipt', async t => {
  const h = setup()
  const application = { applicationId: 'ide' }
  const unrelated = await h.seed('I prefer Ruby for support.', { claim: preference('Ruby', { task: 'support' }) }, application)
  await h.seed('I prefer Go for deployment.', { claim: preference('Go', { task: 'deployment' }) }, application)
  await h.seed('I prefer Python for the Atlas backend.', { claim: preference('Python') })
  const hidden = 'I prefer Python for documentation.'
  const hiddenClaim = preference('Python', { task: 'documentation' })
  const suppressed = await h.seed(hidden, { claim: hiddenClaim }, application)
  await h.mutations.suppress(suppressed)

  const statements = [
    ['I prefer TypeScript for the Atlas backend.', { claim: preference('TypeScript'), confidence: 1 }],
    ['I prefer JavaScript alongside other languages for tests.', {
      claim: { ...preference('JavaScript', { task: 'tests' }), cardinality: 'multiple' },
    }],
    ['I do not prefer PHP for maintenance.', { claim: { ...preference('PHP', { task: 'maintenance' }), negated: true } }],
    ['I prefer TypeScript for deployment.', { claim: preference('TypeScript', { task: 'deployment' }) }],
    ['I preferred Java for migration until today.', {
      claim: preference('Java', { task: 'migration' }),
      validFrom: { kind: 'instant', value: '2026-11-28T00:00:00Z' },
      validUntil: { kind: 'instant', value: h.clock().toISOString() },
    }],
    ['I will prefer Lua for automation starting tomorrow.', {
      claim: preference('Lua', { task: 'automation' }), validFrom: { kind: 'date', value: '2026-11-30' },
    }],
    ['For reports I usually choose R.', {
      claim: preference('R', { task: 'reporting' }), sourceType: 'inferred', confidence: 0.85,
    }],
    [hidden, { claim: hiddenClaim }],
  ]
  h.setCandidates(...statements.map(([excerpt, fields], index) => candidate(excerpt, {
    ...fields, conversation: { primary: { turnRef: `turn_${index + 1}`, excerpt }, context: [] },
  })))
  const app = await createApp({ store: h.store, provider: h.provider, clock: h.clock, port: 0, minConfidence: 0.9 })
  t.after(() => app.stop())
  const payload = { ...h.payload(...statements.map(([excerpt]) => userTurn(excerpt))), ...application }
  const event = await app.inject({ method: 'POST', url: '/v1/events', payload })
  assert.equal(event.statusCode, 201, event.payload)
  const { memoryIds, profileFields } = event.result
  assert.equal(memoryIds.length, statements.length)
  assert.equal(memoryIds.at(-1), suppressed)
  const [backend, tests, maintenance] = memoryIds
  assert.deepEqual(profileFields, {
    preferredLanguage: [
      { memoryId: backend, value: 'TypeScript', qualifiers: { project: 'Atlas', task: 'backend' }, sourceType: 'explicit', confidence: 1 },
      { memoryId: tests, value: 'JavaScript', qualifiers: { task: 'tests' }, cardinality: 'multiple', sourceType: 'explicit', confidence: 0.96 },
      { memoryId: maintenance, value: 'PHP', qualifiers: { task: 'maintenance' }, negated: true, sourceType: 'explicit', confidence: 0.96 },
    ],
  })

  const profile = await app.inject(`/v1/users/${h.scope.userId}/profile?applicationId=ide`)
  assert.equal(profile.statusCode, 200)
  assert.deepEqual(new Set(profile.result.memories.map(({ id }) => id)), new Set([backend, tests, maintenance, unrelated]))
  assert.deepEqual(profile.result.warnings, [{ code: 'UNRESOLVED_MEMORY_CONFLICT' }])

  const { result: swagger } = await app.inject('/swagger.json?tags=Ingestion')
  const schemas = swagger.components.schemas
  const resolve = schema => schema.$ref ? schemas[schema.$ref.split('/').at(-1)] : schema
  const response = resolve(swagger.paths['/v1/events'].post.responses[201].content['application/json'].schema)
  const dictionary = resolve(response.properties.profileFields)
  const group = resolve(dictionary.additionalProperties)
  const field = resolve(group.items)
  assert.deepEqual(response.required, ['eventId', 'memoryIds'])
  assert.equal(dictionary.type, 'object')
  assert.equal(dictionary.properties, undefined)
  assert.equal(group.type, 'array')
  assert.equal(group.minItems, 1)
  assert.deepEqual(field.required, ['memoryId', 'value', 'qualifiers', 'sourceType', 'confidence'])
  assert.deepEqual(resolve(field.properties.qualifiers).additionalProperties, { type: 'string', nullable: true, pattern: '\\S' })
  assert.deepEqual(profileFields.preferredLanguage[0], { ...response.example.profileFields.preferredLanguage[0], memoryId: backend })
})

test('malformed OpenAI extraction matches Swagger and leaves ingestion retryable', async t => {
  const h = setup()
  const excerpt = 'I prefer JavaScript.'
  const calls = []
  let modelOutput = '{'
  const provider = createOpenAIProvider({
    textModel: 'fixture-text-model', embeddingModel: 'fixture-embedding-model',
    apiKey: 'fixture', baseURL: 'http://127.0.0.1:1/v1',
    fetch: async url => {
      const path = new URL(url).pathname
      calls.push(path)
      if (path === '/v1/responses') {
        return Response.json({
          object: 'response', status: 'completed', model: 'fixture',
          output: [{ type: 'message', content: [{ type: 'output_text', text: modelOutput }] }]
        })
      }
      assert.equal(path, '/v1/embeddings')
      return Response.json({ data: [{ index: 0, embedding: vector(excerpt) }] })
    }
  })
  const app = await createApp({ store: h.store, provider, clock: h.clock, port: 0 })
  t.after(() => app.stop())
  await app.initialize()
  const request = { method: 'POST', url: '/v1/events', headers: { 'idempotency-key': 'parse-retry' }, payload: h.payload(userTurn(excerpt)) }
  const rejected = await app.inject(request)
  const { result: { paths } } = await app.inject('/swagger.json')
  const documented = paths['/v1/events'].post.responses['502'].content['application/json'].examples.engineError.value
  assert.equal(rejected.statusCode, 502, rejected.payload)
  assert.equal(rejected.result.error.code, 'UNUSABLE_MODEL_OUTPUT')
  assert.deepEqual(rejected.result, documented)
  assert.match(rejected.headers['x-request-id'], /^req_/)
  assert.deepEqual(calls, ['/v1/responses'])
  assert.deepEqual(await h.durableRecords(), empty)

  const { claim, ...memory } = candidate(excerpt)
  modelOutput = JSON.stringify({ candidates: [{
    ...memory,
    claim: { ...claim, qualifiers: Object.entries(claim.qualifiers).map(([name, value]) => ({ name, value })),
      negated: false, cardinality: 'single' },
    profile: null, validFrom: null, validUntil: null, replacement: null
  }] })
  const retry = await app.inject(request)
  assert.equal(retry.statusCode, 201, retry.payload)
  assert.equal(retry.result.memoryIds.length, 1)
  const replay = await app.inject(request)
  assert.equal(replay.statusCode, 201, replay.payload)
  assert.deepEqual(replay.result, retry.result)
  assert.deepEqual(calls, ['/v1/responses', '/v1/responses', '/v1/embeddings'])
  assert.deepEqual(await h.durableRecords(), { ...empty, users: 1, events: 1, replays: 1, memories: 1, evidence: 1, embeddings: 1 })
})

test('canonical replays preserve the array order and exact application scope', async () => {
  const h = setup()
  const key = { idempotencyKey: 'shared' }
  const request = {
    ...h.payload(userTurn('I prefer JavaScript.'), assistantTurn('Understood.')),
    applicationId: 'a',
    observedAt: '2026-11-25T00:00:00Z'
  }
  h.setCandidates(candidate('I prefer JavaScript.'))
  const first = await h.ingest(request, key)
  const reordered = {
    observedAt: request.observedAt, messages: request.messages.map(({ content, role }) => ({ content, role })),
    userId: request.userId, applicationId: request.applicationId
  }
  assert.deepEqual(await h.ingest(reordered, key), first)
  await assert.rejects(h.ingest({ ...request, messages: [...request.messages].reverse() }, key), {
    statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT'
  })
  const second = await h.ingest({ ...request, applicationId: 'b' }, key)
  assert.notEqual(first.body.eventId, second.body.eventId)
  assert.notEqual(first.body.memoryIds[0], second.body.memoryIds[0])
  assert.equal((await h.durableRecords()).events, 2)
})

test('concurrent matching keys produce one committed response and a single memory', async () => {
  const h = setup()
  const request = h.payload(userTurn('I prefer JavaScript.'))
  h.setCandidates(candidate('I prefer JavaScript.'))
  const options = { idempotencyKey: 'single-commit' }
  const [first, second] = await Promise.all([h.ingest(request, options), h.ingest(request, options)])
  assert.deepEqual(first, second)
  const target = JSON.stringify([h.scope.userId, null])
  const record = await h.store.snapshot(reader => reader.readReplay('ingest', target, options.idempotencyKey))
  assert.deepEqual(record.body, { eventId: first.body.eventId, memoryIds: first.body.memoryIds })
  assert.deepEqual(await h.durableRecords(), {
    ...empty, users: 1, events: 1, replays: 1, memories: 1, evidence: 1, embeddings: 1
  })
})

test('replays a legacy receipt with current fields after correction and deletion', async () => {
  const h = setup()
  const excerpt = 'I prefer JavaScript.'
  const request = h.payload(userTurn(excerpt))
  h.setCandidates(candidate(excerpt))
  const { body: { eventId, memoryIds } } = await h.ingest(request)
  const receipt = { eventId, memoryIds }
  const statusCode = 201
  const [memoryId] = memoryIds
  const key = 'legacy-message-receipt'
  const target = JSON.stringify([h.scope.userId, null])
  const digest = requestDigest(request)
  await h.store.writeUser(h.scope.userId, writer => writer.saveReplay({
    ...h.scope, operation: 'ingest', target, key, digest, statusCode, body: receipt,
  }))
  const replay = () => h.ingest(request, { idempotencyKey: key })
  h.calls.length = 0
  const first = await replay()
  assert.deepEqual(first, {
    statusCode,
    body: { ...receipt, profileFields: { preferredLanguage: [{
      memoryId, value: 'JavaScript', qualifiers: { project: 'Atlas', task: 'backend' }, sourceType: 'explicit', confidence: 0.96,
    }] } },
  })
  assert.deepEqual(h.calls, [])

  await h.mutations.patch(memoryId, { content: 'I prefer TypeScript.', claim: preference('TypeScript') })
  h.calls.length = 0
  assert.deepEqual(await replay(), {
    statusCode,
    body: { ...receipt, profileFields: { preferredLanguage: [{
      ...first.body.profileFields.preferredLanguage[0], value: 'TypeScript', confidence: 1,
    }] } },
  })
  await h.mutations.deleteMemory(memoryId)
  assert.deepEqual(await replay(), { statusCode, body: { ...receipt, profileFields: {} } })
  assert.deepEqual(h.calls, [])
  assert.deepEqual(await h.store.snapshot(reader => reader.readReplay('ingest', target, key)), {
    digest, statusCode, body: receipt,
  })
})

test('conversation citation errors fail the whole attempt before embedding and can retry', async () => {
  const h = setup()
  const excerpt = 'I prefer JavaScript.'
  const request = h.payload(userTurn(excerpt), assistantTurn('Is TypeScript your preference?'))
  const options = { idempotencyKey: 'check-citations' }
  const valid = candidate(excerpt)
  const invalidConversation = [
    null,
    { primary: { turnRef: 'turn_3', excerpt }, context: [] },
    { primary: { turnRef: 'turn_1', excerpt: '' }, context: [] },
    { primary: { turnRef: 'turn_1', excerpt: 'I prefer Java.' }, context: [] },
    { primary: { turnRef: 'turn_2', excerpt: request.messages[1].content }, context: [] }
  ]
  const invalid = invalidConversation.map(conversation => candidate(excerpt, { conversation }))
  invalid.push(candidate(excerpt, { sourceType: 'confirmed' }))
  invalid.push(candidate(excerpt, {
    sourceType: 'confirmed',
    conversation: { ...valid.conversation, context: [{ turnRef: 'turn_2', excerpt: request.messages[1].content }] }
  }))
  for (const rejected of invalid) {
    h.setCandidates(valid, rejected)
    await assert.rejects(h.ingest(request, options), { statusCode: 502 })
    assert.deepEqual(await h.durableRecords(), empty)
  }
  assert.equal(h.calls.filter(({ operation }) => operation === 'embedding').length, 0)
  h.setCandidates(valid)
  assert.equal((await h.ingest(request, options)).statusCode, 201)
  assert.equal(h.calls.filter(({ operation }) => operation === 'extraction').length, invalid.length + 1)
})

test('profile citations resolve nested pointers, and profile inference is discarded', async t => {
  const h = setup()
  const profileFields = {
    'preferred/language': ['TypeScript'],
    '~about': 'I know Python and I maintain Atlas.'
  }
  const request = { ...h.scope, profileFields, observedAt: '2026-11-26T05:00:00Z' }
  const direct = candidate('Prefers TypeScript', {
    claim: preference('TypeScript'), conversation: null, confidence: 0.4,
    profile: { kind: 'direct', fields: [{ path: '/preferred~1language/0', value: 'TypeScript' }] }
  })
  const skill = candidate('Knows Python', {
    category: 'skills', importance: 'medium', confidence: 0.93, conversation: null,
    claim: { relationship: 'skillMembership', qualifiers: { skill: 'Python' }, value: true },
    profile: { kind: 'prose', fields: [{ path: '/~0about', excerpt: 'I know Python' }] }
  })
  const project = candidate('Maintains Atlas', {
    category: 'projects', confidence: 0.97, conversation: null,
    claim: { relationship: 'maintainsProject', qualifiers: {}, value: 'Atlas' },
    profile: { kind: 'prose', fields: [{ path: '/~0about', excerpt: 'I maintain Atlas' }] }
  })
  const inferred = { ...project, content: 'Prefers large projects', sourceType: 'inferred' }
  const options = { idempotencyKey: 'profile-retry' }
  for (const profile of [
    null,
    { kind: 'direct', fields: [{ path: '/missing', value: 'TypeScript' }] },
    { kind: 'direct', fields: [{ path: '/preferred~1language/0', value: 'JavaScript' }] },
    { kind: 'prose', fields: [{ path: '/~0about', value: profileFields['~about'] }] },
    { kind: 'prose', fields: [{ path: '/~0about', excerpt: 'I maintain Hermes' }] }
  ]) {
    h.setCandidates(direct, { ...skill, profile })
    await assert.rejects(h.ingest(request, options), { statusCode: 502 })
    assert.deepEqual(await h.durableRecords(), empty)
  }
  assert.equal(h.calls.filter(({ operation }) => operation === 'embedding').length, 0)
  h.setCandidates(direct, skill, project, inferred)
  const app = await createApp({ store: h.store, provider: h.provider, clock: h.clock, port: 0 })
  t.after(() => app.stop())
  const { statusCode, result: body } = await app.inject({
    method: 'POST', url: '/v1/events', payload: request, headers: { 'Idempotency-Key': options.idempotencyKey },
  })
  assert.equal(statusCode, 201)
  assert.deepEqual(Object.keys(body).sort(), ['eventId', 'memoryIds'])
  assert.deepEqual(await h.ingest(request, options), { statusCode, body })
  assert.equal(body.memoryIds.length, 3)
  const memories = await Promise.all(body.memoryIds.map(id => h.store.findMemory(id, h.clock())))
  assert.deepEqual(memories.map(({ confidence, importance }) => [confidence, importance]), [[1, 'medium'], [0.93, 'medium'], [0.97, 'high']])
  assert.deepEqual(memories[0].evidence[0].fields, [{ path: '/preferred~1language/0', value: 'TypeScript' }])
  assert.deepEqual(memories[1].evidence[0].fields, [{ path: '/~0about', excerpt: 'I know Python' }])
  for (const { evidence: [record] } of memories) {
    assert.equal(record.sourceType, 'explicit')
    assert.equal(record.evidenceAuthority, 'explicit')
    assert.equal(record.extractionModelId, 'fixture')
    assert.equal(record.promptVersion, 'v1')
    assert.equal(record.observedAt, '2026-11-26T05:00:00.000Z')
  }
})

test('a provider failure and a database failure both leave ingestion retryable from the beginning', async () => {
  const h = setup()
  const excerpt = 'I prefer JavaScript.'
  const request = h.payload(userTurn(excerpt))
  const options = { idempotencyKey: 'embedding-and-SQL-retry' }
  h.setCandidates(candidate(excerpt))
  const originalEmbed = h.provider.embed
  const upstream = new EngineError(504, 'OPENAI_TIMEOUT', 'Test deadline')
  let failProvider = true
  h.provider.embed = async (texts) => {
    const embeddings = await originalEmbed(texts)
    if (failProvider) throw upstream
    return embeddings
  }
  let writeAttempts = 0
  let failSql = true
  const store = {
    ...h.store,
    writeUser: (userId, perform) => {
      writeAttempts++
      return h.store.writeUser(userId, (writer) => perform({
        ...writer,
        async saveEmbedding(id, embedding) {
          await writer.saveEmbedding(id, embedding)
          if (failSql) {
            await writer.query('SELECT CAST(\'rollback-test\' AS integer)')
          }
        }
      }))
    }
  }
  const ingest = createIngestion({ store, provider: h.provider, clock: h.clock })
  await assert.rejects(ingest(request, options), error => error === upstream)
  assert.equal(writeAttempts, 0)
  assert.deepEqual(await h.durableRecords(), empty)
  failProvider = false
  await assert.rejects(ingest(request, options), { name: 'SequelizeDatabaseError' })
  assert.equal(writeAttempts, 1)
  assert.deepEqual(await h.durableRecords(), empty)
  failSql = false
  const result = await ingest(request, options)
  assert.equal(result.statusCode, 201)
  assert.deepEqual(await ingest(request, options), result)
  assert.equal(writeAttempts, 2)
  assert.deepEqual(h.calls.map(({ operation }) => operation), Array(3).fill(['extraction', 'embedding']).flat())
  assert.deepEqual(await h.durableRecords(), {
    ...empty, users: 1, events: 1, replays: 1, memories: 1, evidence: 1, embeddings: 1
  })
})

test('purge fences an in-flight provider call and previously erased keys start fresh', async () => {
  const h = setup()
  const excerpt = 'I prefer JavaScript.'
  const request = h.payload(userTurn(excerpt))
  const committedKey = { idempotencyKey: 'previously-committed' }
  h.setCandidates(candidate(excerpt))
  const first = await h.ingest(request, committedKey)
  const extractor = h.provider.extractClaims
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  h.provider.extractClaims = async (input) => {
    started.resolve()
    await gate.promise
    return extractor(input)
  }
  const stale = h.ingest(request, { idempotencyKey: 'purged-while-pending' })
  await started.promise
  try {
    await h.mutations.purge(h.scope.userId)
  } finally {
    gate.resolve()
  }
  await assert.rejects(stale, { statusCode: 409, code: 'INGESTION_INVALIDATED_BY_PURGE' })
  assert.deepEqual(await h.durableRecords(), empty)
  const fresh = await h.ingest(request, committedKey)
  assert.notEqual(fresh.body.eventId, first.body.eventId)
  assert.notEqual(fresh.body.memoryIds[0], first.body.memoryIds[0])
})

test('a purge waits for an earlier receipt read and fences the request before its body arrives', { timeout: 5_000 }, async t => {
  const h = setup()
  const excerpt = 'I prefer JavaScript.'
  h.setCandidates(candidate(excerpt))
  const payload = h.payload(userTurn(excerpt))
  const key = 'in-flight-before-body'
  const first = await h.ingest(payload, { idempotencyKey: key })
  h.calls.length = 0
  const captureStarted = Promise.withResolvers()
  const releaseCapture = Promise.withResolvers()
  const purgeQueued = Promise.withResolvers()
  let purgeWriteStarted = false
  const store = {
    ...h.store,
    orderPurge(operation) {
      const pending = h.store.orderPurge(operation)
      purgeQueued.resolve()
      return pending
    },
    writeUser(userId, operation) {
      purgeWriteStarted = true
      return h.store.writeUser(userId, operation)
    }
  }
  const app = await createApp({ store, provider: h.provider, clock: h.clock, port: 0 })
  await app.start()
  const hookName = 'delay-ingestion-receipt'
  h.store.sequelize.addHook('beforeQuery', hookName, async ({ transaction }) => {
    if (!transaction) {
      captureStarted.resolve()
      await releaseCapture.promise
    }
  })
  const body = JSON.stringify(payload)
  const client = httpRequest(`${app.info.uri}/v1/events`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Idempotency-Key': key
    }
  })
  const response = once(client, 'response').then(async ([incoming]) => {
    let json = ''
    incoming.setEncoding('utf8')
    for await (const chunk of incoming) json += chunk
    return { statusCode: incoming.statusCode, code: JSON.parse(json).error?.code }
  })
  response.catch(() => {})
  t.after(() => {
    releaseCapture.resolve()
    h.store.sequelize.removeHook('beforeQuery', hookName)
    client.destroy()
    return app.stop()
  })
  client.flushHeaders()
  await captureStarted.promise
  const purge = app.inject({ method: 'DELETE', url: `/v1/users/${h.scope.userId}/memories` })
  await purgeQueued.promise
  assert.equal(purgeWriteStarted, false)
  releaseCapture.resolve()
  assert.equal((await purge).statusCode, 204)
  client.end(body)
  assert.deepEqual(await response, { statusCode: 409, code: 'INGESTION_INVALIDATED_BY_PURGE' })
  assert.deepEqual(h.calls, [])
  assert.deepEqual(await h.durableRecords(), empty)
  const retry = await app.inject({ method: 'POST', url: '/v1/events', headers: { 'Idempotency-Key': key }, payload })
  assert.equal(retry.statusCode, 201, retry.payload)
  assert.notEqual(retry.result.eventId, first.body.eventId)
})

test('the first generation check rejects only committed purges for the request user', { timeout: 5_000 }, async t => {
  for (const scenario of ['same user', 'different user', 'rolled back']) {
    await t.test(scenario, async subtest => {
      const h = setup()
      const excerpt = 'I prefer JavaScript.'
      h.setCandidates(candidate(excerpt))
      const payload = h.payload(userTurn(excerpt))
      const existingKey = { idempotencyKey: 'before-rollback' }
      const existing = scenario === 'rolled back' ? await h.ingest(payload, existingKey) : null
      const preflightStarted = Promise.withResolvers()
      const releasePreflight = Promise.withResolvers()
      let delayPreflight = true
      let failPurge = scenario === 'rolled back'
      const store = {
        ...h.store,
        async snapshot(operation) {
          if (delayPreflight) {
            delayPreflight = false
            preflightStarted.resolve()
            await releasePreflight.promise
          }
          return h.store.snapshot(operation)
        },
        writeUser(userId, operation) {
          return h.store.writeUser(userId, async writer => {
            const result = await operation(writer)
            if (failPurge) throw new Error('Rollback purge fixture')
            return result
          })
        }
      }
      const app = await createApp({ store, provider: h.provider, clock: h.clock, port: 0 })
      subtest.after(() => app.stop())
      const previousEpoch = BigInt(await h.store.capturePurgeEpoch())
      const pending = app.inject({ method: 'POST', url: '/v1/events', payload })
      const purgeUserId = scenario === 'different user' ? `${h.scope.userId}_other` : h.scope.userId
      await preflightStarted.promise
      try {
        const purge = await app.inject({ method: 'DELETE', url: `/v1/users/${purgeUserId}/memories` })
        assert.equal(purge.statusCode, failPurge ? 500 : 204)
        assert.equal(BigInt(await h.store.capturePurgeEpoch()), previousEpoch + (failPurge ? 0n : 1n))
      } finally {
        failPurge = false
        releasePreflight.resolve()
      }
      const result = await pending
      if (scenario === 'same user') {
        assert.equal(result.statusCode, 409, result.payload)
        assert.equal(result.result.error.code, 'INGESTION_INVALIDATED_BY_PURGE')
        assert.deepEqual(h.calls, [])
        assert.deepEqual(await h.durableRecords(), empty)
      } else {
        assert.equal(result.statusCode, 201, result.payload)
        assert.equal((await h.durableRecords()).events, existing ? 2 : 1)
        if (existing) assert.deepEqual(await h.ingest(payload, existingKey), existing)
      }
    })
  }
})

test('migration initializes the purge epoch from existing generations', async t => {
  const { store, close } = await createScratchDatabase(testDatabaseUrl())
  t.after(close)
  await store.sequelize.query(`
    ALTER TABLE memory_transitions DROP COLUMN provisional;
    DROP TABLE purge_epoch;
    DELETE FROM schema_migrations WHERE version = 2;
    INSERT INTO user_purge_generations (user_digest, generation)
    VALUES ('old-digest', 7), ('newer-digest', 12);
  `)
  await migrate(store)
  assert.equal(await store.capturePurgeEpoch(), '12')
  const mutations = createMutations({ store })
  assert.equal((await mutations.purge('migration-test')).statusCode, 204)
  await migrate(store)
  assert.equal(await store.capturePurgeEpoch(), '13')
  const [rows] = await store.sequelize.query('SELECT generation FROM user_purge_generations ORDER BY generation')
  assert.deepEqual(rows.map(({ generation }) => generation), ['7', '12', '13'])
})

test('equivalent evidence merges by authority, confidence, stable ties, and freshness', async () => {
  const h = setup()
  const firstAt = '2026-11-21T00:00:00.000Z'
  const secondAt = '2026-11-22T00:00:00.000Z'
  const thirdAt = '2026-11-23T00:00:00.000Z'
  const latest = '2026-11-24T00:00:00.000Z'
  const explicit = 'I prefer JavaScript.'
  const proposition = 'Do you prefer JavaScript for the Atlas backend?'
  const confirmed = candidate('Yes.', {
    sourceType: 'confirmed', importance: 'low', confidence: 0.90,
    conversation: { primary: { turnRef: 'turn_2', excerpt: 'Yes.' }, context: [{ turnRef: 'turn_1', excerpt: proposition }] }
  })
  const id = await h.seed('The Atlas repo is all JavaScript.', { sourceType: 'inferred', confidence: 0.95 }, { observedAt: firstAt })
  assert.equal(await h.seed(explicit, { confidence: 0.90, importance: 'medium' }, { observedAt: secondAt }), id)
  h.setCandidates(confirmed)
  const confirmation = h.payload(assistantTurn(proposition), userTurn('Yes.', thirdAt))
  assert.deepEqual((await h.ingest(confirmation)).body.memoryIds, [id])
  assert.equal(await h.seed('Most of our backend is JavaScript.', { sourceType: 'inferred', confidence: 0.99 }, { observedAt: latest }), id)
  const memory = await h.store.findMemory(id, h.clock())
  assert.equal(memory.evidenceAuthority, 'explicit')
  assert.equal(memory.sourceType, 'explicit')
  assert.equal(memory.confidence, 0.90)
  assert.equal(memory.observedAt, thirdAt)
  assert.equal(memory.importance, 'high')
  assert.equal(memory.evidence.length, 4)
  assert.deepEqual(memory.evidence[2].context, [{ role: 'assistant', excerpt: proposition }])
  h.setCandidates({ ...confirmed, confidence: 0.95 })
  await h.ingest(confirmation)
  assert.equal((await h.store.findMemory(id, h.clock())).sourceType, 'confirmed')
})

test('relative confirmation dates use the assistant turn while evidence uses the user reply', async () => {
  const h = setup()
  const previous = await h.seed('I prefer JavaScript.', {}, { observedAt: '2026-11-20T12:00:00Z' })
  const proposition = 'Did you switch Atlas from JavaScript to TypeScript yesterday?'
  const excerpt = 'Yes, for the backend.'
  h.setCandidates(candidate(excerpt, {
    claim: preference('TypeScript'), sourceType: 'confirmed', content: 'Prefers TypeScript for the Atlas backend',
    validFrom: { kind: 'relativeDays', value: -1, turnRef: 'turn_1' }, replacement: { fromValue: 'JavaScript' },
    conversation: { primary: { turnRef: 'turn_2', excerpt }, context: [{ turnRef: 'turn_1', excerpt: proposition }] }
  }))
  const result = await h.ingest({
    ...h.payload(assistantTurn(proposition, '2026-11-28T23:59:00Z'), userTurn(excerpt, '2026-11-29T00:01:00Z')),
    observedAt: '2026-11-29T00:10:00Z'
  })
  const replacement = await h.store.findMemory(result.body.memoryIds[0], h.clock())
  assert.equal(replacement.validFrom, '2026-11-27T00:00:00.000Z')
  assert.equal(replacement.observedAt, '2026-11-29T00:01:00.000Z')
  assert.deepEqual(replacement.claim.qualifiers, { project: 'Atlas', task: 'backend' })
  const historical = await h.store.findMemory(previous, h.clock())
  assert.equal(historical.validUntil, '2026-11-27T00:00:00.000Z')
  assert.equal(historical.status, 'superseded')
})

test('relative validity starts at local midnight when the cited day skipped midnight', async () => {
  const h = setup()
  const excerpt = 'I switched to TypeScript yesterday.'
  const observedAt = '2026-09-06T14:00:00Z'
  h.setCandidates(candidate(excerpt, {
    claim: preference('TypeScript'),
    validFrom: { kind: 'relativeDays', value: -1, turnRef: 'turn_1' }
  }))
  const { body } = await h.ingest({
    ...h.payload(userTurn(excerpt, observedAt)),
    timeZone: 'America/Santiago'
  })
  const memory = await h.store.findMemory(body.memoryIds[0], h.clock())
  assert.equal(memory.validFrom, '2026-09-05T04:00:00.000Z')
  assert.equal(memory.observedAt, '2026-09-06T14:00:00.000Z')
})

test('a late report is closed at the recorded transition even when no predecessor was known', async () => {
  const h = setup()
  const replacement = await h.seed('I switched from JavaScript to TypeScript on November 26.', {
    claim: preference('TypeScript'), replacement: { fromValue: 'JavaScript' },
    validFrom: { kind: 'date', value: '2026-11-26' }
  }, { timeZone: 'America/Chicago' })
  const repeat = await h.seed('I switched from JavaScript to TypeScript.', {
    claim: preference('TypeScript'), replacement: { fromValue: 'JavaScript' }
  })
  assert.equal(repeat, replacement)
  const late = await h.seed('I prefer JavaScript.', {}, { observedAt: '2026-11-22T10:00:00Z' })
  assert.equal((await h.store.findMemory(replacement, h.clock())).validFrom, '2026-11-26T06:00:00.000Z')
  const historical = await h.store.findMemory(late, h.clock())
  assert.equal(historical.status, 'superseded')
  assert.equal(historical.validUntil, '2026-11-26T06:00:00.000Z')
  assert.deepEqual(await h.store.listConflicts(h.scope), [])
})

test('contradictions without a confirmed transition stay active, including inferred changes and profile fields', async () => {
  const h = setup()
  await h.seed('I prefer JavaScript.')
  await h.seed('The backend only has TypeScript now.', {
    claim: preference('TypeScript'), replacement: { fromValue: 'JavaScript' }, sourceType: 'inferred', confidence: 0.55
  })
  h.setCandidates(candidate('Prefers Python', {
    claim: preference('Python'), conversation: null,
    profile: { kind: 'direct', fields: [{ path: '/preferredLanguage', value: 'Python' }] }
  }))
  await h.ingest({ ...h.scope, profileFields: { preferredLanguage: 'Python' } })
  assert.deepEqual((await h.store.listScope(h.scope, h.clock())).map(({ status }) => status), ['active', 'active', 'active'])
  assert.equal((await h.store.listConflicts(h.scope)).length, 3)
})
