import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EngineError, UpstreamError } from '../src/errors.js'
import { createServer } from '../src/server.js'

const receivedAt = new Date('2026-11-29T14:45:00Z')
const messages = [{ role: 'user', content: 'I prefer TypeScript.' }]
const ingestionPayload = { userId: 'usr_route', messages }
const success = { statusCode: 201, body: { eventId: 'evt_route', memoryIds: [] } }
const deleted = { statusCode: 204 }

async function startServer(t, overrides) {
  const server = await createServer({
    port: 0,
    clock: () => receivedAt,
    ingest: async () => success,
    mutations: {
      patch: async () => ({ statusCode: 200, body: { id: 'mem_route' } }),
      suppress: async () => deleted,
      deleteMemory: async () => deleted,
      purge: async () => deleted,
    },
    retrieval: {},
    getMemory: async () => ({ id: 'mem_route' }),
    ...overrides,
  })
  await server.initialize()
  t.after(() => server.stop())
  return server
}

test('Swagger serves its interactive UI and documents all API endpoints', async t => {
  const server = await startServer(t)
  const page = await server.inject('/')
  assert.equal(page.statusCode, 200)
  assert.match(page.payload, /SwaggerUIBundle/)
  const document = await server.inject('/swagger.json')
  assert.equal(document.statusCode, 200)
  const { openapi, paths, components: { schemas } } = document.result
  assert.match(openapi, /^3\.0\./)

  const operations = [
    ['/v1/events', 'post', '201', true],
    ['/v1/context/retrieve', 'post', '200', true],
    ['/v1/users/{userId}/memories', 'get', '200'],
    ['/v1/users/{userId}/memories', 'delete', '204'],
    ['/v1/memories/{memoryId}', 'get', '200'],
    ['/v1/memories/{memoryId}', 'patch', '200', true],
    ['/v1/memories/{memoryId}', 'delete', '204'],
    ['/v1/memories/{memoryId}/suppress', 'post', '204'],
    ['/v1/users/{userId}/profile', 'get', '200'],
    ['/v1/users/{userId}/profile/summary', 'get', '200'],
  ]
  for (const [path, method, successStatus, hasBody] of operations) {
    const operation = paths[path][method]
    assert.ok(operation.responses[successStatus].description, `${method} ${path} success response`)
    assert.ok(operation.responses['400'].content['application/json'].schema, `${method} ${path} error schema`)
    assert.ok(operation.responses[successStatus].headers['X-Request-Id'], `${method} ${path} request ID`)
    if (hasBody) {
      assert.equal(operation.requestBody.required, true, `${method} ${path} requires a payload`)
      assert.ok(operation.requestBody.content['application/json'].schema, `${method} ${path} payload`)
    }
    if (successStatus !== '204') assert.ok(operation.responses[successStatus].content['application/json'].schema)
  }
  assert.ok(paths['/v1/events'].post.parameters.some(({ name, in: location }) => name === 'idempotency-key' && location === 'header'))
  assert.ok(paths['/v1/users/{userId}/memories'].get.parameters.some(({ name, in: location }) => name === 'q' && location === 'query'))
  assert.deepEqual(schemas.IngestionRequest.oneOf, [
    { required: ['messages'] }, { required: ['profileFields'] },
  ])
  assert.equal(schemas.MemoryDetail.example.evidence[0].extractionModelId, '<configured-model-id>')
  const [archive, claim, dates] = schemas.MemoryPatch.oneOf
  assert.deepEqual(archive, { required: ['status'], maxProperties: 1 })
  assert.deepEqual(claim.required, ['claim', 'content'])
  assert.deepEqual(claim.not, { required: ['status'] })
  assert.deepEqual(dates.anyOf, [{ required: ['validFrom'] }, { required: ['validUntil'] }])
  assert.deepEqual(dates.not.anyOf, [{ required: ['status'] }, { required: ['claim'] }, { required: ['content'] }])

  for (const operation of [paths['/v1/events'].post, paths['/v1/memories/{memoryId}'].patch]) {
    for (const [status, response] of Object.entries(operation.responses)) {
      if (Number(status) < 400) continue
      const json = response.content['application/json']
      assert.deepEqual(json.schema, {}, `${status} permits any upstream JSON value`)
      assert.ok(json.examples.engineError.value.error.code, `${status} engine error example`)
      assert.equal(response.headers['Retry-After'].schema.type, 'string', `${status} retry header`)
    }
  }
  assert.equal(paths['/v1/events'].post.responses.default.content['application/json'].examples.upstreamNull.value, null)
  assert.deepEqual(paths['/v1/memories/{memoryId}'].patch.responses[409].content['application/json'].examples.engineError.value.error.details, {
    existingMemoryId: 'mem_002',
  })
  const filtered = await server.inject('/swagger.json?tags=nonexistent')
  assert.equal(filtered.statusCode, 200)
  assert.match(filtered.result.openapi, /^3\.0\./)
  assert.deepEqual(filtered.result.paths, {})
})

