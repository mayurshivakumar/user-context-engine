import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createApp } from '../src/server.js'
import { candidate, dbFixture, preference, retrievedMemoryIds, userTurn } from './db-fixtures.js'

const setup = dbFixture()
const instant = (date) => `${date}T00:00:00.000Z`
const dateBound = (value) => ({ kind: 'instant', value })

async function timelineFixture(t) {
  const h = setup()
  const app = await createApp({ store: h.store, provider: h.provider, clock: h.clock, port: 0 })
  await app.initialize()
  t.after(() => app.stop())

  async function submit(value, observedAt, fields = {}, key) {
    const content = `I prefer ${value} for the Atlas backend.`
    h.setCandidates(candidate(content, { claim: preference(value), ...fields }))
    const result = await app.inject({
      method: 'POST', url: '/v1/events', headers: key ? { 'Idempotency-Key': key } : {},
      payload: { ...h.payload(userTurn(content)), observedAt },
    })
    assert.equal(result.statusCode, 201, result.payload)
    return result.result.memoryIds[0]
  }

  async function get(id) {
    const response = await app.inject(`/v1/memories/${id}`)
    assert.equal(response.statusCode, 200, response.payload)
    return response.result
  }

  async function retrieve() {
    const response = await app.inject({
      method: 'POST', url: '/v1/context/retrieve',
      payload: { ...h.scope, query: 'Which language does the Atlas backend use?' },
    })
    assert.equal(response.statusCode, 200, response.payload)
    return response.result
  }

  function patch(id, payload, key) {
    return app.inject({
      method: 'PATCH', url: `/v1/memories/${id}`, payload,
      headers: key ? { 'Idempotency-Key': key } : {},
    })
  }

  return { ...h, app, submit, get, retrieve, patch }
}

test('a late report reuses its historical period when the user switches back to the same claim', async t => {
  const h = await timelineFixture(t)
  const first = await h.submit('JavaScript', instant('2026-11-01'))
  const switchAt = instant('2026-11-10')
  const middle = await h.submit('TypeScript', switchAt, { replacement: { fromValue: 'JavaScript' }, importance: 'low' })
  const resumeAt = instant('2026-11-20')
  const last = await h.submit('JavaScript', resumeAt, { replacement: { fromValue: 'TypeScript' } })
  assert.notEqual(first, last)

  const reportAt = instant('2026-11-05')
  const key = 'late-report'
  assert.equal(await h.submit('JavaScript', reportAt, {}, key), first)
  assert.equal(await h.submit('JavaScript', reportAt, {}, key), first)
  const history = await h.get(first)
  assert.equal(history.validUntil, switchAt)
  assert.equal(history.status, 'superseded')
  assert.deepEqual(history.evidence.map(({ observedAt }) => observedAt), [instant('2026-11-01'), reportAt])
  assert.deepEqual((await h.get(last)).evidence.map(({ observedAt }) => observedAt), [resumeAt])
  assert.equal((await h.get(middle)).validUntil, resumeAt)
  assert.equal((await h.get(middle)).importance, 'low')
  assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [last])
})

test('a switch back keeps its own period in every arrival order', async t => {
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
  for (const order of orders) {
    await t.test(order.join(' → '), async subtest => {
      const h = await timelineFixture(subtest)
      const firstAt = instant('2026-11-01')
      const switchAt = instant('2026-11-10')
      const returnAt = instant('2026-11-20')
      const reports = [
        ['JavaScript', firstAt, {}, 'initial'],
        ['TypeScript', switchAt, { validFrom: dateBound(switchAt), replacement: { fromValue: 'JavaScript' } }, 'switch'],
        ['JavaScript', returnAt, { validFrom: dateBound(returnAt), replacement: { fromValue: 'TypeScript' } }, 'return'],
      ]
      const ids = []
      for (const index of order) ids[index] = await h.submit(...reports[index])

      assert.equal(new Set(ids).size, 3)
      assert.deepEqual(await Promise.all(ids.map(async id => {
        const { validFrom, validUntil } = await h.get(id)
        return [validFrom, validUntil]
      })), [[firstAt, switchAt], [switchAt, returnAt], [returnAt, null]])
      assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [ids[2]])
      assert.equal(await h.submit(...reports[2]), ids[2])
      const [value, observedAt, replacement] = reports[2]
      assert.equal(await h.submit(value, observedAt, replacement), ids[2])
    })
  }
})

