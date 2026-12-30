import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createApp } from '../src/server.js'
import { dbFixture, preference } from './db-fixtures.js'

const setup = dbFixture()
const applicationId = 'app_ide_assistant'
const conflictWarning = { code: 'UNRESOLVED_MEMORY_CONFLICT' }
const javaScriptPreference = 'Prefers JavaScript for the Atlas backend.'
const typeScriptPreference = 'Prefers TypeScript for the Atlas backend.'

async function summaryFixture(t, minConfidence) {
  const fixture = setup()
  let openSnapshots = 0
  const store = {
    ...fixture.store,
    async snapshot(operation) {
      openSnapshots++
      try {
        return await fixture.store.snapshot(operation)
      } finally {
        openSnapshots--
      }
    },
  }
  const modelCalls = []
  fixture.provider.summarizeProfile = async memories => {
    assert.equal(openSnapshots, 0)
    modelCalls.push(memories)
    return { summary: memories.map(({ id, content }) => ({ text: content, memoryIds: [id] })) }
  }
  const { provider, clock, scope: { userId } } = fixture
  const app = await createApp({ store, provider, clock, minConfidence, port: 0 })
  await app.initialize()
  t.after(() => app.stop())
  const userPath = `/v1/users/${userId}`
  const readSummary = appId => app.inject(`${userPath}/profile/summary${appId ? `?applicationId=${appId}` : ''}`)
  return { ...fixture, app, userPath, readSummary, modelCalls }
}

function assertSummary(response, body) {
  assert.equal(response.statusCode, 200, response.payload)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.deepEqual(response.result, body)
}

function assertInputsChanged(response) {
  assert.equal(response.statusCode, 409, response.payload)
  assert.deepEqual(response.result, {
    error: {
      code: 'PROFILE_SUMMARY_INPUTS_CHANGED',
      message: 'Profile summary inputs changed during generation. Retry the request.',
    },
  })
}

async function changeDuringGeneration(h, change, appId) {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const generate = h.provider.summarizeProfile
  h.provider.summarizeProfile = async memories => {
    started.resolve(memories)
    await release.promise
    return generate(memories)
  }
  const pending = h.readSummary(appId)
  try {
    const inputs = await Promise.race([
      started.promise,
      pending.then(response => assert.fail(`Expected summary generation to start: ${response.payload}`)),
    ])
    await change(inputs)
  } finally {
    h.provider.summarizeProfile = generate
    release.resolve()
    await pending
  }
  return pending
}

test('profile summaries use the exact scope and generate a fresh summary on each request', async t => {
  const h = await summaryFixture(t)
  const general = await h.seed(javaScriptPreference)
  const scoped = await h.seed(typeScriptPreference, { claim: preference('TypeScript') }, { applicationId })
  await h.seed('Prefers Kotlin for the Atlas backend.', { claim: preference('Kotlin') }, { applicationId: 'app_other' })
  await h.seed('Prefers Python for the Atlas backend.', { claim: preference('Python') }, {
    userId: `${h.scope.userId}_other`, applicationId,
  })
  const asOf = h.clock().toISOString()
  const callsBefore = h.calls.length

  assertSummary(await h.readSummary(), {
    asOf, summary: [{ text: javaScriptPreference, memoryIds: [general] }], warnings: [],
  })
  for (let index = 0; index < 5; index++) {
    assertSummary(await h.readSummary(applicationId), {
      asOf, summary: [{ text: typeScriptPreference, memoryIds: [scoped] }], warnings: [],
    })
  }
  assert.deepEqual(h.modelCalls[0].map(({ id }) => id), [general])
  const input = [{
    id: scoped, category: 'preferences', content: typeScriptPreference,
    claim: preference('TypeScript'), sourceType: 'explicit',
  }]
  assert.deepEqual(h.modelCalls.slice(1), Array.from({ length: 5 }, () => input))
  assert.equal(h.calls.length, callsBefore)
})

test('profile summaries return conflict warnings without a model call when no memories qualify', async t => {
  const h = await summaryFixture(t)
  await h.seed(javaScriptPreference, {}, { applicationId })
  await h.seed(typeScriptPreference, { claim: preference('TypeScript'), sourceType: 'inferred', confidence: 0.6 }, { applicationId })
  const callsBefore = h.calls.length
  assertSummary(await h.readSummary(applicationId), {
    asOf: h.clock().toISOString(), summary: [], warnings: [conflictWarning],
  })
  assertSummary(await h.readSummary(), { asOf: h.clock().toISOString(), summary: [], warnings: [] })
  assert.deepEqual(h.modelCalls, [])
  assert.equal(h.calls.length, callsBefore)
})