test('Swagger matches the profile summary GET route, query and cited response examples', async t => {
  const asOf = '2026-12-29T16:00:00.000Z'
  const populated = { asOf, summary: [
    { text: 'Prefers TypeScript for the Atlas backend.', memoryIds: ['mem_101'] },
    { text: 'The Atlas backend uses Hapi and PostgreSQL.', memoryIds: ['mem_102', 'mem_103'] },
    { text: 'Prefers concise code examples.', memoryIds: ['mem_104'] },
  ], warnings: [] }
  const conflict = { asOf, summary: [], warnings: [{ code: 'UNRESOLVED_MEMORY_CONFLICT' }] }
  const calls = []
  const server = await startServer(t, { retrieval: {
    async profileSummary(userId, query) {
      calls.push({ userId, ...query })
      return query.applicationId ? populated : conflict
    },
  } })
  const swagger = await server.inject('/swagger.json?tags=Profile')
  assert.equal(swagger.statusCode, 200)
  const { paths, components: { schemas } } = swagger.result
  const resolve = schema => schema.$ref ? schemas[schema.$ref.split('/').at(-1)] : schema
  const operation = paths['/v1/users/{userId}/profile/summary'].get
  assert.equal(operation.requestBody, undefined)
  assert.deepEqual(operation.parameters.map(({ name, in: location, required }) => [name, location, !!required]), [
    ['userId', 'path', true], ['applicationId', 'query', false],
  ])
  const [{ schema: user }, { schema: application }] = operation.parameters
  assert.equal(application.type, 'string')
  assert.equal(application.pattern, '\\S')
  assert.equal(application.example, 'app_ide_assistant')

  const successResponse = operation.responses[200]
  const { schema, examples } = successResponse.content['application/json']
  const summary = resolve(schema)
  const statements = resolve(summary.properties.summary)
  const statement = resolve(statements.items)
  const ids = resolve(statement.properties.memoryIds)
  const warnings = resolve(summary.properties.warnings)
  const warning = resolve(warnings.items)
  for (const [object, fields] of [[summary, ['asOf', 'summary', 'warnings']], [statement, ['text', 'memoryIds']], [warning, ['code']]]) {
    assert.equal(object.additionalProperties, false)
    assert.deepEqual(object.required, fields)
    assert.deepEqual(Object.keys(object.properties), fields)
  }
  assert.equal(summary.properties.asOf.format, 'date-time')
  assert.equal(summary.properties.asOf.pattern, 'Z$')
  assert.equal(statements.type, 'array')
  assert.equal(statement.properties.text.pattern, '\\S')
  assert.equal(ids.type, 'array')
  assert.equal(ids.minItems, 1)
  assert.equal(resolve(ids.items).type, 'string')
  assert.equal(warnings.type, 'array')
  assert.equal(warnings.maxItems, 1)
  assert.deepEqual(resolve(warning.properties.code).enum, ['UNRESOLVED_MEMORY_CONFLICT'])
  const cacheControl = successResponse.headers['Cache-Control']
  assert.equal(cacheControl.required, true)
  assert.deepEqual(cacheControl.schema.enum, ['no-store'])
  assert.deepEqual(examples.populated.value, summary.example)

  const route = `/v1/users/${user.example}/profile/summary`
  for (const [url, example] of [[`${route}?applicationId=${application.example}`, examples.populated], [route, examples.conflict]]) {
    const response = await server.inject(url)
    assert.equal(response.statusCode, 200)
    assert.equal(response.headers['cache-control'], cacheControl.schema.enum[0])
    assert.deepEqual(response.result, example.value)
  }
  for (const url of [`${route}?applicationId=%20`, `${route}?applicationId=a&applicationId=b`, `${route}?extra=true`]) {
    const rejected = await server.inject(url)
    assert.equal(rejected.statusCode, 400, url)
  }
  const withBody = await server.inject({ method: 'GET', url: route, payload: { applicationId: application.example } })
  assert.equal(withBody.statusCode, 400)
  assert.deepEqual(calls, [{ userId: user.example, applicationId: application.example }, { userId: user.example }])
  for (const [status, code] of [[409, 'PROFILE_SUMMARY_INPUTS_CHANGED'], [502, 'UNUSABLE_MODEL_OUTPUT']]) {
    const json = operation.responses[status].content['application/json']
    assert.deepEqual(json.schema, {})
    assert.equal(json.examples.engineError.value.error.code, code)
  }
})

