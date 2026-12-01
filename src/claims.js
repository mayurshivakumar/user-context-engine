import { EngineError } from './errors.js'

export const CLAIM_CATALOG_VERSION = 1

const catalog = new Map([
  ['preferredLanguage', { qualifiers: ['project', 'task'], valueType: 'string' }],
  ['requiredLanguage', { qualifiers: ['project', 'task'], valueType: 'string' }],
  ['projectTechnology', { qualifiers: ['project', 'component', 'technologyRole'], valueType: 'string' }],
  ['skillMembership', { qualifiers: ['skill'], valueType: 'boolean' }]
])

export function normalizeText(value) {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
}

function isNonemptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function normalizeClaim(input) {
  if (!input || !isNonemptyString(input.relationship) || !input.qualifiers ||
      typeof input.qualifiers !== 'object' || Array.isArray(input.qualifiers) ||
      !['string', 'boolean', 'number'].includes(typeof input.value) ||
      (typeof input.value === 'string' && !isNonemptyString(input.value)) ||
      (typeof input.value === 'number' && !Number.isFinite(input.value)) ||
      (input.negated !== undefined && typeof input.negated !== 'boolean') ||
      (input.cardinality !== undefined && !['single', 'multiple'].includes(input.cardinality))) {
    throw new EngineError(400, 'INVALID_CLAIM', 'Supply a relationship, a scalar value, and qualifiers')
  }
  const relationship = input.relationship.trim()
  const definition = catalog.get(relationship)
  const qualifiers = Object.fromEntries(Object.entries(input.qualifiers)
    .filter(([, value]) => value !== null)
    .map(([key, value]) => {
      if (!isNonemptyString(key) || !isNonemptyString(value) ||
          (definition && !definition.qualifiers.includes(key))) {
        throw new EngineError(400, 'INVALID_CLAIM', `Invalid qualifier for ${relationship}`)
      }
      return [key, value.trim()]
    }))
  if ((definition && typeof input.value !== definition.valueType) ||
      (relationship === 'skillMembership' && !qualifiers.skill)) {
    throw new EngineError(400, 'INVALID_CLAIM', `Invalid value or qualifiers for ${relationship}`)
  }
  const skill = relationship === 'skillMembership'
  const negated = skill ? Boolean(input.negated) !== !input.value : input.negated
  let value = typeof input.value === 'string' ? input.value.trim() : input.value
  if (skill) value = true
  return {
    relationship,
    qualifiers,
    value,
    ...(negated ? { negated: true } : {}),
    ...(input.cardinality === 'multiple' ? { cardinality: 'multiple' } : {})
  }
}

function normalizedValue(value) {
  return typeof value === 'string' ? normalizeText(value) : value
}

function normalizedQualifiers(qualifiers) {
  return Object.entries(qualifiers).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => [normalizeText(key), normalizeText(value)])
}

export function comparisonKey(memory) {
  const { claim } = memory
  if (!claim || !catalog.has(claim.relationship)) {
    return null
  }
  return JSON.stringify([CLAIM_CATALOG_VERSION, claim.relationship, normalizedQualifiers(claim.qualifiers)])
}

export function claimIdentity(input) {
  const claim = normalizeClaim(input)
  return JSON.stringify([
    normalizeText(claim.relationship), normalizedQualifiers(claim.qualifiers),
    normalizedValue(claim.value), Boolean(claim.negated), claim.cardinality ?? 'single'
  ])
}

export function compareClaims(left, right) {
  const leftKey = comparisonKey(left)
  const rightKey = comparisonKey(right)
  if (!leftKey && !rightKey) {
    return normalizeText(left.content) === normalizeText(right.content) ? 'equivalent' : 'compatible'
  }
  if (leftKey !== rightKey) {
    return 'compatible'
  }
  const a = left.claim
  const b = right.claim
  if (normalizedValue(a.value) === normalizedValue(b.value)) {
    if (Boolean(a.negated) !== Boolean(b.negated)) {
      return 'contradictory'
    }
    return (a.cardinality ?? 'single') === (b.cardinality ?? 'single') ? 'equivalent' : 'compatible'
  }
  if (!a.negated && !b.negated && a.cardinality !== 'multiple' && b.cardinality !== 'multiple') {
    return 'contradictory'
  }
  return 'compatible'
}
