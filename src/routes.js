import Joi from 'joi'
import { DateTime } from 'luxon'
import { EngineError, payloadErrors } from './errors.js'
import { CATEGORIES, isTimeZone } from './extraction.js'
import { DEFAULT_MAX_MEMORIES, DEFAULT_PAGE_LIMIT } from './retrieval.js'

const text = Joi.string().pattern(/\S/)
const timestamp = Joi.string().isoDate().pattern(/T.*(?:Z|[+-]\d{2}:\d{2})$/i)
  .custom((value, helpers) => {
    const date = DateTime.fromISO(value, { setZone: true })
    // PostgreSQL's ISO timestamp input requires a positive year and an offset under 16 hours.
    return date.isValid && date.year > 0 && Math.abs(date.offset) < 16 * 60 ? value : helpers.error('any.invalid')
  })
const userId = text.example('usr_123')
const applicationId = text.example('app_ide_assistant')
const memoryId = text.example('mem_001')
const requestId = text.example('req_456')
const scope = { userId: userId.required(), applicationId }
const userParams = Joi.object({ userId: userId.required() })
const memoryParams = Joi.object({ memoryId: memoryId.required() })
const idempotencyHeaders = Joi.object({
  'idempotency-key': text.example('atlas-event-1').description('Replays a committed result for this operation and target.'),
}).unknown(true)

const category = Joi.string().valid(...CATEGORIES)
const confidence = Joi.number().min(0).max(1)
const sourceType = Joi.string().valid('explicit', 'confirmed', 'inferred')
const authority = Joi.string().valid('explicit', 'inferred', 'correction')
const importance = Joi.string().valid('low', 'medium', 'high')
const role = Joi.string().valid('user', 'assistant')
const claimFields = {
  value: Joi.alternatives().try(text, Joi.boolean(), Joi.number()).required().example('TypeScript'),
  qualifiers: Joi.object().pattern(text, text.allow(null)).required().example({ project: 'Atlas', task: 'backend' }),
  negated: Joi.boolean(),
  cardinality: Joi.string().valid('single', 'multiple'),
}
const claim = Joi.object({
  relationship: text.required().example('preferredLanguage'),
  ...claimFields,
}).label('Claim')

const excerpt = Joi.object({ role, excerpt: text })
const field = Joi.object({ path: text.example('/preferredLanguage'), value: Joi.any(), excerpt: text })
const evidence = Joi.object({
  eventId: text.allow(null),
  role,
  excerpt: text,
  context: Joi.array().items(excerpt),
  fields: Joi.array().items(field),
  sourceType,
  evidenceAuthority: authority,
  confidence,
  observedAt: timestamp,
  extractedAt: timestamp,
  extractionMethod: text.example('model'),
  extractionModelId: text,
  promptVersion: text,
}).unknown(true).label('MemoryEvidence')
const validityEvidence = Joi.array().items(Joi.object({
  validFrom: timestamp,
  validUntil: timestamp.allow(null),
  correctedAt: timestamp,
}).unknown(true))
const memory = Joi.object({
  id: memoryId.required(),
  userId,
  applicationId: applicationId.allow(null),
  category,
  topic: text,
  content: text.example('Prefers TypeScript for Atlas backend work'),
  claim: claim.allow(null),
  sourceType,
  evidenceAuthority: authority,
  confidence,
  importance,
  status: Joi.string().valid('active', 'superseded', 'archived'),
  suppressedAt: timestamp.allow(null),
  observedAt: timestamp,
  validFrom: timestamp,
  validUntil: timestamp.allow(null),
  createdAt: timestamp,
  updatedAt: timestamp,
  correctedAt: timestamp.allow(null),
  version: Joi.number().integer().min(1),
  evidence: Joi.array().items(evidence),
  validityEvidence,
}).label('Memory')
const memoryExample = {
  id: 'mem_001', userId: 'usr_123', applicationId: 'app_ide_assistant', category: 'preferences',
  topic: 'Atlas backend', content: 'Prefers TypeScript for Atlas backend work',
  claim: { relationship: 'preferredLanguage', value: 'TypeScript', qualifiers: { project: 'Atlas', task: 'backend' } },
  sourceType: 'explicit', evidenceAuthority: 'explicit', confidence: 0.99, importance: 'high',
  status: 'active', suppressedAt: null, version: 1,
  observedAt: '2026-11-25T15:30:00Z', validFrom: '2026-11-25T15:30:00Z', validUntil: null,
  createdAt: '2026-11-25T15:30:02Z', updatedAt: '2026-11-25T15:30:02Z', correctedAt: null,
  evidence: [{
    eventId: 'evt_789', role: 'user', excerpt: 'I prefer TypeScript for the Atlas backend.',
    sourceType: 'explicit', evidenceAuthority: 'explicit', confidence: 0.99,
    observedAt: '2026-11-25T15:30:00Z', extractedAt: '2026-11-25T15:30:02Z',
    extractionMethod: 'model', extractionModelId: '<configured-model-id>', promptVersion: 'v1',
  }],
  validityEvidence: [],
}
const memoryDetail = memory.keys({ versions: Joi.array().items(memory) })
  .label('MemoryDetail').example({ ...memoryExample, versions: [] })
