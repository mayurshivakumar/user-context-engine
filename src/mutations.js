import { compareClaims, normalizeClaim } from './claims.js'
import { EngineError } from './errors.js'
import { validateEmbeddings } from './extraction.js'
import { requestDigest, resolveReplay } from './ingestion.js'
import { activePeriods, atTime, commitTimeline, periodsOverlap, projectTimeline, rebuildTimeline } from './timeline.js'

function notFound() {
  return new EngineError(404, 'MEMORY_NOT_FOUND', 'The memory does not exist.')
}

const noContent = { statusCode: 204, body: null }

function correctionDate(value) {
  if (value === null) {
    return null
  }
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) {
    throw new EngineError(400, 'INVALID_VALIDITY_PERIOD', 'A corrected validity timestamp is invalid.')
  }
  return date.toISOString()
}

async function archive(writer, memory, now) {
  if (memory.status !== 'archived') {
    if (memory.replacement?.effectiveAt > now) {
      memory.replacement = null
    }
    await writer.saveMemory({ ...memory, status: 'archived', updatedAt: now })
    await rebuildTimeline(writer, memory, now)
  }
  return { statusCode: 200, body: await writer.findMemory(memory.id, now) }
}

function equivalentOverlap(first, second) {
  return periodsOverlap(first, second) && compareClaims(first, second) === 'equivalent'
}

function introducedOverlap(before, after) {
  const original = Map.groupBy(before, period => period.id)
  const ordered = [...after].sort((first, second) => first.validFrom.localeCompare(second.validFrom)
    || first.id.localeCompare(second.id))
  for (const [index, later] of ordered.entries()) {
    for (const earlier of ordered.slice(0, index)) {
      if (earlier.id === later.id || !equivalentOverlap(earlier, later)) continue
      const overlappedBefore = original.get(earlier.id)?.some(first =>
        original.get(later.id)?.some(second => equivalentOverlap(first, second)))
      if (!overlappedBefore) {
        return later
      }
    }
  }
}

async function correct(writer, memory, patch, vector, now) {
  const suppliesClaim = patch.content !== undefined
  const changesContent = suppliesClaim && memory.content !== patch.content
  const wasPendingReplacement = memory.replacement?.effectiveAt > now
  const changesValidity = Object.hasOwn(patch, 'validFrom') || Object.hasOwn(patch, 'validUntil')
  const current = await writer.findMemory(memory.id, now)
  const next = {
    ...memory,
    content: patch.content ?? memory.content,
    claim: patch.claim ?? memory.claim,
    validFrom: Object.hasOwn(patch, 'validFrom') ? correctionDate(patch.validFrom) : memory.validFrom,
    originalValidUntil: Object.hasOwn(patch, 'validUntil')
      ? correctionDate(patch.validUntil) : memory.originalValidUntil,
    correctedAt: now,
    updatedAt: now,
    version: memory.version + 1,
  }
  if (next.validFrom === null || (next.originalValidUntil !== null && next.originalValidUntil <= next.validFrom)) {
    throw new EngineError(400, 'INVALID_VALIDITY_PERIOD', 'validUntil must be later than validFrom.')
  }
  if (suppliesClaim) {
    next.sourceType = 'explicit'
    next.evidenceAuthority = 'correction'
    next.confidence = 1
    next.observedAt = now
  }
  if (wasPendingReplacement && Object.hasOwn(patch, 'validFrom')) {
    next.replacement = { ...next.replacement, effectiveAt: next.validFrom }
  }
  const originalRecords = await writer.readScope(memory)
  const records = originalRecords.map(record => record.id === next.id ? next : record)
  const completed = await writer.readCompletedTransitions(memory, now)
  const timeline = projectTimeline(records, completed, now)
  const proposed = atTime(next, timeline, now)
  if (proposed.validUntil !== null && proposed.validUntil <= proposed.validFrom) {
    throw new EngineError(400, 'INVALID_VALIDITY_PERIOD', 'validUntil must be later than validFrom.')
  }
  const active = activePeriods(records, timeline, now)
  const targets = active.filter(period => period.id === next.id)
  const directDuplicate = active.find(other => other.id !== next.id
    && targets.some(target => equivalentOverlap(target, other)))
  const realOnly = { includeProvisional: false }
  const before = activePeriods(originalRecords, projectTimeline(originalRecords, completed, now), now, realOnly)
  const others = activePeriods(records, timeline, now, realOnly).filter(period => period.id !== next.id)
  const duplicate = directDuplicate ?? introducedOverlap(before, others)
  if (duplicate) {
    throw new EngineError(409, 'MEMORY_ALREADY_EXISTS', 'The correction would duplicate an active memory.', {
      existingMemoryId: duplicate.id,
    })
  }

  const { evidence, validityEvidence, ...historical } = current
  delete historical.versions
  delete historical.suppressedAt
  await writer.saveVersion(historical)
  await writer.saveMemory(next)
  if (suppliesClaim) {
    await writer.appendEvidence(next.id, next.version, 'claim', {
      content: next.content,
      claim: next.claim,
      sourceType: next.sourceType,
      evidenceAuthority: next.evidenceAuthority,
      confidence: 1,
      observedAt: now,
      extractedAt: now,
      extractionMethod: 'correction',
    })
  } else {
    for (const record of evidence) {
      await writer.appendEvidence(next.id, next.version, 'claim', record)
    }
  }
  if (changesValidity) {
    await writer.appendEvidence(next.id, next.version, 'validity', {
      validFrom: next.validFrom,
      validUntil: next.originalValidUntil,
      correctedAt: now,
      extractionMethod: 'correction',
    })
  } else {
    for (const record of validityEvidence) {
      await writer.appendEvidence(next.id, next.version, 'validity', record)
    }
  }
  if (changesContent) {
    await writer.saveEmbedding(next.id, vector)
  }
  await commitTimeline(writer, memory, records, timeline, now)
  return { statusCode: 200, body: await writer.findMemory(memory.id, now) }
}