test('the profile summary route rejects HEAD before generating a summary', async t => {
  let summaryCalls = 0
  const server = await startServer(t, { retrieval: {
    async profileSummary() {
      summaryCalls++
      return { summary: [], warnings: [] }
    },
  } })
  const response = await server.inject({
    method: 'HEAD', url: '/v1/users/usr_route/profile/summary?applicationId=app_ide_assistant',
  })
  assert.equal(response.statusCode, 405)
  assert.equal(response.headers.allow, 'GET')
  assert.equal(response.payload, '')
  assert.equal(summaryCalls, 0)
})

test('Swagger documents closed retrieval objects and string-or-null claim qualifiers', async t => {
  const server = await startServer(t, { retrieval: { retrieve: async () => ({ context: [], warnings: [] }) } })
  for (const query of ['', '?tags=Retrieval', '?tags=Memories', '?tags=Profile']) {
    const { statusCode, result } = await server.inject(`/swagger.json${query}`)
    assert.equal(statusCode, 200)
    const { paths, components: { schemas } } = result
    const resolve = schema => schema.$ref ? schemas[schema.$ref.split('/').at(-1)] : schema
    if (query === '' || query === '?tags=Retrieval') {
      const { RetrievalRequest } = schemas
      assert.equal(RetrievalRequest.additionalProperties, false)
      assert.equal(resolve(RetrievalRequest.properties.filters).additionalProperties, false)
      assert.equal(resolve(RetrievalRequest.properties.limits).additionalProperties, false)

      const { schema, examples } = paths['/v1/context/retrieve'].post.responses[200].content['application/json']
      const contextPackage = resolve(schema)
      const context = resolve(contextPackage.properties.context)
      const memory = resolve(context.items)
      const fields = ['memoryId', 'category', 'content', 'confidence', 'sourceType']
      assert.equal(contextPackage.additionalProperties, false)
      assert.deepEqual(contextPackage.required, ['context', 'warnings'])
      assert.deepEqual(Object.keys(contextPackage.properties), contextPackage.required)
      assert.equal(context.type, 'array')
      assert.equal(resolve(contextPackage.properties.warnings).type, 'array')
      assert.equal(memory.additionalProperties, false)
      assert.deepEqual(memory.required, fields)
      assert.deepEqual(Object.keys(memory.properties), fields)
      assert.deepEqual(memory.properties.confidence, { type: 'number', minimum: 0, maximum: 1 })
      assert.deepEqual(resolve(memory.properties.sourceType).enum, ['explicit', 'confirmed', 'inferred'])
      assert.deepEqual(examples.ranked.value, contextPackage.example)
      assert.deepEqual(Object.keys(examples.ranked.value.context[0]), fields)
      assert.deepEqual(examples.ranked.value.warnings, [])
      assert.deepEqual(examples.conflict.value, { context: [], warnings: [{ code: 'UNRESOLVED_MEMORY_CONFLICT' }] })
    }
    if (query !== '?tags=Retrieval') {
      const claims = [schemas.Claim]
      if (query !== '?tags=Profile') {
        claims.push(resolve(schemas.MemoryPatch.properties.claim))
      }
      for (const claim of claims) {
        const qualifiers = resolve(claim.properties.qualifiers)
        assert.deepEqual(qualifiers.additionalProperties, { type: 'string', nullable: true, pattern: '\\S' })
        assert.equal(qualifiers.properties, undefined)
      }
    }
  }

  const retrieval = { userId: 'usr_route', query: 'Atlas' }
  for (const payload of [
    { ...retrieval, unexpected: true },
    { ...retrieval, filters: { unexpected: true } },
    { ...retrieval, limits: { unexpected: true } },
  ]) {
    const response = await server.inject({ method: 'POST', url: '/v1/context/retrieve', payload })
    assert.equal(response.statusCode, 400)
  }
  const valid = await server.inject({
    method: 'POST', url: '/v1/context/retrieve',
    payload: { ...retrieval, filters: { includeConflicts: false }, limits: { maxMemories: 1 } },
  })
  assert.equal(valid.statusCode, 200)
  assert.deepEqual(valid.result, { context: [], warnings: [] })

  for (const [qualifiers, expectedStatus] of [
    [{ project: 'Atlas', task: null }, 200],
    [{ project: 7 }, 400],
    [{ project: false }, 400],
    [{ project: {} }, 400],
    [{ project: ' ' }, 400],
    [{ ' ': 'Atlas' }, 400],
  ]) {
    const response = await server.inject({
      method: 'PATCH', url: '/v1/memories/mem_route',
      payload: { content: 'Prefers TypeScript', claim: { relationship: 'preferredLanguage', value: 'TypeScript', qualifiers } },
    })
    assert.equal(response.statusCode, expectedStatus, JSON.stringify(qualifiers))
  }
})