test('profile summaries apply full-scope eligibility before capping the importance-ranked inputs', async t => {
  const h = await summaryFixture(t, 0.9)
  const earlier = { observedAt: '2026-11-10T00:00:00Z' }
  const priority = await h.seed('Keep the Atlas migration on schedule.', {
    category: 'goals', claim: { relationship: 'migrationGoal', value: 'on schedule', qualifiers: { project: 'Atlas' } },
  }, earlier)
  await h.seed(javaScriptPreference)
  await h.seed(typeScriptPreference, {
    claim: preference('TypeScript'), sourceType: 'inferred', confidence: 0.85, importance: 'low',
  }, earlier)
  await h.seed('Prefers Python for project tests.', {
    claim: preference('Python', { project: 'Atlas', task: 'tests' }), confidence: 0.89,
  })
  await h.seed('Prefers Kotlin for the mobile app starting in December.', {
    claim: preference('Kotlin', { project: 'Atlas', task: 'mobile app' }), validFrom: { kind: 'date', value: '2026-12-01' },
  })
  const incidental = []
  for (let index = 0; index < 20; index++) {
    incidental.push(await h.seed(`Attended Atlas sync ${index + 1}.`, {
      category: 'events', importance: 'low', claim: { relationship: 'attendedSync', value: index + 1, qualifiers: { project: 'Atlas' } },
    }))
  }
  incidental.sort((left, right) => left.localeCompare(right))
  const selectedIds = [priority, ...incidental.slice(0, 19)]
  const response = await h.readSummary()
  assert.equal(response.statusCode, 200, response.payload)
  assert.deepEqual(response.result.warnings, [conflictWarning])
  assert.deepEqual(h.modelCalls.map(memories => memories.map(({ id }) => id)), [selectedIds])
  assert.deepEqual(response.result.summary.map(({ memoryIds }) => memoryIds), selectedIds.map(id => [id]))
})

test('profile summaries apply every ranking tie-break before taking the top 20', async t => {
  const earlier = '2026-11-10T00:00:00.000Z'
  const later = '2026-11-20T00:00:00.000Z'
  const inferred = { sourceType: 'inferred', evidenceAuthority: 'inferred' }
  const memory = (number, fields = {}) => ({
    id: `mem_${String(number).padStart(2, '0')}`,
    category: 'goals', content: `Atlas goal ${number}.`,
    claim: { relationship: 'atlasGoal', value: number, qualifiers: { project: 'Atlas' }, cardinality: 'multiple' },
    importance: 'medium', observedAt: earlier, confidence: 0.9, sourceType: 'explicit', evidenceAuthority: 'explicit',
    validFrom: earlier, validUntil: null, suppressedAt: null, status: 'active',
    ...fields,
  })
  // Give the higher-priority memories larger IDs so ID order cannot mask a skipped tie-break.
  const ranked = [
    memory(99, { ...inferred, importance: 'high', confidence: 0.8 }),
    memory(98, { ...inferred, observedAt: later, confidence: 0.8 }),
    memory(97, { confidence: 1, evidenceAuthority: 'correction' }),
    memory(96, { confidence: 1 }),
    memory(95, { ...inferred, confidence: 1 }),
    ...Array.from({ length: 16 }, (_, index) => memory(index + 1)),
  ]
  const modelCalls = []
  const app = await createApp({
    store: {
      snapshot: operation => operation({ listScope: async () => ranked.toReversed(), listConflicts: async () => [] }),
    },
    provider: {
      async summarizeProfile(memories) {
        modelCalls.push(memories.map(({ id }) => id))
        const [{ id, content }] = memories
        return { summary: [{ text: content, memoryIds: [id] }] }
      },
    },
    clock: () => new Date(later), port: 0,
  })
  await app.initialize()
  t.after(() => app.stop())

  const response = await app.inject('/v1/users/usr_ranked/profile/summary')
  assert.equal(response.statusCode, 200, response.payload)
  assert.deepEqual(modelCalls, [ranked.slice(0, 20).map(({ id }) => id)])
})

test('profile summaries reject every draft containing a missing or unknown citation', async t => {
  const h = await summaryFixture(t)
  const known = await h.seed(javaScriptPreference)
  const otherScope = await h.seed(typeScriptPreference, { claim: preference('TypeScript') }, { applicationId })
  for (const citation of [{}, { memoryIds: [] }, { memoryIds: ['mem_unknown'] }, { memoryIds: [known, otherScope] }]) {
    h.provider.summarizeProfile = async () => ({ summary: [
      { text: javaScriptPreference, memoryIds: [known] },
      { text: typeScriptPreference, ...citation },
    ] })
    const response = await h.readSummary()
    assert.equal(response.statusCode, 502, response.payload)
    assert.deepEqual(response.result, { error: {
      code: 'UNUSABLE_MODEL_OUTPUT', message: 'Each profile summary statement must cite one or more supplied memory IDs',
    } })
  }
})