export function createMutations({ store, provider, clock = () => new Date() }) {
  async function mutate(operation, target, payload, key, perform, prepare) {
    const digest = requestDigest(payload)
    const initial = await store.snapshot(async (reader) => {
      const replay = await reader.readReplay(operation, target, key)
      if (replay !== null) {
        return { replay }
      }
      const memory = await reader.readMemory(target)
      if (memory === null) {
        throw notFound()
      }
      return { memory, generation: await reader.generation(memory.userId) }
    })
    if (initial.replay !== undefined) {
      return resolveReplay(initial.replay, digest)
    }
    const prepared = await prepare?.(initial.memory)
    const { userId } = initial.memory
    return store.writeUser(userId, async (writer) => {
      if (initial.generation !== await writer.generation(userId)) {
        throw notFound()
      }
      const replay = await writer.readReplay(operation, target, key)
      if (replay !== null) {
        return resolveReplay(replay, digest)
      }
      const memory = await writer.readMemory(target)
      if (memory === null) {
        throw notFound()
      }
      if (operation === 'patch' && memory.version !== initial.memory.version) {
        throw new EngineError(409, 'MEMORY_CHANGED', 'The memory changed before the correction committed. Retry the request.')
      }
      const result = await perform(writer, memory, new Date(clock()).toISOString(), prepared)
      await writer.saveReplay({ userId, operation, target, key, digest, ...result })
      return result
    })
  }

  async function patch(id, payload, { idempotencyKey } = {}) {
    if (Object.hasOwn(payload, 'claim') !== Object.hasOwn(payload, 'content')) {
      throw new EngineError(400, 'INVALID_CORRECTION', 'A structured claim correction requires claim and content.')
    }
    if (Object.hasOwn(payload, 'status')) {
      if (payload.status !== 'archived' || Object.keys(payload).length !== 1) {
        throw new EngineError(400, 'INVALID_CORRECTION', 'Archiving must be the only change in the request.')
      }
      return mutate('patch', id, payload, idempotencyKey, archive)
    }
    const correction = payload.claim === undefined ? payload : { ...payload, claim: normalizeClaim(payload.claim) }
    return mutate('patch', id, payload, idempotencyKey,
      (writer, memory, now, embedding) => correct(writer, memory, correction, embedding, now),
      async (memory) => {
        if (payload.content === undefined || payload.content === memory.content) {
          return undefined
        }
        const embeddings = await provider.embed([payload.content])
        validateEmbeddings(embeddings, 1)
        return embeddings[0]
      })
  }

  function suppress(id, { idempotencyKey } = {}) {
    return mutate('suppress', id, {}, idempotencyKey, async (writer, memory, now) => {
      if (memory.suppressedAt === null) {
        await writer.saveMemory({ ...memory, suppressedAt: now, updatedAt: now })
      }
      return noContent
    })
  }

  function deleteMemory(id, { idempotencyKey } = {}) {
    return mutate('delete', id, {}, idempotencyKey, async (writer, memory, now) => {
      await writer.removeMutationReplays(memory.userId, id)
      await writer.removeMemory(id)
      await rebuildTimeline(writer, memory, now)
      return noContent
    })
  }

  async function purge(userId) {
    await store.orderPurge(() => store.writeUser(userId, (writer) => writer.purgeUser(userId)))
    return noContent
  }

  return { patch, suppress, deleteMemory, purge }
}
