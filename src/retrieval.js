import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { compareClaims, comparisonKey } from './claims.js'
import { EngineError, unusableOutput } from './errors.js'
import { validateEmbeddings } from './extraction.js'

export const DEFAULT_MIN_CONFIDENCE = 0.8
export const DEFAULT_MAX_MEMORIES = 10
export const DEFAULT_PAGE_LIMIT = 25

const MIN_SEMANTIC_SIMILARITY = 0.2
const MAX_PROFILE_SUMMARY_MEMORIES = 20
const AUTHORITY = { correction: 3, explicit: 2, inferred: 1 }
const IMPORTANCE = { high: 3, medium: 2, low: 1 }
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'for', 'from', 'how', 'i', 'in', 'is', 'it', 'me', 'my', 'of',
  'on', 'or', 'our', 'should', 'that', 'the', 'this', 'to', 'we', 'what', 'when', 'which',
  'with', 'would', 'you', 'your',
])

function words(text) {
  return new Set((text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => !STOP_WORDS.has(word)))
}

function searchableText(memory, includeId = false) {
  const { relationship, qualifiers, value } = memory.claim ?? {}
  return [
    memory.content,
    memory.topic,
    memory.category,
    relationship?.replace(/([a-z])([A-Z])/g, '$1 $2'),
    typeof value === 'string' ? value : '',
    ...Object.values(qualifiers ?? {}),
    includeId ? memory.id : '',
  ].join(' ')
}

function structuredRelevance(queryWords, memory, includeId) {
  if (queryWords.size === 0) return 0
  const memoryWords = words(searchableText(memory, includeId))
  let matches = 0
  for (const word of queryWords) {
    if (memoryWords.has(word)) matches += 1
  }
  return matches / queryWords.size
}

function comparableMemories(memories) {
  const groups = new Map()
  for (const memory of memories) {
    const key = comparisonKey(memory)
    if (key == null) continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(memory)
  }
  return groups
}

function expandMatches(seeds, memories, savedConflicts) {
  const expanded = new Set(seeds)
  for (const group of comparableMemories(memories).values()) {
    if (!group.some(memory => seeds.has(memory.id))) continue
    for (const memory of group) expanded.add(memory.id)
  }
  for (const { leftId, rightId } of savedConflicts) {
    if (seeds.has(leftId) || seeds.has(rightId)) {
      expanded.add(leftId)
      expanded.add(rightId)
    }
  }
  return expanded
}

function isCandidate(memory, now, filters) {
  return memory.status === 'active'
    && !memory.suppressedAt
    && Date.parse(memory.validFrom) <= now
    && (!memory.validUntil || now < Date.parse(memory.validUntil))
    && (!filters.categories || filters.categories.includes(memory.category))
    && (filters.includeInferred !== false || memory.sourceType !== 'inferred')
}

function conflictPairs(candidates, savedConflicts, combined) {
  const candidateIds = new Set(candidates.map(memory => memory.id))
  const pairs = savedConflicts.filter(({ leftId, rightId }) => candidateIds.has(leftId) && candidateIds.has(rightId))
  if (!combined) return pairs

  for (const group of comparableMemories(candidates).values()) {
    const userMemories = group.filter(memory => memory.applicationId == null)
    const applicationMemories = group.filter(memory => memory.applicationId != null)
    for (const userMemory of userMemories) {
      for (const applicationMemory of applicationMemories) {
        if (compareClaims(userMemory, applicationMemory) === 'contradictory') {
          pairs.push({ leftId: userMemory.id, rightId: applicationMemory.id })
        }
      }
    }
  }
  return pairs
}

function eligibleMemories(candidates, conflicts, cutoff, includeConflicts) {
  const conflictedIds = new Set(conflicts.flatMap(({ leftId, rightId }) => [leftId, rightId]))
  const confident = candidates.filter(memory => memory.confidence >= cutoff)
  const warnings = confident.some(memory => conflictedIds.has(memory.id))
    ? [{ code: 'UNRESOLVED_MEMORY_CONFLICT' }]
    : []
  const eligible = includeConflicts ? confident : confident.filter(memory => !conflictedIds.has(memory.id))
  return { eligible, warnings }
}

export async function readEligibleProfile(reader, { userId, applicationId }, now, minConfidence) {
  const scope = { userId, applicationId, mode: 'exact' }
  const memories = await reader.listScope(scope, now)
  const candidates = memories.filter(memory => isCandidate(memory, now, {}))
  const conflicts = conflictPairs(candidates, await reader.listConflicts(scope), false)
  return eligibleMemories(candidates, conflicts, minConfidence, false)
}

function rankMemories(memories, score = () => 0) {
  return [...memories].sort((left, right) => (
    score(right) - score(left)
    || Date.parse(right.observedAt) - Date.parse(left.observedAt)
    || right.confidence - left.confidence
    || AUTHORITY[right.evidenceAuthority] - AUTHORITY[left.evidenceAuthority]
    || IMPORTANCE[right.importance] - IMPORTANCE[left.importance]
    || left.id.localeCompare(right.id)
  ))
}