test('profile summaries reject drafts after a selected memory is suppressed', async t => {
  const h = await summaryFixture(t)
  const id = await h.seed(javaScriptPreference)
  const response = await changeDuringGeneration(h, async inputs => {
    assert.deepEqual(inputs.map(memory => memory.id), [id])
    const suppressed = await h.app.inject({ method: 'POST', url: `/v1/memories/${id}/suppress` })
    assert.equal(suppressed.statusCode, 204, suppressed.payload)
  })
  assertInputsChanged(response)
  assert.equal(h.modelCalls.length, 1)
})

test('profile summaries reject drafts after a user-wide purge removes the selected application scope', async t => {
  const h = await summaryFixture(t)
  await h.seed(javaScriptPreference)
  const id = await h.seed(typeScriptPreference, { claim: preference('TypeScript') }, { applicationId })
  const response = await changeDuringGeneration(h, async inputs => {
    assert.deepEqual(inputs.map(memory => memory.id), [id])
    const purged = await h.app.inject({ method: 'DELETE', url: `${h.userPath}/memories` })
    assert.equal(purged.statusCode, 204, purged.payload)
  }, applicationId)
  assertInputsChanged(response)
  assert.equal(h.modelCalls.length, 1)
})

test('profile summaries reject drafts after a correction changes a qualifier under the same memory ID', async t => {
  const h = await summaryFixture(t)
  const content = 'Prefers JavaScript for Atlas.'
  const id = await h.seed(content)
  const response = await changeDuringGeneration(h, async ([input]) => {
    assert.equal(input.claim.qualifiers.task, 'backend')
    const claim = preference('JavaScript', { project: 'Atlas', task: 'frontend' })
    const corrected = await h.app.inject({ method: 'PATCH', url: `/v1/memories/${id}`, payload: { claim, content } })
    assert.equal(corrected.statusCode, 200, corrected.payload)
    assert.equal(corrected.result.id, id)
    assert.deepEqual(corrected.result.claim, claim)
  })
  assertInputsChanged(response)
  assert.equal(h.modelCalls.length, 1)
})

test('profile summaries reject drafts when a scheduled replacement takes effect during generation', async t => {
  const h = await summaryFixture(t)
  const prior = await h.seed(javaScriptPreference)
  const switchAt = '2026-12-01T00:00:00.000Z'
  const next = await h.seed('Starting December 1, I am switching the Atlas backend from JavaScript to TypeScript.', {
    content: typeScriptPreference, claim: preference('TypeScript'), replacement: { fromValue: 'JavaScript' },
    validFrom: { kind: 'instant', value: switchAt },
  })
  const response = await changeDuringGeneration(h, inputs => {
    assert.deepEqual(inputs.map(memory => memory.id), [prior])
    h.setTime(switchAt)
  })
  assertInputsChanged(response)
  assert.equal(h.modelCalls.length, 1)

  assertSummary(await h.readSummary(), {
    asOf: switchAt, summary: [{ text: typeScriptPreference, memoryIds: [next] }], warnings: [],
  })
  assert.equal(h.modelCalls.length, 2)
})

test('profile summaries use the confirming snapshot time and warnings when the inputs match', async t => {
  const h = await summaryFixture(t)
  const expiresAt = '2026-12-01T00:00:00.000Z'
  const validUntil = { kind: 'instant', value: expiresAt }
  await h.seed(javaScriptPreference, { validUntil })
  await h.seed(typeScriptPreference, { claim: preference('TypeScript'), validUntil })
  const content = 'Prefers concise code examples.'
  const id = await h.seed(content, { claim: { relationship: 'exampleStyle', value: 'concise', qualifiers: {} } })
  const initial = await h.app.inject(`${h.userPath}/profile`)
  assert.deepEqual(initial.result.warnings, [conflictWarning])

  const response = await changeDuringGeneration(h, inputs => {
    assert.deepEqual(inputs.map(memory => memory.id), [id])
    h.setTime(expiresAt)
  })
  assertSummary(response, { asOf: expiresAt, summary: [{ text: content, memoryIds: [id] }], warnings: [] })
  assert.equal(h.modelCalls.length, 1)
})