test('Swagger documents transport errors and preserves model-dependent routes’ upstream errors', async t => {
  let upstreamError
  const failUpstream = async () => { throw upstreamError }
  const server = await startServer(t, {
    ingest: failUpstream, mutations: { patch: failUpstream }, retrieval: { profileSummary: failUpstream },
  })
  const { result: { paths } } = await server.inject('/swagger.json')
  const operations = [
    ['/v1/events', 'post'],
    ['/v1/context/retrieve', 'post'],
    ['/v1/users/{userId}/memories', 'delete'],
    ['/v1/memories/{memoryId}', 'patch'],
    ['/v1/memories/{memoryId}', 'delete'],
    ['/v1/memories/{memoryId}/suppress', 'post'],
  ]
  const transportErrors = [
    [413, 'PAYLOAD_TOO_LARGE', 'application/json', 'x'.repeat(1024 * 1024 + 1)],
    [415, 'UNSUPPORTED_MEDIA_TYPE', 'application/x-unrecognized-test', '{}'],
  ]
  for (const [path, method] of operations) {
    const url = path.replace('{userId}', 'usr_route').replace('{memoryId}', 'mem_route')
    for (const [status, code, contentType, payload] of transportErrors) {
      const response = await server.inject({ method, url, headers: { 'content-type': contentType }, payload })
      assert.equal(response.statusCode, status, `${method} ${url}`)
      assert.equal(response.result.error.code, code)
      assert.match(response.headers['x-request-id'], /^req_/)

      const documented = paths[path][method].responses[status]
      const json = documented.content['application/json']
      assert.equal(documented.headers['X-Request-Id'].schema.type, 'string')
      assert.deepEqual(json.examples.engineError.value, response.result)
      if (path === '/v1/events' || method === 'patch') {
        assert.deepEqual(json.schema, {})
        assert.equal(documented.headers['Retry-After'].schema.type, 'string')
      } else {
        assert.deepEqual(json.schema, { $ref: '#/components/schemas/EngineError' })
      }
    }
  }

  for (const [method, url, payload] of [
    ['POST', '/v1/events', ingestionPayload],
    ['PATCH', '/v1/memories/mem_route', { status: 'archived' }],
    ['GET', '/v1/users/usr_route/profile/summary'],
  ]) {
    for (const [status, body] of [[413, ['provider payload limit']], [415, null]]) {
      upstreamError = new UpstreamError(status, { body, retryAfter: '3' })
      const response = await server.inject({ method, url, payload })
      assert.equal(response.statusCode, status)
      assert.deepEqual(JSON.parse(response.payload), body)
      assert.equal(response.headers['retry-after'], '3')
      assert.match(response.headers['x-request-id'], /^req_/)
    }
  }
})

