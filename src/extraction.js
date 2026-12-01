import { isDeepStrictEqual } from 'node:util'
import { DateTime, IANAZone } from 'luxon'
import { normalizeClaim } from './claims.js'
import { unusableOutput } from './errors.js'

export const CATEGORIES = Object.freeze([
  'profile', 'preferences', 'skills', 'interests', 'goals', 'constraints', 'projects', 'decisions', 'events'
])
export const EMBEDDING_DIMENSIONS = 1536

const sourceTypes = ['explicit', 'confirmed', 'inferred']
const importanceLevels = ['low', 'medium', 'high']

export function isTimeZone(value) {
  return typeof value === 'string' && IANAZone.isValidZone(value)
}

export function prepareExtractionInput(payload, { receivedAt }) {
  const observedAt = payload.observedAt ?? new Date(receivedAt).toISOString()
  const timeZone = payload.timeZone ?? 'UTC'
  if (payload.messages) {
    const messages = payload.messages.map((message, index) => ({ ...message, turnRef: `turn_${index + 1}` }))
    return { messages, observedAt, timeZone }
  }
  return { profileFields: payload.profileFields, observedAt, timeZone }
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function supportsExcerpt(source, excerpt) {
  return typeof source === 'string' && hasText(excerpt) && source.includes(excerpt)
}

function citedTurn(turns, citation) {
  const turn = turns.get(citation?.turnRef)
  if (!turn || !supportsExcerpt(turn.content, citation.excerpt)) {
    throw unusableOutput('The model returned an invalid conversation citation')
  }
  return turn
}

function conversationEvidence(conversation, turns, sourceType) {
  const primary = citedTurn(turns, conversation?.primary)
  if (primary.role !== 'user' || !Array.isArray(conversation.context)) {
    throw unusableOutput('A conversation citation requires a primary user turn and a context list')
  }
  const context = conversation.context.map(citation => ({ cited: citedTurn(turns, citation), excerpt: citation.excerpt }))
  if (sourceType === 'confirmed' && !context.some(({ cited }) => cited.index < primary.index)) {
    throw unusableOutput('A confirmed claim requires a citation to an earlier turn')
  }
  return {
    evidence: {
      role: primary.role,
      excerpt: conversation.primary.excerpt,
      context: context.map(({ cited, excerpt }) => ({ role: cited.role, excerpt }))
    },
    primary,
    supportedTurns: new Set([primary.turnRef, ...context.map(({ cited }) => cited.turnRef)])
  }
}

function resolveField(root, pointer) {
  if (typeof pointer !== 'string' || !pointer.startsWith('/') || /~(?![01])/u.test(pointer)) {
    throw unusableOutput('The model returned an invalid JSON Pointer')
  }
  let value = root
  for (const segment of pointer.slice(1).split('/')) {
    const key = segment.replaceAll('~1', '/').replaceAll('~0', '~')
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key) ||
        (Array.isArray(value) && !/^(0|[1-9]\d*)$/u.test(key))) {
      throw unusableOutput('The model cited a missing profile field')
    }
    value = value[key]
  }
  return value
}

function profileEvidence(profile, fields) {
  if (!Array.isArray(profile?.fields) || profile.fields.length === 0 ||
      !['direct', 'prose'].includes(profile.kind)) {
    throw unusableOutput('Each profile claim requires a cited profile field')
  }
  return {
    fields: profile.fields.map(citation => {
      const value = resolveField(fields, citation?.path)
      const hasValue = Object.hasOwn(citation, 'value')
      const hasExcerpt = Object.hasOwn(citation, 'excerpt')
      if (hasValue === hasExcerpt) {
        throw unusableOutput('Each profile citation requires one value or excerpt')
      }
      if (profile.kind === 'direct' && hasValue && isDeepStrictEqual(value, citation.value)) {
        return { path: citation.path, value }
      }
      if (profile.kind === 'prose' && supportsExcerpt(value, citation.excerpt)) {
        return { path: citation.path, excerpt: citation.excerpt }
      }
      throw unusableOutput('The cited profile evidence differs from the submitted field')
    })
  }
}