test('a correction can reaffirm an anchor provisionally separated from an older equivalent memory', async t => {
  const h = await timelineFixture(t)
  const first = await h.submit('JavaScript', instant('2026-11-01'))
  const returnAt = instant('2026-12-20')
  const last = await h.submit('JavaScript', returnAt, { replacement: { fromValue: 'TypeScript' } })
  assert.equal((await h.get(first)).validUntil, returnAt)

  const revised = await h.patch(last, { content: 'I reaffirm JavaScript for the Atlas backend.', claim: preference('JavaScript') })
  assert.equal(revised.statusCode, 200, revised.payload)
  assert.equal(revised.result.validFrom, returnAt)
  assert.equal((await h.get(first)).validUntil, returnAt)
})

test('overlapping equivalent evidence extends a stated end and preserves an omitted end', async t => {
  const h = await timelineFixture(t)
  const startedAt = instant('2026-11-01')
  const firstEnd = instant('2026-11-10')
  const secondEnd = instant('2026-11-20')
  const id = await h.submit('JavaScript', startedAt, { validUntil: dateBound(firstEnd) })

  assert.equal(await h.submit('JavaScript', instant('2026-11-05'), { validUntil: dateBound(secondEnd) }), id)
  assert.equal((await h.get(id)).validUntil, secondEnd)
  assert.equal(await h.submit('JavaScript', instant('2026-11-15')), id)
  assert.equal((await h.get(id)).validUntil, secondEnd)
  assert.equal(await h.submit('JavaScript', instant('2026-11-18'), { validUntil: { kind: 'open' } }), id)
  assert.equal((await h.get(id)).validUntil, null)
  assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [id])
})

test('validity extension respects another period and a scheduled handoff', async t => {
  const h = await timelineFixture(t)
  const nextAt = instant('2026-12-10')
  const switchAt = instant('2026-12-20')
  const extendedEnd = instant('2027-01-10')
  const first = await h.submit('JavaScript', instant('2026-11-01'), { validUntil: dateBound(instant('2026-11-10')) })
  const next = await h.submit('JavaScript', nextAt, { validUntil: dateBound(instant('2026-12-24')) })
  const successor = await h.submit('TypeScript', switchAt, { replacement: { fromValue: 'JavaScript' } })

  assert.equal(await h.submit('JavaScript', instant('2026-11-05'), { validUntil: dateBound(extendedEnd) }), first)
  assert.equal((await h.get(first)).validUntil, nextAt)
  assert.equal(await h.submit('JavaScript', instant('2026-12-15'), { validUntil: dateBound(extendedEnd) }), next)
  assert.equal((await h.get(next)).validUntil, switchAt)
  assert.equal((await h.patch(successor, { status: 'archived' })).statusCode, 200)
  assert.equal((await h.get(next)).validUntil, extendedEnd)
})

test('events with multiple switches reconcile by effective time regardless of candidate order', async t => {
  const h = await timelineFixture(t)
  const first = await h.submit('JavaScript', instant('2026-11-01'))
  const switchAt = instant('2026-11-10')
  const resumeAt = instant('2026-11-20')
  const switchExcerpt = 'On November 10, I switched Atlas from JavaScript to TypeScript.'
  const resumeExcerpt = 'On November 20, I switched Atlas from TypeScript back to JavaScript.'
  h.setCandidates(
    candidate(resumeExcerpt, {
      validFrom: dateBound(resumeAt), replacement: { fromValue: 'TypeScript' },
      conversation: { primary: { turnRef: 'turn_2', excerpt: resumeExcerpt }, context: [] },
    }),
    candidate(switchExcerpt, {
      claim: preference('TypeScript'), validFrom: dateBound(switchAt), replacement: { fromValue: 'JavaScript' },
    }),
  )
  const response = await h.app.inject({
    method: 'POST', url: '/v1/events', payload: h.payload(userTurn(switchExcerpt), userTurn(resumeExcerpt)),
  })
  assert.equal(response.statusCode, 201, response.payload)
  const [last, middle] = response.result.memoryIds
  assert.notEqual(last, first)
  assert.equal((await h.get(first)).validUntil, switchAt)
  assert.equal((await h.get(middle)).validUntil, resumeAt)
  assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [last])
})

test('a clear earlier switch into a known future period moves both sides of the boundary', async t => {
  const h = await timelineFixture(t)
  const first = await h.submit('JavaScript', instant('2026-11-01'))
  const future = await h.submit('TypeScript', instant('2026-12-10'))
  const switchAt = instant('2026-12-01')
  assert.equal(await h.submit('TypeScript', switchAt, { replacement: { fromValue: 'JavaScript' } }), future)
  assert.equal((await h.get(first)).validUntil, switchAt)
  assert.equal((await h.get(future)).validFrom, switchAt)
  h.setTime('2026-11-30T23:59:59.999Z')
  assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [first])
  h.setTime(switchAt)
  assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [future])
  assert.equal((await h.get(first)).status, 'superseded')
})