test('HTTP request bodies follow the documented required and exclusive shapes', async t => {
  const server = await startServer(t, { retrieval: { retrieve: async () => ({ status: 'ok' }) } })
  const patchPath = '/v1/memories/mem_route'
  const operations = [
    ['POST', '/v1/events'],
    ['POST', '/v1/context/retrieve'],
    ['PATCH', patchPath],
  ]
  for (const [method, url] of operations) {
    assert.equal((await server.inject({ method, url })).statusCode, 400)
  }

  const profile = { userId: ingestionPayload.userId, profileFields: { preferredLanguage: 'TypeScript' } }
  assert.equal((await server.inject({ method: 'POST', url: '/v1/events', payload: profile })).statusCode, 201)

  const claim = { relationship: 'preferredLanguage', value: 'TypeScript', qualifiers: {} }
  const correction = { claim, content: 'Prefers TypeScript' }
  const archive = { status: 'archived' }
  const dates = { validFrom: '2026-11-25T15:30:00Z', validUntil: null }
  for (const payload of [archive, correction, dates, { ...correction, ...dates }, { validUntil: null }]) {
    assert.equal((await server.inject({ method: 'PATCH', url: patchPath, payload })).statusCode, 200)
  }
  for (const payload of [{}, { ...archive, ...dates }, { ...archive, ...correction }, { ...dates, claim }]) {
    assert.equal((await server.inject({ method: 'PATCH', url: patchPath, payload })).statusCode, 400)
  }
})

test('validates search pagination and requires claim and content together on corrections', async t => {
  const server = await startServer(t, { retrieval: {
    list: async (_, { q, limit, offset }) => ({ memories: [], q, limit, offset, total: 0 }),
    retrieve: async () => ({ status: 'ok' }),
  } })
  const path = '/v1/users/usr_route/memories'
  const search = await server.inject(`${path}?q=Atlas&limit=2&offset=1`)
  assert.equal(search.statusCode, 200)
  assert.deepEqual(search.result, { memories: [], q: 'Atlas', limit: 2, offset: 1, total: 0 })
  assert.equal((await server.inject(`${path}?limit=101`)).statusCode, 400)
  assert.equal((await server.inject({ method: 'POST', url: '/v1/context/retrieve',
    payload: { userId: 'usr_route', query: 'Atlas', limits: { maxMemories: 101 } } })).statusCode, 400)

  const url = '/v1/memories/mem_route'
  const content = 'Prefers TypeScript'
  const claim = { relationship: 'preferredLanguage', value: 'TypeScript', qualifiers: {} }
  for (const payload of [
    { content }, { claim }, { validFrom: '2026-02-30T00:00:00Z' }, { validUntil: '2026-02-30T00:00:00Z' },
  ]) {
    assert.equal((await server.inject({ method: 'PATCH', url, payload })).statusCode, 400)
  }
  assert.equal((await server.inject({ method: 'PATCH', url, payload: { content, claim } })).statusCode, 200)
})

