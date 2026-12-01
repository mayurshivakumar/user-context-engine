import { createHash, randomUUID } from 'node:crypto'
import { EngineError } from './errors.js'
import { prepareExtraction, prepareExtractionInput, validateEmbeddings } from './extraction.js'
import { DEFAULT_MIN_CONFIDENCE, readEligibleProfile } from './retrieval.js'
import { equivalentPeriod, extendValidity, projectTimeline, rebuildTimeline } from './timeline.js'

const authorityOrder = { inferred: 0, explicit: 1, correction: 2 }

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function requestDigest(payload) {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex')
}

export function resolveReplay(record, digest) {
  if (record.digest !== digest) {
    throw new EngineError(409, 'IDEMPOTENCY_KEY_CONFLICT', 'This idempotency key is committed for a different request.')
  }
  return { statusCode: record.statusCode, body: record.body }
}

function mergeEvidence(memory, evidence, now) {
  const incomingAuthority = authorityOrder[evidence.evidenceAuthority]
  const currentAuthority = authorityOrder[memory.evidenceAuthority]
  const strongerAuthority = incomingAuthority > currentAuthority
  const equalAuthority = incomingAuthority === currentAuthority
  if (strongerAuthority || (equalAuthority && evidence.confidence > memory.confidence)) {
    memory.evidenceAuthority = evidence.evidenceAuthority
    memory.confidence = evidence.confidence
    memory.sourceType = evidence.sourceType
  }
  if (strongerAuthority || (equalAuthority && evidence.observedAt > memory.observedAt)) {
    memory.observedAt = evidence.observedAt
  }
  memory.updatedAt = now
}

async function reconcile(writer, scope, candidate, embedding, eventId, completed, now) {
  const records = await writer.readScope(scope)
  const timeline = projectTimeline(records, completed, now)
  const nearby = await writer.searchVectors(scope, embedding, 20)
  const similarity = new Map(nearby.map(({ memoryId, similarity: score }) => [memoryId, score]))
  const existing = equivalentPeriod(records, candidate, timeline, similarity)
  const evidence = { eventId, ...candidate.evidence }
  const memory = existing ?? {
    id: `mem_${randomUUID()}`,
    ...scope,
    category: candidate.category,
    topic: candidate.topic,
    content: candidate.content,
    claim: candidate.claim,
    replacement: null,
    sourceType: evidence.sourceType,
    evidenceAuthority: evidence.evidenceAuthority,
    confidence: evidence.confidence,
    importance: candidate.importance,
    status: 'active',
    suppressedAt: null,
    observedAt: evidence.observedAt,
    validFrom: candidate.validFrom,
    originalValidUntil: candidate.validUntil,
    createdAt: now,
    updatedAt: now,
    correctedAt: null,
    version: 1,
  }
  if (candidate.replacement != null
    && (memory.replacement == null || candidate.validFrom < memory.replacement.effectiveAt)) {
    memory.replacement = { ...candidate.replacement, effectiveAt: candidate.validFrom }
  }
  if (existing !== undefined) {
    if (candidate.validFrom < memory.validFrom) memory.validFrom = candidate.validFrom
    extendValidity(memory, candidate, records)
    mergeEvidence(memory, evidence, now)
  }
  await writer.saveMemory(memory)
  await writer.appendEvidence(memory.id, memory.version, 'claim', evidence)
  if (existing === undefined) {
    await writer.saveEmbedding(memory.id, embedding)
  }
  return memory.id
}

function invalidatedByPurge() {
  return new EngineError(409, 'INGESTION_INVALIDATED_BY_PURGE', 'A user purge invalidated this ingestion attempt.')
}

async function profileFieldsForEvent(reader, scope, memoryIds, now, minConfidence) {
  if (memoryIds.length === 0) return {}

  const { eligible } = await readEligibleProfile(reader, scope, now, minConfidence)
  const eligibleById = new Map(eligible.map(memory => [memory.id, memory]))
  const groups = new Map()
  for (const memoryId of memoryIds) {
    const memory = eligibleById.get(memoryId)
    if (memory?.claim == null) continue

    const { relationship, ...claimFields } = memory.claim
    const fields = groups.get(relationship) ?? []
    fields.push({ memoryId, ...claimFields, sourceType: memory.sourceType, confidence: memory.confidence })
    groups.set(relationship, fields)
  }
  return Object.fromEntries(groups)
}

export function createIngestion({ store, provider, clock = () => new Date(), minConfidence = DEFAULT_MIN_CONFIDENCE }) {
  return async (payload, { idempotencyKey: key, receivedAt = clock(), receiptEpoch } = {}) => {
    const epoch = BigInt(await (receiptEpoch ?? store.capturePurgeEpoch()))
    const scope = { userId: payload.userId, applicationId: payload.applicationId ?? null }
    const inputType = payload.messages === undefined ? 'profileFields' : 'messages'
    const operation = 'ingest'
    const target = JSON.stringify([scope.userId, scope.applicationId])
    const digest = requestDigest(payload)
    const respond = async (reader, receipt, now) => {
      if (inputType === 'profileFields') return receipt
      const profileFields = await profileFieldsForEvent(reader, scope, receipt.body.memoryIds, now ?? new Date(clock()), minConfidence)
      return { ...receipt, body: { ...receipt.body, profileFields } }
    }

    const preflight = await store.snapshot(async (reader) => {
      const generation = await reader.generation(scope.userId)
      if (BigInt(generation) > epoch) throw invalidatedByPurge()
      const replay = await reader.readReplay(operation, target, key)
      return { generation, response: replay === null ? null : await respond(reader, resolveReplay(replay, digest)) }
    })
    if (preflight.response !== null) {
      return preflight.response
    }

    const input = prepareExtractionInput(payload, { receivedAt })
    const extraction = await provider.extractClaims(input)
    const candidates = prepareExtraction(payload, extraction, { receivedAt, extractedAt: clock() })
    let embeddings = []
    if (candidates.length > 0) {
      embeddings = await provider.embed(candidates.map(({ content }) => content))
      validateEmbeddings(embeddings, candidates.length)
    }

    return store.writeUser(scope.userId, async (writer) => {
      if (preflight.generation !== await writer.generation(scope.userId)) {
        throw invalidatedByPurge()
      }
      const replay = await writer.readReplay(operation, target, key)
      if (replay !== null) {
        return respond(writer, resolveReplay(replay, digest))
      }
      const at = new Date(clock())
      const now = at.toISOString()
      const eventId = `evt_${randomUUID()}`
      await writer.saveEvent({
        id: eventId,
        ...scope,
        inputType,
        receivedAt,
        observedAt: payload.observedAt ?? null,
        timeZone: payload.timeZone ?? 'UTC',
      })
      const reconciledIds = []
      const completed = candidates.length > 0 ? await writer.readCompletedTransitions(scope, now) : []
      const ordered = candidates.map((candidate, index) => ({ candidate, index }))
        .sort((first, second) => first.candidate.validFrom.localeCompare(second.candidate.validFrom))
      for (const { candidate, index } of ordered) {
        reconciledIds[index] = await reconcile(writer, scope, candidate, embeddings[index], eventId, completed, now)
      }
      if (reconciledIds.length > 0) {
        await rebuildTimeline(writer, scope, now)
      }
      const body = { eventId, memoryIds: [...new Set(reconciledIds)] }
      const statusCode = 201
      await writer.saveReplay({ ...scope, operation, target, key, digest, statusCode, body })
      return respond(writer, { statusCode, body }, at)
    })
  }
}