const warning = Joi.object({
  code: Joi.string().valid('SEMANTIC_SEARCH_UNAVAILABLE', 'UNRESOLVED_MEMORY_CONFLICT').required(),
}).label('RetrievalWarning')
const engineError = Joi.object({
  error: Joi.object({ code: text.required(), message: Joi.string().required(), details: Joi.object().unknown(true) }).required(),
}).label('EngineError')
const responseHeaders = {
  'X-Request-Id': { description: 'Engine request ID.', schema: { type: 'string' } },
}

const serverFailure = { description: 'The engine failed to complete the request.', schema: engineError }
const invalidInput = { description: 'The request failed validation.', schema: engineError }
const notFound = { description: 'The memory was not found.', schema: engineError }
const idempotencyConflict = { description: 'The idempotency key is already associated with another request.', schema: engineError }

function providerError(description, error, upstreamExamples = {}) {
  return {
    description: `${description} OpenAI HTTP errors can use this status and preserve the original JSON body.`,
    headers: { 'Retry-After': { description: 'Retry guidance from OpenAI, when supplied.', schema: { type: 'string' } } },
    content: {
      'application/json': {
        schema: {},
        examples: { engineError: { value: { error } }, ...upstreamExamples },
      },
    },
  }
}

function payloadErrorResponses(format) {
  return Object.fromEntries(Object.entries(payloadErrors).map(([status, [code, message]]) => [
    status, format(`${message}.`, { code, message }),
  ]))
}

const localPayloadErrors = payloadErrorResponses((description, error) => ({
  description,
  content: {
    'application/json': {
      schema: { $ref: '#/components/schemas/EngineError' },
      examples: { engineError: { value: { error } } },
    },
  },
}))

const providerErrors = {
  400: providerError(invalidInput.description, { code: 'BAD_REQUEST', message: 'Invalid request input' }),
  500: providerError(serverFailure.description, { code: 'INTERNAL_ERROR', message: 'The engine could not complete the request' }),
  502: providerError('The model returned unusable data.', {
    code: 'UNUSABLE_MODEL_OUTPUT', message: 'OpenAI returned invalid JSON',
  }),
  503: providerError('The model is unavailable.', {
    code: 'OPENAI_CONNECTION_FAILED', message: 'Could not connect to OpenAI',
  }),
  504: providerError('The configured model deadline elapsed.', {
    code: 'OPENAI_TIMEOUT', message: 'The OpenAI request exceeded its deadline',
  }),
  default: providerError('Plain-text provider errors use the engine error format.', {
    code: 'OPENAI_HTTP_ERROR', message: 'invalid credential',
  }, {
    upstreamObject: { value: { error: { message: 'Slow down', type: 'rate_limit' } } },
    upstreamArray: { value: ['invalid_request', 'invalid_model'] },
    upstreamNull: { value: null },
  }),
}
const providerPayloadErrors = payloadErrorResponses(providerError)

function docs(tag, description, responses) {
  return {
    description,
    tags: ['api', tag],
    plugins: {
      'hapi-swagger': {
        responses: Object.fromEntries(Object.entries({ 400: invalidInput, 500: serverFailure, ...responses })
          .map(([status, response]) => [status, {
            ...response,
            headers: { ...responseHeaders, ...response.headers },
          }])),
      },
    },
  }
}