test('an ordinary equivalent assertion can extend a future period without moving its switch', async t => {
  const h = await timelineFixture(t)
  const first = await h.submit('JavaScript', instant('2026-11-01'))
  const switchAt = instant('2026-12-10')
  const future = await h.submit('TypeScript', switchAt, { replacement: { fromValue: 'JavaScript' } })
  const reportAt = instant('2026-12-01')
  assert.equal(await h.submit('TypeScript', reportAt), future)
  assert.equal((await h.get(future)).validFrom, reportAt)
  assert.equal((await h.get(first)).validUntil, switchAt)

  const beforeSwitch = await h.patch(future, { validUntil: instant('2026-12-05') })
  assert.equal(beforeSwitch.statusCode, 200, beforeSwitch.payload)
  assert.equal((await h.get(first)).validUntil, null)
  h.setTime(switchAt)
  assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [first])
})

test('an intervening switch closes only the widened part of a later anchored period', async t => {
  const reportAt = instant('2026-12-05')
  const middleAt = instant('2026-12-10')
  const finalAt = instant('2026-12-20')
  for (const removeBeforeSwitch of [false, true]) {
    await t.test(removeBeforeSwitch ? 'cancel the pending cutoff' : 'preserve the completed cutoff', async subtest => {
      const h = await timelineFixture(subtest)
      await h.submit('JavaScript', instant('2026-11-01'))
      const final = await h.submit('TypeScript', finalAt, { replacement: { fromValue: 'JavaScript' } })
      assert.equal(await h.submit('TypeScript', reportAt), final)
      const middle = await h.submit('JavaScript', middleAt, { replacement: { fromValue: 'TypeScript' } })
      assert.equal((await h.get(final)).validFrom, reportAt)
      assert.equal((await h.get(final)).validUntil, middleAt)

      if (!removeBeforeSwitch) {
        h.setTime(middleAt)
        assert.equal((await h.get(final)).validFrom, finalAt)
        assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [middle])
      }
      assert.equal((await h.app.inject({ method: 'DELETE', url: `/v1/memories/${middle}` })).statusCode, 204)
      assert.equal((await h.get(final)).validFrom, removeBeforeSwitch ? reportAt : finalAt)
      assert.equal((await h.get(final)).validUntil, null)
      h.setTime(finalAt)
      assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [final])
    })
  }
})

test('canceling a scheduled middle switch honors later predecessor conditions in either ingestion order', async t => {
  for (const middleFirst of [true, false]) {
    for (const operation of ['archive', 'delete']) {
      for (const fromValue of [null, 'TypeScript']) {
        await t.test(`${middleFirst ? 'chronological' : 'reverse'} order, ${operation}, ${fromValue ?? 'unnamed'} predecessor`, async subtest => {
          const h = await timelineFixture(subtest)
          const first = await h.submit('JavaScript', instant('2026-11-01'))
          const middleAt = instant('2026-12-10')
          const finalAt = instant('2026-12-20')
          const addMiddle = () => h.submit('TypeScript', middleAt, { replacement: { fromValue: null } })
          const addFinal = () => h.submit('Python', finalAt, { replacement: { fromValue } })
          const initial = middleFirst ? await addMiddle() : await addFinal()
          const subsequent = middleFirst ? await addFinal() : await addMiddle()
          const [middle, final] = middleFirst ? [initial, subsequent] : [subsequent, initial]

          const canceled = operation === 'archive'
            ? await h.patch(middle, { status: 'archived' })
            : await h.app.inject({ method: 'DELETE', url: `/v1/memories/${middle}` })
          assert.equal(canceled.statusCode, operation === 'archive' ? 200 : 204)
          assert.equal((await h.get(first)).validUntil, fromValue === null ? finalAt : null)
          h.setTime(middleAt)
          assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [first])
          h.setTime(finalAt)
          const result = await h.retrieve()
          assert.deepEqual(retrievedMemoryIds(result), fromValue === null ? [final] : [])
          assert.deepEqual(result.warnings, fromValue === null ? [] : [{ code: 'UNRESOLVED_MEMORY_CONFLICT' }])
        })
      }
    }
  }
})

test('contradictory replacements starting at the same instant remain unresolved', async t => {
  const h = await timelineFixture(t)
  const first = await h.submit('JavaScript', instant('2026-11-01'))
  const switchAt = instant('2026-12-10')
  const ts = await h.submit('TypeScript', switchAt, { replacement: { fromValue: null } })
  const python = await h.submit('Python', switchAt, { replacement: { fromValue: null } })
  assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [first])
  const reportAt = instant('2026-12-01')
  assert.equal(await h.submit('TypeScript', reportAt), ts)
  assert.equal(await h.submit('Python', reportAt), python)
  h.setTime(switchAt)
  assert.equal((await h.get(ts)).status, 'active')
  assert.equal((await h.get(python)).status, 'active')
  assert.deepEqual(await h.retrieve(), { context: [], warnings: [{ code: 'UNRESOLVED_MEMORY_CONFLICT' }] })
})

