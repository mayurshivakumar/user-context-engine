import { compareClaims, normalizeText } from './claims.js'
import { effectiveMemory } from './store.js'

export function periodsOverlap(first, second) {
  return (first.validUntil === null || second.validFrom < first.validUntil)
    && (second.validUntil === null || first.validFrom < second.validUntil)
}

function normalizedValue(value) {
  return typeof value === 'string' ? normalizeText(value) : value
}

function replaces(predecessor, successor) {
  const { fromValue } = successor.replacement
  return compareClaims(predecessor, successor) === 'contradictory'
    && (fromValue == null || normalizedValue(predecessor.claim.value) === normalizedValue(fromValue))
}

function hasReplacement(memory, now) {
  return memory.replacement != null
    && (memory.status === 'active' || memory.replacement.effectiveAt <= now)
}

function withinEnd(memory, cutoff, time) {
  return (memory.originalValidUntil === null || time < memory.originalValidUntil)
    && (cutoff === undefined || time < cutoff)
}

function cutoffsAt(memory, effectiveAt, timeline) {
  return memory.replacement?.effectiveAt > effectiveAt ? timeline.prefixCutoffs : timeline.cutoffs
}

export function projectTimeline(records, completed, now) {
  const cutoffs = new Map()
  const prefixCutoffs = new Map()
  const provisionalCutoffs = new Map()
  const timeline = { cutoffs, prefixCutoffs, provisionalCutoffs }
  const links = []
  const replacements = []
  const byId = new Map(records.map(record => [record.id, record]))
  for (const { predecessorId, effectiveAt } of completed) {
    const boundaries = cutoffsAt(byId.get(predecessorId), effectiveAt, timeline)
    const previous = boundaries.get(predecessorId)
    if (previous === undefined || effectiveAt < previous) boundaries.set(predecessorId, effectiveAt)
  }
  const ordered = records.filter(memory => hasReplacement(memory, now))
    .sort((first, second) => first.replacement.effectiveAt.localeCompare(second.replacement.effectiveAt)
      || first.id.localeCompare(second.id))
  for (const successor of ordered) {
    const { effectiveAt } = successor.replacement
    if (successor.validFrom > effectiveAt || !withinEnd(successor, cutoffs.get(successor.id), effectiveAt)) continue
    replacements.push(successor)
    for (const predecessor of records) {
      // A handoff can close a widened prefix and leave the later explicit anchor intact.
      const boundaries = cutoffsAt(predecessor, effectiveAt, timeline)
      if (predecessor.status !== 'active' || predecessor.validFrom >= effectiveAt
          || predecessor.replacement?.effectiveAt === effectiveAt
          || !withinEnd(predecessor, boundaries.get(predecessor.id), effectiveAt)
          || !replaces(predecessor, successor)) {
        continue
      }
      boundaries.set(predecessor.id, effectiveAt)
      links.push({ predecessorId: predecessor.id, replacementId: successor.id, effectiveAt })
    }
  }

  // A return establishes a later period even if the intervening claim has not arrived.
  for (const successor of replacements) {
    if (successor.status !== 'active') continue
    const { effectiveAt } = successor.replacement
    for (const predecessor of records) {
      if (predecessor.status !== 'active' || predecessor.validFrom >= effectiveAt
          || predecessor.replacement?.effectiveAt >= effectiveAt || provisionalCutoffs.has(predecessor.id)
          || !withinEnd(predecessor, cutoffs.get(predecessor.id), effectiveAt)
          || compareClaims(predecessor, successor) !== 'equivalent') {
        continue
      }
      provisionalCutoffs.set(predecessor.id, effectiveAt)
      links.push({ predecessorId: predecessor.id, replacementId: successor.id, effectiveAt, provisional: true })
    }
  }
  return { ...timeline, links, replacements }
}

export function atTime(record, timeline, now, { includeProvisional = true } = {}) {
  const provisional = includeProvisional ? timeline.provisionalCutoffs.get(record.id) : undefined
  const transitionAt = provisional ?? timeline.cutoffs.get(record.id) ?? null
  const prefixTransitionAt = timeline.prefixCutoffs.get(record.id) ?? null
  return effectiveMemory({ ...record, transitionAt, prefixTransitionAt }, now)
}