const ingestPayload = Joi.object({
  ...scope,
  observedAt: timestamp.example('2026-11-25T15:30:00Z'),
  timeZone: text.example('America/Chicago').description('IANA time zone for date-only and relative dates. Defaults to UTC.')
    .custom((value, helpers) => isTimeZone(value) ? value : helpers.error('any.invalid')),
  messages: Joi.array().items(Joi.object({
    role: role.required(), content: text.required(), observedAt: timestamp,
  })).min(1).has(Joi.object({ role: Joi.valid('user').required() }).unknown(true))
    .example([{ role: 'user', content: 'I prefer TypeScript for the Atlas backend.' }])
    .description('Turns in conversation order with at least one user turn. Supply this or profileFields.'),
  profileFields: Joi.object().unknown(true).example({ preferredLanguage: 'TypeScript' })
    .description('User-submitted profile fields. Supply this or messages.'),
}).xor('messages', 'profileFields').required().label('IngestionRequest').example({
  userId: 'usr_123', applicationId: 'app_ide_assistant',
  messages: [{ role: 'user', content: 'I prefer TypeScript for the Atlas backend.' }],
})

const generatedProfileField = Joi.object({
  memoryId: memoryId.required(),
  ...claimFields,
  sourceType: sourceType.required(),
  confidence: confidence.required(),
}).label('GeneratedProfileField')
const ingestionResponse = Joi.object({
  eventId: text.required(),
  memoryIds: Joi.array().items(memoryId).required(),
  profileFields: Joi.object().pattern(text, Joi.array().items(generatedProfileField).min(1).label('GeneratedProfileFieldGroup')),
}).label('IngestionResponse').example({
  eventId: 'evt_789', memoryIds: ['mem_001'],
  profileFields: {
    preferredLanguage: [{
      memoryId: 'mem_001', value: 'TypeScript', qualifiers: { project: 'Atlas', task: 'backend' },
      sourceType: 'explicit', confidence: 1,
    }],
  },
})

const retrievalPayload = Joi.object({
  ...scope,
  mode: Joi.string().valid('exact', 'combined').default('exact').description('Combined selects user-level and the requested application scope.'),
  query: text.required().example('Help me design the Atlas backend'),
  filters: Joi.object({
    minConfidence: confidence.example(0.8),
    includeInferred: Joi.boolean().default(true),
    includeConflicts: Joi.boolean().default(false),
    categories: Joi.array().items(category).example(['skills', 'preferences', 'projects']),
  }),
  limits: Joi.object({ maxMemories: Joi.number().integer().min(0).max(100).default(DEFAULT_MAX_MEMORIES) }),
}).required().label('RetrievalRequest').example({
  userId: 'usr_123', applicationId: 'app_ide_assistant', mode: 'combined', query: 'Help me design the Atlas backend',
})

const retrievedMemory = Joi.object({
  memoryId: memoryId.required(),
  category: category.required(),
  content: text.required(),
  confidence: confidence.required(),
  sourceType: sourceType.required(),
}).label('RetrievedMemory')
const contextPackage = Joi.object({
  context: Joi.array().items(retrievedMemory).required(),
  warnings: Joi.array().items(warning).required(),
}).label('ContextPackage').example({
  context: [{
    memoryId: 'mem_001', category: 'preferences', content: 'Prefers TypeScript for Atlas backend work',
    confidence: 0.99, sourceType: 'explicit',
  }],
  warnings: [],
})

const profileSummary = Joi.object({
  asOf: Joi.string().isoDate().pattern(/Z$/).required().description('UTC evaluation time of the profile snapshot.'),
  summary: Joi.array().items(Joi.object({
    text: text.required(),
    memoryIds: Joi.array().items(memoryId).min(1).required(),
  }).label('ProfileSummaryStatement')).required(),
  warnings: Joi.array().items(Joi.object({
    code: Joi.string().valid('UNRESOLVED_MEMORY_CONFLICT').required(),
  }).label('ProfileWarning')).max(1).required(),
}).label('ProfileSummary').example({
  asOf: '2026-12-29T16:00:00.000Z',
  summary: [
    { text: 'Prefers TypeScript for the Atlas backend.', memoryIds: ['mem_101'] },
    { text: 'The Atlas backend uses Hapi and PostgreSQL.', memoryIds: ['mem_102', 'mem_103'] },
    { text: 'Prefers concise code examples.', memoryIds: ['mem_104'] },
  ],
  warnings: [],
})