test('removing a replacement at its effective boundary preserves its predecessor as history', async t => {
  for (const operation of ['archive', 'delete']) {
    await t.test(operation, async subtest => {
      const h = await timelineFixture(subtest)
      const first = await h.submit('JavaScript', instant('2026-11-01'))
      const switchAt = instant('2026-12-10')
      const replacement = await h.submit('TypeScript', switchAt, { replacement: { fromValue: 'JavaScript' } })
      h.setTime(switchAt)
      assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [replacement])
      const removed = operation === 'archive'
        ? await h.patch(replacement, { status: 'archived' })
        : await h.app.inject({ method: 'DELETE', url: `/v1/memories/${replacement}` })
      assert.equal(removed.statusCode, operation === 'archive' ? 200 : 204)
      const history = await h.get(first)
      assert.equal(history.status, 'superseded')
      assert.equal(history.validUntil, switchAt)
      assert.deepEqual((await h.retrieve()).context, [])
    })
  }
})

test('a correction rejects an overlapping equivalent period without persisting a version or replay', async t => {
  const h = await timelineFixture(t)
  const oldEnd = instant('2026-11-10')
  const newerStart = instant('2026-11-20')
  const first = await h.submit('TypeScript', instant('2026-11-01'), { validUntil: dateBound(oldEnd) })
  const newer = await h.submit('TypeScript', newerStart)
  const before = await h.get(first)
  const records = await h.durableRecords()
  const key = 'correct-old-period'
  const rejected = await h.patch(first, { validUntil: null }, key)
  assert.equal(rejected.statusCode, 409)
  assert.equal(rejected.result.error.code, 'MEMORY_ALREADY_EXISTS')
  assert.deepEqual(rejected.result.error.details, { existingMemoryId: newer })
  assert.deepEqual(await h.durableRecords(), records)
  assert.deepEqual(await h.get(first), before)

  const touching = await h.patch(first, { validUntil: newerStart }, key)
  assert.equal(touching.statusCode, 200)
  assert.equal(touching.result.validUntil, newerStart)
  assert.equal(touching.result.version, before.version + 1)
  assert.deepEqual(await h.get(first), touching.result)

  const disjoint = await h.patch(first, {
    content: 'Uses TypeScript for the Atlas backend.', claim: preference('TypeScript'), validUntil: oldEnd,
  })
  assert.equal(disjoint.statusCode, 200)
  assert.equal(disjoint.result.validUntil, oldEnd)
  const overlapping = await h.patch(first, {
    content: 'Uses TypeScript for Atlas.', claim: preference('TypeScript'), validUntil: null,
  })
  assert.equal(overlapping.statusCode, 409)
  assert.deepEqual(overlapping.result.error.details, { existingMemoryId: newer })
  assert.deepEqual(retrievedMemoryIds(await h.retrieve()), [newer])
})

test('moving a switch cannot create overlapping periods for two other memories', async t => {
  const h = await timelineFixture(t)
  const first = await h.submit('JavaScript', instant('2026-11-01'))
  const switchAt = instant('2026-12-10')
  const next = await h.submit('TypeScript', switchAt, { replacement: { fromValue: 'JavaScript' } })
  const later = await h.submit('JavaScript', instant('2026-12-15'))
  assert.notEqual(first, later)

  const ids = [first, next, later]
  const before = await Promise.all(ids.map(h.get))
  const records = await h.durableRecords()
  const conflicts = await h.store.listConflicts(h.scope)
  const key = 'move-switch'
  const rejected = await h.patch(next, { validFrom: instant('2026-12-20') }, key)
  assert.equal(rejected.statusCode, 409, rejected.payload)
  assert.equal(rejected.result.error.code, 'MEMORY_ALREADY_EXISTS')
  assert.deepEqual(rejected.result.error.details, { existingMemoryId: later })
  assert.deepEqual(await Promise.all(ids.map(h.get)), before)
  assert.deepEqual(await h.durableRecords(), records)
  assert.deepEqual(await h.store.listConflicts(h.scope), conflicts)

  const accepted = await h.patch(next, { validFrom: instant('2026-12-14') }, key)
  assert.equal(accepted.statusCode, 200, accepted.payload)
  assert.equal((await h.get(first)).validUntil, instant('2026-12-14'))
})
