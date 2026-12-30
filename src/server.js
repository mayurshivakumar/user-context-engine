import { randomUUID } from 'node:crypto'
import Hapi from '@hapi/hapi'
import Inert from '@hapi/inert'
import Vision from '@hapi/vision'
import HapiSwagger from 'hapi-swagger'
import { EngineError, payloadErrors, UpstreamError } from './errors.js'
import { createIngestion } from './ingestion.js'
import { createMutations } from './mutations.js'
import { createRetrieval } from './retrieval.js'
import { createRoutes } from './routes.js'

const openApiPath = '/swagger.json'

const httpErrors = {
  400: ['BAD_REQUEST', 'Invalid request input'],
  404: ['NOT_FOUND', 'The requested resource was not found'],
  405: ['METHOD_NOT_ALLOWED', 'The HTTP method is not supported for this resource'],
  ...payloadErrors,
}

function errorResponse(h, statusCode, code, message, details) {
  return h.response({ error: { code, message, ...(details === undefined ? {} : { details }) } }).code(statusCode)
}

function normalizeResponse(response, h) {
  if (response instanceof EngineError) {
    return errorResponse(h, response.statusCode, response.code, response.message, response.details)
  }
  if (response instanceof UpstreamError) {
    const upstream = response.body === undefined
      ? errorResponse(h, response.statusCode, 'OPENAI_HTTP_ERROR', response.text)
      : h.response(response.text ?? JSON.stringify(response.body)).type('application/json').code(response.statusCode)
    if (response.retryAfter != null) upstream.header('Retry-After', response.retryAfter)
    return upstream
  }
  if (response.isBoom) {
    const { statusCode } = response.output
    const [code, message] = httpErrors[statusCode] ?? (statusCode >= 500
      ? ['INTERNAL_ERROR', 'The engine could not complete the request']
      : ['REQUEST_FAILED', 'The engine could not accept the request'])
    return errorResponse(h, statusCode, code, message)
  }
  return response
}

function responseLogFields(request, response) {
  const { headers, source, statusCode, variety } = response
  if (!request.path.startsWith('/v1/') || request.method === 'head' ||
    statusCode === 204 || statusCode === 304 || variety !== 'plain' || source === null) {
    return undefined
  }

  const contentType = headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
  if (contentType !== undefined && contentType !== 'application/json') return undefined
  if (typeof source !== 'string') return { responseBody: source }
  if (contentType === undefined) return undefined

  // Hapi serves upstream JSON error bodies as pre-serialized strings.
  try {
    return { responseBody: JSON.parse(source) }
  } catch {
    return undefined
  }
}

function documentSchemaConstraints({ paths, components }) {
  // hapi-swagger drops some Joi object constraints when generating OpenAPI.
  const requiredBodies = [
    paths['/v1/events']?.post?.requestBody,
    paths['/v1/context/retrieve']?.post?.requestBody,
    paths['/v1/memories/{memoryId}']?.patch?.requestBody,
  ]
  for (const body of requiredBodies) {
    if (body) body.required = true
  }

  const schemas = components?.schemas ?? {}
  const schemaPrefix = '#/components/schemas/'
  const resolveSchema = schema => schema?.$ref?.startsWith(schemaPrefix)
    ? schemas[schema.$ref.slice(schemaPrefix.length)]
    : schema
  if (schemas.IngestionRequest) {
    schemas.IngestionRequest.oneOf = [{ required: ['messages'] }, { required: ['profileFields'] }]
    schemas.IngestionRequest.additionalProperties = false
  }
  const retrieval = schemas.RetrievalRequest
  if (retrieval) {
    retrieval.additionalProperties = false
    resolveSchema(retrieval.properties.filters).additionalProperties = false
    resolveSchema(retrieval.properties.limits).additionalProperties = false
  }
  const retrievalResponse = paths['/v1/context/retrieve']?.post?.responses[200]?.content?.['application/json']
  if (retrievalResponse) {
    const contextPackage = resolveSchema(retrievalResponse.schema)
    const context = resolveSchema(contextPackage.properties.context)
    contextPackage.additionalProperties = false
    resolveSchema(context.items).additionalProperties = false
    retrievalResponse.examples = {
      ranked: { value: contextPackage.example },
      conflict: { value: { context: [], warnings: [{ code: 'UNRESOLVED_MEMORY_CONFLICT' }] } },
    }
  }
  const summaryResponse = paths['/v1/users/{userId}/profile/summary']?.get?.responses[200]?.content?.['application/json']
  if (summaryResponse) {
    const profileSummary = resolveSchema(summaryResponse.schema)
    const statement = resolveSchema(resolveSchema(profileSummary.properties.summary).items)
    const warning = resolveSchema(resolveSchema(profileSummary.properties.warnings).items)
    for (const schema of [profileSummary, statement, warning]) schema.additionalProperties = false
    profileSummary.properties.asOf.format = 'date-time'
    summaryResponse.examples = {
      populated: { value: profileSummary.example },
      conflict: { value: {
        asOf: profileSummary.example.asOf, summary: [], warnings: [{ code: 'UNRESOLVED_MEMORY_CONFLICT' }],
      } },
    }
  }
  if (schemas.MemoryPatch) {
    schemas.MemoryPatch.oneOf = [
      { required: ['status'], maxProperties: 1 },
      { required: ['claim', 'content'], not: { required: ['status'] } },
      {
        anyOf: [{ required: ['validFrom'] }, { required: ['validUntil'] }],
        not: { anyOf: [{ required: ['status'] }, { required: ['claim'] }, { required: ['content'] }] },
      },
    ]
    schemas.MemoryPatch.additionalProperties = false
  }
  const generatedProfileFields = resolveSchema(schemas.IngestionResponse?.properties.profileFields)
  const fieldGroup = generatedProfileFields?.properties?.string
  if (fieldGroup) {
    // hapi-swagger emits a single synthetic property for Joi's key pattern.
    generatedProfileFields.additionalProperties = fieldGroup
    delete generatedProfileFields.properties
  }
  const patchClaim = resolveSchema(schemas.MemoryPatch?.properties.claim)
  for (const claim of [schemas.Claim, patchClaim, schemas.GeneratedProfileField]) {
    const qualifiers = resolveSchema(claim?.properties.qualifiers)
    // hapi-swagger emits a single synthetic property for Joi's key pattern.
    const value = qualifiers?.properties?.string
    if (value) {
      qualifiers.additionalProperties = value
      qualifiers.description = 'Qualifier names and non-null values must contain a non-whitespace character.'
      delete qualifiers.properties
    }
  }
}