const correctionFields = ['content', 'claim', 'validFrom', 'validUntil']
const memoryPatch = Joi.object({
  content: text.example('Prefers TypeScript for the Atlas backend'),
  claim,
  validFrom: timestamp,
  validUntil: timestamp.allow(null),
  status: Joi.string().valid('archived'),
}).or(...correctionFields, 'status').and('claim', 'content').without('status', correctionFields)
  .required().label('MemoryPatch').example({ validUntil: '2026-12-01T00:00:00Z' })

const listQuery = Joi.object({
  applicationId,
  q: text.example('Atlas'),
  limit: Joi.number().integer().min(1).max(100).default(DEFAULT_PAGE_LIMIT),
  offset: Joi.number().integer().min(0).default(0),
})
const profileQuery = Joi.object({
  applicationId: applicationId.description('Selects the exact application scope. Omit for the user-level scope.'),
})
const emptyObject = Joi.object().length(0)
const headersWithIdempotency = { headers: idempotencyHeaders }
const jsonValidation = { options: { convert: false } }

function send(h, { statusCode, body }) {
  return h.response(body).code(statusCode)
}

function idempotencyMeta(request) {
  return {
    idempotencyKey: request.headers['idempotency-key'],
    requestId: request.app.requestId,
    receivedAt: request.app.receivedAt,
    ...(request.app.receiptEpoch === undefined ? {} : { receiptEpoch: request.app.receiptEpoch }),
  }
}