test('ingestion validates inputs, keeps the supplied timestamps and logs only request metadata', async t => {
  const calls = []
  const logs = []
  const server = await startServer(t, {
    ingest: async (payload, meta) => {
      calls.push({ payload, meta })
      return success
    },
    log: entry => logs.push(entry),
  })

  const invalid = [
    { userId: 'usr_route' },
    { userId: 'usr_route', messages: [] },
    { userId: 'usr_route', messages: [{ role: 'assistant', content: 'Do you prefer TypeScript?' }] },
    { ...ingestionPayload, profileFields: { preferredLanguage: 'TypeScript' } },
    { ...ingestionPayload, timeZone: 'Mars/Olympus' },
    { ...ingestionPayload, observedAt: '2026-11-29' },
    { ...ingestionPayload, observedAt: '2026-02-30T00:00:00Z' },
    { ...ingestionPayload, observedAt: '0000-01-01T00:00:00Z' },
    { ...ingestionPayload, observedAt: '2026-11-29T08:30:00+16:00' },
    { ...ingestionPayload, messages: [{ ...messages[0], observedAt: '2026-02-30T00:00:00Z' }] },
  ]
  for (const payload of invalid) {
    const response = await server.inject({ method: 'POST', url: '/v1/events', payload })
    assert.equal(response.statusCode, 400)
    assert.equal(response.result.error.code, 'BAD_REQUEST')
    assert.match(response.headers['x-request-id'], /^req_/)
  }
  assert.deepEqual(calls, [])

  const payload = { ...ingestionPayload, observedAt: '2026-11-29T08:30:00-06:00', timeZone: 'America/Chicago' }
  const response = await server.inject({ method: 'POST', url: '/v1/events', headers: { 'Idempotency-Key': 'replay-1' }, payload })
  assert.equal(response.statusCode, 201)
  assert.deepEqual(response.result, success.body)
  assert.deepEqual(calls, [{ payload, meta: { idempotencyKey: 'replay-1', requestId: response.headers['x-request-id'], receivedAt } }])
  assert.equal(logs.at(-1).route, '/v1/events')
  assert.equal(logs.at(-1).requestId, response.headers['x-request-id'])
  assert.ok(logs.every(entry => !Object.hasOwn(entry, 'responseBody')))
  assert.doesNotMatch(JSON.stringify(logs), /TypeScript|usr_route|replay-1/)
})

test('includes JSON API response bodies in request logs when enabled', async t => {
  const logs = []
  const evidence = [{ role: 'user', excerpt: 'I prefer TypeScript.' }]
  const server = await startServer(t, {
    logResponseBody: true,
    log: entry => logs.push(JSON.stringify(entry)),
    retrieval: {
      retrieve: async () => ({
        context: [{
          memoryId: 'mem_route', category: 'preferences', content: 'Prefers TypeScript.\nUse it for Atlas.',
          confidence: 0.99, sourceType: 'explicit',
        }],
        warnings: [{ code: 'SEMANTIC_SEARCH_UNAVAILABLE' }],
      }),
    },
    getMemory: async id => ({ id, evidence }),
  })

  const requests = [
    [{ method: 'POST', url: '/v1/events', payload: ingestionPayload }, 201],
    [{ method: 'POST', url: '/v1/context/retrieve', payload: { userId: 'usr_route', query: 'Atlas' } }, 200],
    [{ url: '/v1/memories/mem_route' }, 200],
    [{ method: 'POST', url: '/v1/events', payload: {} }, 400],
    [{ url: '/v1/unknown' }, 404],
  ]
  for (const [request, statusCode] of requests) {
    const response = await server.inject(request)
    assert.equal(response.statusCode, statusCode, request.url)
    const entry = JSON.parse(logs.at(-1))
    assert.equal(entry.event, 'request')
    assert.equal(entry.requestId, response.headers['x-request-id'])
    assert.equal(entry.statusCode, statusCode)
    assert.deepEqual(entry.responseBody, JSON.parse(response.payload))
  }
  assert.equal(logs.length, requests.length)
})