export function activePeriods(records, timeline, now, options) {
  const periods = []
  for (const record of records) {
    const period = atTime(record, timeline, now, options)
    if (period.status !== 'active') continue
    periods.push(period)
    const prefixEnd = timeline.prefixCutoffs.get(record.id)
    if (prefixEnd > now) {
      const anchored = atTime(record, timeline, prefixEnd, options)
      if (anchored.status === 'active') periods.push(anchored)
    }
  }
  return periods
}

function hasEstablishedPredecessor(records, successor, timeline, start) {
  const { effectiveAt } = successor.replacement
  return records.some(predecessor => {
    const cutoff = cutoffsAt(predecessor, effectiveAt, timeline).get(predecessor.id)
    const period = atTime(predecessor, timeline, start, { includeProvisional: false })
    return period.validFrom <= start && period.validFrom < effectiveAt
      && (predecessor.replacement?.effectiveAt ?? predecessor.validFrom) < effectiveAt
      && (predecessor.status === 'active' || cutoff === effectiveAt)
      && (predecessor.originalValidUntil === null || effectiveAt < predecessor.originalValidUntil)
      && (cutoff === undefined || effectiveAt <= cutoff)
      && replaces(predecessor, successor)
  })
}

export function equivalentPeriod(records, candidate, timeline, similarity) {
  const start = candidate.validFrom
  const equivalents = records.filter(record => record.status === 'active'
    && compareClaims(record, candidate) === 'equivalent')
  const containing = equivalents.filter(record => {
    if (candidate.replacement != null) {
      const repeatsUndatedSwitch = !candidate.explicitStart && record.replacement != null
        && normalizedValue(record.replacement.fromValue) === normalizedValue(candidate.replacement.fromValue)
      if (!repeatsUndatedSwitch && (record.replacement?.effectiveAt ?? record.validFrom) !== start) return false
    }
    const period = atTime(record, timeline, start)
    return period.status === 'active' && period.validFrom <= start
      && (period.validUntil === null || start < period.validUntil)
  }).sort((first, second) => second.validFrom.localeCompare(first.validFrom)
    || (similarity.get(second.id) ?? -2) - (similarity.get(first.id) ?? -2))
  if (containing.length > 0) return containing[0]

  // A later equivalent record belongs to this period only if the evidence spans its
  // start and no recorded switch ends the candidate's validity along the way.
  return equivalents.filter(record => record.validFrom > start
    && (candidate.validUntil === null || record.validFrom < candidate.validUntil)
    && (record.replacement == null || (candidate.replacement == null
      && hasEstablishedPredecessor(records, record, timeline, start))))
    .sort((first, second) => first.validFrom.localeCompare(second.validFrom))
    .find(record => !timeline.replacements.some(successor => {
      const boundary = successor.replacement.effectiveAt
      return start < boundary && boundary <= record.validFrom
        && boundary !== record.replacement?.effectiveAt && replaces(candidate, successor)
    }))
}

export function extendValidity(memory, candidate, records) {
  if (memory.originalValidUntil === null || (!candidate.explicitOpenEnd
      && (candidate.validUntil === null || candidate.validUntil <= memory.originalValidUntil))) {
    return
  }
  let end = candidate.validUntil
  for (const later of records) {
    if (later.status === 'active' && later.validFrom > memory.validFrom
        && (end === null || later.validFrom < end) && compareClaims(memory, later) === 'equivalent') {
      end = later.validFrom
    }
  }
  if (end === null || end > memory.originalValidUntil) memory.originalValidUntil = end
}

export async function commitTimeline(writer, scope, records, timeline, now) {
  await writer.clearPendingTransitions(scope, now)
  for (const link of timeline.links) {
    await writer.saveTransition(link)
  }

  const active = activePeriods(records, timeline, now)
  const conflicts = new Map()
  for (const [index, first] of active.entries()) {
    for (const second of active.slice(index + 1)) {
      if (periodsOverlap(first, second) && compareClaims(first, second) === 'contradictory') {
        const pair = [first.id, second.id].sort()
        conflicts.set(pair.join(':'), pair)
      }
    }
  }
  await writer.replaceConflicts(scope, conflicts.values())
}

export async function rebuildTimeline(writer, scope, now) {
  const records = await writer.readScope(scope)
  const completed = await writer.readCompletedTransitions(scope, now)
  await commitTimeline(writer, scope, records, projectTimeline(records, completed, now), now)
}
