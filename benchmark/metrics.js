import { claimIdentity, compareClaims } from '../src/claims.js'

export const METRICS_VERSION = 'v2'

export function measureExtraction(expected, candidates, inputTokens, userOnly = false) {
  const annotations = new Map(expected.map(({ claim, sourceType, userOnlySourceType }) => [claimIdentity(claim), {
    confirmed: sourceType === 'confirmed',
    availableType: userOnly ? (userOnlySourceType === undefined ? sourceType : userOnlySourceType) : sourceType
  }]))
  const seen = new Set()
  let duplicates = 0
  let supported = 0
  let sourceTypeCorrect = 0
  let confirmedMatched = 0
  for (const candidate of candidates) {
    let key
    try {
      key = claimIdentity(candidate?.claim)
    } catch (error) {
      if (error.code !== 'INVALID_CLAIM') throw error
      continue
    }
    if (seen.has(key)) {
      duplicates += 1
      continue
    }
    seen.add(key)
    const annotation = annotations.get(key)
    if (annotation?.confirmed) confirmedMatched += 1
    if (annotation?.availableType != null) {
      supported += 1
      if (candidate.sourceType === annotation.availableType) sourceTypeCorrect += 1
    }
  }
  return {
    candidates: candidates.length, duplicates, expected: annotations.size, supported, sourceTypeCorrect,
    unsupported: candidates.length - duplicates - supported,
    confirmed: [...annotations.values()].filter(annotation => annotation.confirmed).length,
    confirmedMatched,
    inputTokens: inputTokens ?? 0, tokenUsageReports: inputTokens === undefined ? 0 : 1
  }
}

const rate = (numerator, denominator) => denominator ? numerator / denominator : null
const sum = (rows, selector) => rows.reduce((total, row) => total + selector(row), 0)
const mean = rows => rate(sum(rows, value => value), rows.length)

export function summarizeExtraction(results) {
  const totals = Object.fromEntries(Object.keys(measureExtraction([], [])).map(key => [key, sum(results, row => row[key])]))
  return {
    ...totals,
    precision: rate(totals.supported, totals.candidates - totals.duplicates),
    recall: rate(totals.supported, totals.expected),
    confirmedRecall: rate(totals.confirmedMatched, totals.confirmed),
    sourceTypeAccuracy: rate(totals.sourceTypeCorrect, totals.supported)
  }
}

function otherEnd({ leftId, rightId }, memoryId) {
  if (leftId === memoryId) return rightId
  if (rightId === memoryId) return leftId
  return undefined
}

export function measureRetrieval(expected, body, diagnostics, resolveId, latencyMs) {
  const { candidates, conflicts, cutoff, eligibleIds } = diagnostics
  const byId = new Map(candidates.map(memory => [memory.id, memory]))
  const relevantIds = expected.relevant.map(resolveId)
  const expectedWithoutLowInferredConflicts = (expected.expectedWithoutLowInferredConflicts ?? []).map(resolveId)
  const expectedIds = [...relevantIds, ...expectedWithoutLowInferredConflicts]
  const relevant = new Set(relevantIds.filter(Boolean))
  const stale = new Set((expected.stale ?? []).map(resolveId).filter(Boolean))
  const potential = new Set(expectedIds.filter(Boolean))
  const eligible = new Set(eligibleIds)
  let conflictLoss = 0
  let conflictLossEligible = 0
  if (!expected.filters?.includeConflicts) {
    for (const id of potential) {
      const memory = byId.get(id)
      if (!memory || memory.sourceType === 'inferred' || memory.confidence < cutoff) continue
      conflictLossEligible += 1
      const rivals = conflicts.map(pair => otherEnd(pair, id)).filter(Boolean).map(rival => byId.get(rival))
      if (!eligible.has(id) && rivals.length && rivals.every(rival => rival?.sourceType === 'inferred' && rival.confidence < cutoff)) {
        conflictLoss += 1
      }
    }
  }

  const warning = body.warnings.some(item => item.code === 'UNRESOLVED_MEMORY_CONFLICT')
  const checkConflict = expected.expectedWarning !== undefined || expected.filters?.includeInferred === false
  const conflictPairsCorrect = (expected.expectedConflictPairs ?? []).every(([leftRef, rightRef]) => {
    const leftId = resolveId(leftRef)
    const rightId = resolveId(rightRef)
    return leftId && rightId && conflicts.some(pair => otherEnd(pair, leftId) === rightId)
  })
  const memoryIds = body.context.map(({ memoryId }) => memoryId)
  const firstFive = memoryIds.slice(0, 5)
  const returned = memoryIds.map(id => byId.get(id)).filter(Boolean)
  return {
    latencyMs,
    memoryIds,
    warnings: body.warnings,
    relevant: memoryIds.filter(id => relevant.has(id)).length,
    relevantAt5: firstFive.filter(id => relevant.has(id)).length,
    slotsAt5: firstFive.length || Number(expected.relevant.length > 0),
    expectedUseful: expected.relevant.length > 0,
    stale: memoryIds.filter(id => stale.has(id)).length,
    temporal: Boolean(expected.stale?.length),
    checkConflict,
    conflictCorrect: Number(expectedIds.every(Boolean) && warning === (expected.expectedWarning ?? false) && conflictPairsCorrect &&
      memoryIds.length === relevant.size && memoryIds.every(id => relevant.has(id))),
    conflictLoss,
    conflictLossEligible,
    containsContradiction: returned.some((memory, i) => returned.slice(i + 1)
      .some(other => compareClaims(memory, other) === 'contradictory'))
  }
}

function percentile(values, fraction) {
  if (values.length === 0) return null
  const ordered = [...values].sort((a, b) => a - b)
  return ordered[Math.ceil(fraction * ordered.length) - 1]
}

export function summarizeRetrieval(primary, requests, answers) {
  const conflictCases = requests.filter(row => row.checkConflict)
  const temporalCases = requests.filter(row => row.temporal)
  const usefulCases = primary.filter(row => row.expectedUseful)
  const latencies = primary.map(row => row.latencyMs)
  return {
    precisionAt5: rate(sum(primary, row => row.relevantAt5), sum(primary, row => row.slotsAt5)),
    conflictResolutionAccuracy: rate(sum(conflictCases, row => row.conflictCorrect), conflictCases.length),
    staleMemoryRate: rate(sum(temporalCases, row => row.stale), sum(temporalCases, row => row.memoryIds.length)),
    memoryUsefulness: rate(usefulCases.filter(row => row.relevant > 0).length, usefulCases.length),
    preRankingConflictLoss: {
      excluded: sum(primary, row => row.conflictLoss),
      eligible: sum(primary, row => row.conflictLossEligible),
      share: rate(sum(primary, row => row.conflictLoss), sum(primary, row => row.conflictLossEligible))
    },
    personalizationImprovement: mean(answers.map(row => mean(Object.values(row.withMemory.scores)) -
      mean(Object.values(row.withoutMemory.scores)))),
    irrelevantContextRate: rate(sum(primary, row => row.memoryIds.length - row.relevant), sum(primary, row => row.memoryIds.length)),
    contradictionRate: rate(primary.filter(row => row.containsContradiction).length, primary.length),
    contextTokenOverhead: mean(answers.filter(row => Number.isFinite(row.withMemory.inputTokens) &&
      Number.isFinite(row.withoutMemory.inputTokens)).map(row => row.withMemory.inputTokens - row.withoutMemory.inputTokens)),
    retrievalLatencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) }
  }
}