export function createRetrieval({
  store,
  provider,
  clock = () => new Date(),
  minConfidence = DEFAULT_MIN_CONFIDENCE,
  observeRetrieval,
}) {
  async function retrieve(payload, { requestId = randomUUID() } = {}) {
    const {
      userId, applicationId, mode = 'exact', query, filters = {}, limits = {},
    } = payload
    const scope = { userId, applicationId, mode }
    const now = new Date(clock())
    const cutoff = filters.minConfidence ?? minConfidence
    const maxMemories = limits.maxMemories ?? DEFAULT_MAX_MEMORIES
    const queryWords = words(query)

    let embedding
    try {
      const vectors = await provider.embed([query])
      validateEmbeddings(vectors, 1)
      embedding = vectors[0]
    } catch {
      // The structured rerank and conflict rules are shared with the hybrid path.
    }

    const { candidates, conflicts, relevance } = await store.snapshot(async reader => {
      const memories = await reader.listSelected(scope, now)
      const savedConflicts = await reader.listConflicts(scope)
      const vectorMatches = embedding ? await reader.searchVectors(scope, embedding) : []
      const similarities = new Map(vectorMatches.map(({ memoryId, similarity }) => [memoryId, similarity]))
      const structuredMatches = memories.map(memory => [memory.id, structuredRelevance(queryWords, memory)])
      const seeds = new Set(structuredMatches.filter(([, score]) => score > 0).map(([id]) => id))
      for (const { memoryId, similarity } of vectorMatches) {
        if (similarity >= MIN_SEMANTIC_SIMILARITY) seeds.add(memoryId)
      }

      const expanded = expandMatches(seeds, memories, savedConflicts)
      const selected = memories.filter(memory => expanded.has(memory.id) && isCandidate(memory, now, filters))
      return {
        candidates: selected,
        conflicts: conflictPairs(selected, savedConflicts, mode === 'combined' && applicationId != null),
        relevance: new Map(structuredMatches.map(([id, score]) => [id, score + Math.max(0, similarities.get(id) ?? 0)])),
      }
    })

    const { eligible, warnings } = eligibleMemories(candidates, conflicts, cutoff, filters.includeConflicts)
    await observeRetrieval?.({ requestId, candidates, conflicts, cutoff, eligibleIds: eligible.map(({ id }) => id) })
    if (!embedding) warnings.unshift({ code: 'SEMANTIC_SEARCH_UNAVAILABLE' })
    const selected = rankMemories(eligible, memory => relevance.get(memory.id) ?? 0).slice(0, maxMemories)

    return {
      context: selected.map(({ id, category, content, confidence, sourceType }) => ({
        memoryId: id, category, content, confidence, sourceType,
      })),
      warnings,
    }
  }

  async function profile(userId, { applicationId, requestId = randomUUID() } = {}) {
    const now = new Date(clock())
    return store.snapshot(async reader => {
      const { eligible, warnings } = await readEligibleProfile(reader, { userId, applicationId }, now, minConfidence)
      return { status: 'ok', requestId, userId, ...(applicationId == null ? {} : { applicationId }), memories: rankMemories(eligible), warnings }
    })
  }

  async function readProfileSummaryInputs(scope) {
    return store.snapshot(async reader => {
      const now = new Date(clock())
      const { eligible, warnings } = await readEligibleProfile(reader, scope, now, minConfidence)
      const memories = rankMemories(eligible, memory => IMPORTANCE[memory.importance])
        .slice(0, MAX_PROFILE_SUMMARY_MEMORIES)
        .map(({ id, category, content, claim, sourceType }) => ({ id, category, content, claim, sourceType }))
      return { asOf: now.toISOString(), memories, warnings }
    })
  }

  async function profileSummary(userId, { applicationId } = {}) {
    const scope = { userId, applicationId }
    const initial = await readProfileSummaryInputs(scope)
    if (initial.memories.length === 0) {
      return { asOf: initial.asOf, summary: [], warnings: initial.warnings }
    }

    const { summary } = await provider.summarizeProfile(initial.memories)
    const suppliedIds = new Set(initial.memories.map(({ id }) => id))
    if (summary.some(({ memoryIds }) =>
      !Array.isArray(memoryIds) || memoryIds.length === 0 || memoryIds.some(id => !suppliedIds.has(id)))) {
      throw unusableOutput('Each profile summary statement must cite one or more supplied memory IDs')
    }

    const confirmed = await readProfileSummaryInputs(scope)
    if (!isDeepStrictEqual(initial.memories, confirmed.memories)) {
      throw new EngineError(409, 'PROFILE_SUMMARY_INPUTS_CHANGED', 'Profile summary inputs changed during generation. Retry the request.')
    }
    return { asOf: confirmed.asOf, summary, warnings: confirmed.warnings }
  }

  async function list(userId, { applicationId, q, limit = DEFAULT_PAGE_LIMIT, offset = 0 } = {}) {
    const memories = await store.snapshot(reader => reader.listScope({ userId, applicationId }, new Date(clock())))
    const queryWords = q ? words(q) : undefined
    const relevance = new Map(memories.map(memory => [memory.id, queryWords ? structuredRelevance(queryWords, memory, true) : 0]))
    const matching = queryWords ? memories.filter(memory => relevance.get(memory.id) > 0) : memories
    return {
      memories: rankMemories(matching, memory => relevance.get(memory.id) ?? 0).slice(offset, offset + limit),
      limit, offset, total: matching.length,
    }
  }

  return { retrieve, profile, profileSummary, list }
}