function resolveDate(timing, { timeZone, observedAt, turns, supportedTurns, primary }) {
  if (timing == null) {
    return null
  }
  let date
  if (timing.kind === 'instant' && typeof timing.value === 'string' && /T.+(?:Z|[+-]\d\d:\d\d)$/iu.test(timing.value)) {
    date = DateTime.fromISO(timing.value, { setZone: true })
  } else if (timing.kind === 'date' && typeof timing.value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(timing.value)) {
    date = DateTime.fromISO(timing.value, { zone: timeZone }).startOf('day')
  } else if (timing.kind === 'relativeDays' && Number.isSafeInteger(timing.value)) {
    const turnRef = timing.turnRef ?? primary?.turnRef
    if (turnRef && !supportedTurns?.has(turnRef)) {
      throw unusableOutput('A relative date must reference a cited turn')
    }
    const anchor = turns.get(turnRef)?.observedAt ?? observedAt
    date = DateTime.fromISO(anchor, { zone: timeZone }).plus({ days: timing.value }).startOf('day')
  }
  if (!date?.isValid) {
    throw unusableOutput('The model returned an invalid claim date')
  }
  return date.toUTC().toJSDate().toISOString()
}

function prepareCandidate(input, candidate, result, turns, extractedAt) {
  if (!candidate || !CATEGORIES.includes(candidate.category) || !hasText(candidate.content) ||
      !hasText(candidate.topic) || !sourceTypes.includes(candidate.sourceType) ||
      !importanceLevels.includes(candidate.importance) || !Number.isFinite(candidate.confidence) ||
      candidate.confidence < 0 || candidate.confidence > 1) {
    throw unusableOutput('The model returned an invalid memory candidate')
  }
  let claim
  try {
    claim = normalizeClaim(candidate.claim)
  } catch {
    throw unusableOutput('The model returned an invalid structured claim')
  }

  let supporting
  if (input.messages) {
    if (candidate.profile != null) {
      throw unusableOutput('Conversation claims require conversation citations')
    }
    supporting = conversationEvidence(candidate.conversation, turns, candidate.sourceType)
  } else {
    if (candidate.conversation != null) {
      throw unusableOutput('Profile claims require profile citations')
    }
    supporting = { evidence: profileEvidence(candidate.profile, input.profileFields) }
  }

  const observedAt = new Date(supporting.primary?.observedAt ?? input.observedAt).toISOString()
  const timing = { ...supporting, timeZone: input.timeZone, observedAt: input.observedAt, turns }
  const statedStart = resolveDate(candidate.validFrom, timing)
  const validFrom = statedStart ?? observedAt
  const explicitOpenEnd = candidate.validUntil?.kind === 'open'
  const validUntil = explicitOpenEnd ? null : resolveDate(candidate.validUntil, timing)
  if (validUntil !== null && validUntil <= validFrom) {
    throw unusableOutput('The model returned an empty or reversed validity period')
  }
  if (!input.messages && candidate.sourceType !== 'explicit') {
    return null
  }

  const { sourceType } = candidate
  const direct = candidate.profile?.kind === 'direct'
  const importance = direct ? 'medium' : candidate.importance
  const confidence = direct ? 1 : candidate.confidence
  const evidenceAuthority = sourceType === 'inferred' ? 'inferred' : 'explicit'
  let replacement = null
  if (candidate.replacement != null && sourceType !== 'inferred') {
    const { fromValue } = candidate.replacement
    if (fromValue !== null && (typeof fromValue !== typeof claim.value ||
        (typeof fromValue === 'number' && !Number.isFinite(fromValue)) ||
        (typeof fromValue === 'string' && !hasText(fromValue)))) {
      throw unusableOutput('The model returned an invalid replacement claim')
    }
    replacement = { fromValue }
  }
  return {
    category: candidate.category,
    topic: candidate.topic.trim(),
    content: candidate.content.trim(),
    claim,
    importance,
    validFrom,
    validUntil,
    explicitStart: statedStart !== null,
    explicitOpenEnd,
    replacement,
    evidence: {
      ...supporting.evidence,
      sourceType,
      evidenceAuthority,
      confidence,
      observedAt,
      extractedAt,
      extractionMethod: 'model',
      extractionModelId: result.modelId,
      promptVersion: result.promptVersion
    }
  }
}

export function prepareExtraction(payload, result, { receivedAt, extractedAt = receivedAt }) {
  if (!Array.isArray(result?.candidates) || !hasText(result.modelId) || !hasText(result.promptVersion)) {
    throw unusableOutput('The model returned an invalid extraction result')
  }
  const input = prepareExtractionInput(payload, { receivedAt })
  const turns = new Map(input.messages?.map((turn, index) => [turn.turnRef, { ...turn, index }]))
  return result.candidates
    .map(candidate => prepareCandidate(input, candidate, result, turns, new Date(extractedAt).toISOString()))
    .filter(Boolean)
}

export function validateEmbeddings(vectors, expectedCount) {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount || vectors.some(vector =>
    !Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS ||
    !vector.every(value => typeof value === 'number' && Number.isFinite(Math.fround(value))) ||
    !vector.some(value => Math.fround(value) !== 0))) {
    throw unusableOutput('The model returned malformed embeddings')
  }
  return vectors
}