export function createRoutes({ ingest, retrieval, mutations, getMemory }) {
  return [
    {
      method: 'POST', path: '/v1/events',
      options: {
        ...docs('Ingestion', 'Ingest conversation turns or profile fields', {
          201: { description: 'Event receipt with current profile fields for message events.', schema: ingestionResponse },
          ...providerErrors,
          ...providerPayloadErrors,
          409: providerError('The key has a different payload, or the ingestion was invalidated by a user purge.', {
            code: 'INGESTION_INVALIDATED_BY_PURGE', message: 'A user purge invalidated this ingestion attempt.',
          }),
        }),
        validate: { payload: ingestPayload, ...jsonValidation, ...headersWithIdempotency },
        handler: async (request, h) => send(h, await ingest(request.payload, idempotencyMeta(request))),
      },
    },
    {
      method: 'POST', path: '/v1/context/retrieve',
      options: {
        ...docs('Retrieval', 'Retrieve relevant context', {
          200: { description: 'Ranked memories and retrieval warnings.', schema: contextPackage },
          ...localPayloadErrors,
        }),
        validate: { payload: retrievalPayload, ...jsonValidation },
        handler: request => retrieval.retrieve(request.payload, { requestId: request.app.requestId }),
      },
    },
    {
      method: 'GET', path: '/v1/users/{userId}/memories',
      options: {
        ...docs('Memories', 'List or search memories in the exact scope', {
          200: { description: 'A page of memories.', schema: Joi.object({
            memories: Joi.array().items(memory),
            limit: Joi.number().integer(), offset: Joi.number().integer(), total: Joi.number().integer(),
          }).label('MemoryPage').example({ memories: [memoryExample], limit: DEFAULT_PAGE_LIMIT, offset: 0, total: 1 }) },
        }),
        validate: { params: userParams, query: listQuery },
        handler: request => retrieval.list(request.params.userId, request.query),
      },
    },
    {
      method: 'DELETE', path: '/v1/users/{userId}/memories',
      options: {
        ...docs('Memories', 'Purge all memories and derived data for the user', {
          204: { description: 'Purged the user across all scopes.' },
          ...localPayloadErrors,
        }),
        validate: { params: userParams, query: emptyObject, payload: emptyObject.allow(null) },
        handler: async (request, h) => send(h, await mutations.purge(request.params.userId)),
      },
    },
    {
      method: 'GET', path: '/v1/memories/{memoryId}',
      options: {
        ...docs('Memories', 'Read a memory, its evidence, and its versions', {
          200: { description: 'Memory with provenance and version history.', schema: memoryDetail },
          404: notFound,
        }),
        validate: { params: memoryParams },
        handler: request => getMemory(request.params.memoryId),
      },
    },
    {
      method: 'PATCH', path: '/v1/memories/{memoryId}',
      options: {
        ...docs('Memories', 'Correct or archive a memory', {
          200: { description: 'Updated memory with provenance and version history.', schema: memoryDetail },
          ...providerErrors,
          ...providerPayloadErrors,
          404: providerError(notFound.description, { code: 'MEMORY_NOT_FOUND', message: 'The memory does not exist.' }),
          409: providerError('The correction would duplicate an active memory, the memory changed concurrently, or the idempotency key has a different payload.', {
            code: 'MEMORY_ALREADY_EXISTS', message: 'The correction would duplicate an active memory.',
            details: { existingMemoryId: 'mem_002' },
          }),
        }),
        validate: { params: memoryParams, payload: memoryPatch, ...jsonValidation, ...headersWithIdempotency },
        handler: async (request, h) => send(h, await mutations.patch(request.params.memoryId, request.payload, idempotencyMeta(request))),
      },
    },
    {
      method: 'POST', path: '/v1/memories/{memoryId}/suppress',
      options: {
        ...docs('Memories', 'Suppress a memory in context and profiles', {
          204: { description: 'Suppressed the memory or confirmed it was already suppressed.' },
          404: notFound,
          409: idempotencyConflict,
          ...localPayloadErrors,
        }),
        validate: { params: memoryParams, ...headersWithIdempotency, payload: emptyObject.allow(null) },
        handler: async (request, h) => send(h, await mutations.suppress(request.params.memoryId, idempotencyMeta(request))),
      },
    },
    {
      method: 'DELETE', path: '/v1/memories/{memoryId}',
      options: {
        ...docs('Memories', 'Delete a memory and its derived data', {
          204: { description: 'Deleted the memory, or replayed a prior success.' },
          404: notFound,
          409: idempotencyConflict,
          ...localPayloadErrors,
        }),
        validate: { params: memoryParams, ...headersWithIdempotency, payload: emptyObject.allow(null) },
        handler: async (request, h) => send(h, await mutations.deleteMemory(request.params.memoryId, idempotencyMeta(request))),
      },
    },
    {
      method: 'GET', path: '/v1/users/{userId}/profile',
      options: {
        ...docs('Profile', 'Read the structured profile for the exact scope', {
          200: { description: 'Current eligible memories for this scope and any warnings.', schema: Joi.object({
            status: Joi.string().valid('ok'), requestId, userId, applicationId,
            memories: Joi.array().items(memory), warnings: Joi.array().items(warning),
          }).label('StructuredProfile').example({
            status: 'ok', requestId: 'req_456', userId: 'usr_123', applicationId: 'app_ide_assistant',
            memories: [memoryExample], warnings: [],
          }) },
        }),
        validate: { params: userParams, query: profileQuery },
        handler: request => retrieval.profile(request.params.userId, { ...request.query, requestId: request.app.requestId }),
      },
    },
    {
      method: 'GET', path: '/v1/users/{userId}/profile/summary',
      options: {
        ...docs('Profile', 'Generate a cited profile summary for the exact scope', {
          200: {
            description: 'Cited statements and profile warnings at the reported evaluation time.',
            schema: profileSummary,
            headers: {
              'Cache-Control': {
                description: 'Prevents clients and intermediaries from storing the response.',
                required: true,
                schema: { type: 'string', enum: ['no-store'] },
              },
            },
          },
          ...providerErrors,
          409: providerError('The profile summary inputs changed during generation. The request can be retried.', {
            code: 'PROFILE_SUMMARY_INPUTS_CHANGED', message: 'Profile summary inputs changed during generation. Retry the request.',
          }),
          502: providerError('The model returned unusable summary data or invalid citations.', {
            code: 'UNUSABLE_MODEL_OUTPUT', message: 'Each profile summary statement must cite one or more supplied memory IDs',
          }),
        }),
        ext: {
          onPreAuth: {
            method(request, h) {
              // Hapi sends HEAD requests to GET routes by default.
              if (request.method === 'head') {
                return h.response().code(405).header('Allow', 'GET').takeover()
              }
              return h.continue
            },
          },
        },
        validate: { params: userParams, query: profileQuery },
        handler: async (request, h) => {
          if (Number(request.headers['content-length']) > 0 || request.headers['transfer-encoding'] !== undefined) {
            throw new EngineError(400, 'BAD_REQUEST', 'Invalid request input')
          }
          const profile = await retrieval.profileSummary(request.params.userId, request.query)
          return h.response(profile).header('Cache-Control', 'no-store')
        },
      },
    },
  ]
}