export async function createServer({
  ingest, mutations, retrieval, getMemory, capturePurgeEpoch, port = 3000, clock = () => new Date(),
  log, logResponseBody = false,
}) {
  const server = Hapi.server({ host: '127.0.0.1', port })
  server.ext('onRequest', (request, h) => {
    request.app.requestId = `req_${randomUUID()}`
    request.app.receivedAt = new Date(clock())
    request.app.start = performance.now()
    if (capturePurgeEpoch && request.method === 'post' && request.path === '/v1/events') {
      const receiptEpoch = capturePurgeEpoch()
      // An invalid or aborted request may never reach the ingestion handler.
      receiptEpoch.catch(() => {})
      request.app.receiptEpoch = receiptEpoch
    }
    return h.continue
  })
  server.ext('onPreResponse', (request, h) => {
    const response = normalizeResponse(request.response, h)
    if (request.route.path === openApiPath && response.statusCode === 200) {
      documentSchemaConstraints(response.source)
    }
    const { requestId, start } = request.app
    response.header('X-Request-Id', requestId)
    log?.({
      event: 'request',
      requestId,
      method: request.method.toUpperCase(),
      route: request.route.path,
      statusCode: response.statusCode,
      elapsedMs: Math.round(performance.now() - start),
      ...(logResponseBody ? responseLogFields(request, response) : {}),
    })
    return response === request.response ? h.continue : response
  })

  await server.register([
    Inert,
    Vision,
    {
      plugin: HapiSwagger,
      options: {
        OAS: 'v3.0',
        documentationPath: '/',
        jsonPath: openApiPath,
        sortEndpoints: 'alpha',
        info: { title: 'User Context Engine API', version: '0.1.0' },
        tryItOutEnabled: true,
        validatorUrl: null,
      },
    },
  ])
  server.route(createRoutes({ ingest, mutations, retrieval, getMemory }))
  return server
}

export function createApp({
  store, provider, clock = () => new Date(), minConfidence, observeRetrieval, port, log, logResponseBody,
}) {
  const dependencies = { store, provider, clock }
  return createServer({
    ingest: createIngestion({ ...dependencies, minConfidence }),
    capturePurgeEpoch: store.capturePurgeEpoch,
    mutations: createMutations(dependencies),
    retrieval: createRetrieval({ ...dependencies, minConfidence, observeRetrieval }),
    getMemory: async memoryId => {
      const memory = await store.findMemory(memoryId, new Date(clock()))
      if (!memory) throw new EngineError(404, 'MEMORY_NOT_FOUND', 'The memory was not found')
      return memory
    },
    port,
    clock,
    log,
    logResponseBody,
  })
}