test('logs metadata for bodyless responses and Swagger with response logging enabled', async t => {
  const logs = []
  const server = await startServer(t, { logResponseBody: true, log: entry => logs.push(entry) })

  for (const [request, statusCode] of [
    [{ method: 'HEAD', url: '/v1/memories/mem_route' }, 200],
    [{ method: 'DELETE', url: '/v1/memories/mem_route' }, 204],
    [{ url: '/swagger.json' }, 200],
    [{ url: '/' }, 200],
    [{ url: '/swaggerui/favicon-32x32.png' }, 200],
  ]) {
    const response = await server.inject(request)
    assert.equal(response.statusCode, statusCode, request.url)
    assert.equal(logs.at(-1).requestId, response.headers['x-request-id'])
    assert.equal(Object.hasOwn(logs.at(-1), 'responseBody'), false)
  }
})

test('HTTP responses preserve OpenAI errors and distinguish engine errors', async t => {
  const upstreamBody = { error: { message: 'Slow down', type: 'rate_limit' } }
  const failures = [
    [new UpstreamError(429, { body: upstreamBody, text: JSON.stringify(upstreamBody, null, 2), retryAfter: '7' }),
      429, upstreamBody, '7'],
    [new UpstreamError(401, { text: 'invalid credential' }), 401, { error: { code: 'OPENAI_HTTP_ERROR', message: 'invalid credential' } }],
    [new UpstreamError(400, { body: false, retryAfter: '2' }), 400, false, '2'],
    [new UpstreamError(502, { body: null }), 502, null],
    [new UpstreamError(503, { body: 'maintenance' }), 503, 'maintenance'],
    [new UpstreamError(422, { body: ['invalid_request', 'invalid_model'] }), 422, ['invalid_request', 'invalid_model']],
    [new EngineError(409, 'INGESTION_INVALIDATED_BY_PURGE', 'Ingestion was invalidated'), 409, {
      error: { code: 'INGESTION_INVALIDATED_BY_PURGE', message: 'Ingestion was invalidated' },
    }],
    [new Error('Sensitive provider request content'), 500, {
      error: { code: 'INTERNAL_ERROR', message: 'The engine could not complete the request' },
    }],
  ]
  let currentError
  const logs = []
  const server = await startServer(t, {
    ingest: async () => { throw currentError },
    logResponseBody: true,
    log: entry => logs.push(entry),
  })

  for (const [error, status, body, retryAfter] of failures) {
    currentError = error
    const response = await server.inject({ method: 'POST', url: '/v1/events', payload: ingestionPayload })
    assert.equal(response.statusCode, status)
    assert.deepEqual(JSON.parse(response.payload), body)
    assert.match(response.headers['x-request-id'], /^req_/)
    assert.equal(response.headers['retry-after'], retryAfter)
    assert.equal(logs.at(-1).requestId, response.headers['x-request-id'])
    assert.deepEqual(logs.at(-1).responseBody, body)
  }
})

test('memory mutation routes handle empty bodies and reject application-scoped purges', async t => {
  const purged = []
  const server = await startServer(t, { mutations: {
    suppress: async () => deleted,
    deleteMemory: async () => deleted,
    purge: async userId => {
      purged.push(userId)
      return deleted
    },
  } })
  for (const [method, url] of [
    ['POST', '/v1/memories/mem_route/suppress'],
    ['DELETE', '/v1/memories/mem_route'],
    ['DELETE', '/v1/users/usr_route/memories'],
  ]) {
    const response = await server.inject({ method, url })
    assert.equal(response.statusCode, 204)
    assert.equal(response.payload, '')
  }
  for (const request of [
    { url: '/v1/users/usr_route/memories?applicationId=app_route' },
    { url: '/v1/users/usr_route/memories', payload: { applicationId: 'app_route' } },
  ]) {
    const response = await server.inject({ method: 'DELETE', ...request })
    assert.equal(response.statusCode, 400)
  }
  assert.deepEqual(purged, ['usr_route'])
})
