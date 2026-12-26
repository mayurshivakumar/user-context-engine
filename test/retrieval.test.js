import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { EMBEDDING_DIMENSIONS } from '../src/extraction.js'
import { createIngestion } from '../src/ingestion.js'
import { createMutations } from '../src/mutations.js'
import { createRetrieval } from '../src/retrieval.js'
import { createScratchDatabase } from '../src/scratch-database.js'
import { retrievedMemoryIds, testDatabaseUrl } from './db-fixtures.js'

const NOW = '2026-11-29T13:00:00.000Z'
const WARNING = [{ code: 'UNRESOLVED_MEMORY_CONFLICT' }]
let database

before(async () => {
  database = await createScratchDatabase(testDatabaseUrl(), 'uce_retrieval_test')
})

after(async () => database?.close())

function vector(axis = 0) {
  const embedding = Array(EMBEDDING_DIMENSIONS).fill(0)
  embedding[axis] = 1
  return embedding
}

function claim(relationship, value, qualifiers = {}) {
  return { relationship, value, qualifiers }
}

function harness({ minConfidence, embedText = () => vector(), observeRetrieval } = {}) {
  const userId = `retrieval-test-${randomUUID()}`
  const { store } = database
  const fixtures = new Map()
  let now = new Date(NOW)
  let failEmbedding = false
  const clock = () => now
  const provider = {
    async extractClaims({ messages }) {
      return {
        modelId: 'deterministic', promptVersion: 'v1', inputTokens: 0,
        candidates: [fixtures.get(messages.at(-1).content)],
      }
    },
    async embed(texts) {
      if (failEmbedding) throw new Error('Test embedding failure')
      return texts.map(embedText)
    },
  }
  const ingest = createIngestion({ store, provider, clock })
  const retrieval = createRetrieval({ store, provider, clock, minConfidence, observeRetrieval })
  const mutations = createMutations({ store, provider, clock })

  async function seed(content, {
    applicationId, owner = userId, observedAt, sourceType = 'explicit', confidence = 0.95,
    importance = 'medium', category = 'preferences', ...fields
  } = {}) {
    const excerpt = sourceType === 'confirmed' ? 'Yes.' : content
    const messages = [{ role: 'user', content: excerpt }]
    const supportingExcerpt = sourceType === 'confirmed' ? `Is this true? ${content}` : null
    if (supportingExcerpt) messages.unshift({ role: 'assistant', content: supportingExcerpt })
    fixtures.set(excerpt, {
      category, importance, sourceType, confidence, content, topic: content,
      claim: claim('standaloneFact', content),
      ...fields,
      conversation: {
        primary: { turnRef: supportingExcerpt ? 'turn_2' : 'turn_1', excerpt },
        context: supportingExcerpt ? [{ turnRef: 'turn_1', excerpt: supportingExcerpt }] : [],
      },
    })
    const result = await ingest({ userId: owner, applicationId, observedAt, messages })
    assert.equal(result.statusCode, 201)
    return result.body.memoryIds[0]
  }

  return {
    userId, seed, mutations, retrieval,
    retrieve: (query, options) => retrieval.retrieve({ userId, query, ...options }),
    setNow: value => { now = new Date(value) },
    failEmbedding: () => { failEmbedding = true },
  }
}

test('retrieves and inspects memories only from the selected user and scopes', async () => {
  const { userId, seed, retrieval, retrieve } = harness()
  const userSkill = await seed('Experienced Node.js developer', { category: 'skills', claim: claim('skillMembership', true, { skill: 'Node.js' }) })
  const appProject = await seed('Working on an AI coding assistant', { applicationId: 'ide', category: 'projects' })
  await seed('Building a financial portfolio application', { applicationId: 'portfolio', category: 'projects' })
  await seed('Another user knows Node.js', { owner: `${userId}-another`, applicationId: 'ide' })
  const query = 'Help me design a Node.js AI service'

  assert.deepEqual(retrievedMemoryIds(await retrieve(query, { applicationId: 'ide' })), [appProject])
  const combined = await retrieve(query, { applicationId: 'ide', mode: 'combined' })
  assert.deepEqual(new Set(retrievedMemoryIds(combined)), new Set([appProject, userSkill]))
  for (const mode of ['exact', 'combined']) {
    assert.deepEqual(retrievedMemoryIds(await retrieve(query, { mode })), [userSkill])
  }
  const profile = await retrieval.profile(userId, { applicationId: 'ide', requestId: 'profile-request' })
  assert.equal(profile.requestId, 'profile-request')
  assert.deepEqual(profile.memories.map(({ id }) => id), [appProject])
  assert.deepEqual((await retrieval.list(userId)).memories.map(({ id }) => id), [userSkill])
  const search = await retrieval.list(userId, { applicationId: 'ide', q: 'coding', offset: 0, limit: 1 })
  assert.deepEqual(search.memories.map(({ id }) => id), [appProject])
  assert.equal(search.total, 1)
  assert.equal(search.limit, 1)
  assert.equal(search.offset, 0)
})

for (const combined of [false, true]) {
  test(`applies all Appendix B confidence and warning cases ${combined ? 'across scopes' : 'within one scope'}`, async () => {
    const { seed, retrieve } = harness()
    const scope = { applicationId: 'ide', mode: combined ? 'combined' : 'exact' }
    const explicit = await seed('JavaScript is required for the Atlas backend', {
      applicationId: combined ? undefined : 'ide', confidence: 0.96,
      claim: claim('requiredLanguage', 'JavaScript', { project: 'Atlas', task: 'backend' }),
    })
    await seed('TypeScript may be required for the Atlas backend', {
      applicationId: 'ide', sourceType: 'inferred', confidence: 0.55,
      claim: claim('requiredLanguage', 'TypeScript', { project: 'Atlas', task: 'backend' }),
    })
    const query = 'Atlas backend migration plan'
    const compare = async (filters, ids, warnings, limit) => {
      const result = await retrieve(query, { ...scope, filters, limits: { maxMemories: limit ?? 10 } })
      assert.deepEqual(retrievedMemoryIds(result), ids)
      assert.deepEqual(result.warnings, warnings)
    }

    await compare({}, [], WARNING)
    await compare({ includeConflicts: true }, [explicit], WARNING)
    for (const includeConflicts of [false, true]) {
      await compare({ includeInferred: false, includeConflicts }, [explicit], [])
      await compare({ minConfidence: 0.98, includeConflicts }, [], [])
    }
    await compare({ minConfidence: 0.55 }, [], WARNING, 1)
    await compare({ minConfidence: 0.55, includeConflicts: true }, [explicit], WARNING, 1)

    const clean = await seed('Atlas backend migration plan', { applicationId: 'ide', category: 'projects' })
    for (const includeConflicts of [false, true]) {
      await compare({ minConfidence: 0.55, includeConflicts }, [clean], WARNING, 1)
    }
  })
}

test('uses pgvector matches and expands comparables beyond lexical and semantic seeds', async () => {
  const observations = []
  const { seed, retrieve, failEmbedding } = harness({
    embedText: text => vector(text.includes('TypeScript') ? 1 : 0),
    observeRetrieval: diagnostics => observations.push(diagnostics),
  })
  const explicit = await seed('Bundler instructions: Atlas backend requires JavaScript', {
    claim: claim('requiredLanguage', 'JavaScript', { project: 'Atlas', task: 'backend' }),
  })
  const rival = await seed('The Atlas backend requires TypeScript', {
    applicationId: 'ide', claim: claim('requiredLanguage', 'TypeScript', { project: 'Atlas', task: 'backend' }),
  })
  const options = { applicationId: 'ide', mode: 'combined' }
  const semantic = await retrieve('Module transpilation', options)
  assert.deepEqual(semantic, { context: [], warnings: WARNING })
  assert.deepEqual(new Set(observations[0].candidates.map(({ id }) => id)), new Set([explicit, rival]))
  assert.deepEqual(observations[0].conflicts, [{ leftId: explicit, rightId: rival }])
  assert.equal(observations[0].cutoff, 0.8)
  assert.deepEqual(observations[0].eligibleIds, [])

  failEmbedding()
  const fallback = await retrieve('Bundler', { ...options, filters: { includeConflicts: true }, limits: { maxMemories: 1 } })
  assert.deepEqual(fallback, {
    context: [{
      memoryId: explicit, category: 'preferences', content: 'Bundler instructions: Atlas backend requires JavaScript',
      confidence: 0.95, sourceType: 'explicit',
    }],
    warnings: [{ code: 'SEMANTIC_SEARCH_UNAVAILABLE' }, ...WARNING],
  })
  assert.deepEqual(new Set(observations[1].eligibleIds), new Set([explicit, rival]))
})

test('stronger matches do not hide a filtered result or make warnings depend on the result limit', async t => {
  const { seed, retrieve, failEmbedding } = harness({
    embedText(text) {
      if (text.includes('TypeScript')) return vector(1)
      if (text.includes('backend plan')) return vector()
      const embedding = vector()
      embedding[0] = 0.6
      embedding[1] = 0.8
      return embedding
    }
  })
  const query = 'Atlas backend plan'
  for (let index = 0; index < 51; index++) {
    await seed(`${query} item ${index}`, { category: 'projects', sourceType: 'inferred' })
  }
  const skill = await seed('Experienced with Atlas deployments', { category: 'skills' })
  const qualifiers = { project: 'Rookery', task: 'runtime' }
  const preferred = await seed('Uses JavaScript with Atlas', {
    claim: claim('requiredLanguage', 'JavaScript', qualifiers),
  })
  const rival = await seed('The runtime needs TypeScript', {
    claim: claim('requiredLanguage', 'TypeScript', qualifiers),
  })

  for (const fallback of [false, true]) {
    if (fallback) failEmbedding()
    const mode = fallback ? 'structured fallback' : 'hybrid search'
    const fallbackWarnings = fallback ? [{ code: 'SEMANTIC_SEARCH_UNAVAILABLE' }] : []
    await t.test(`${mode} returns the relevant skill after filtering`, async () => {
      const result = await retrieve(query, {
        filters: { categories: ['skills'], includeInferred: false },
        limits: { maxMemories: 1 },
      })
      assert.deepEqual(retrievedMemoryIds(result), [skill])
      assert.deepEqual(result.warnings, fallbackWarnings)
    })
    await t.test(`${mode} warns about conflicts at every result limit`, async () => {
      for (const includeConflicts of [false, true]) {
        for (const maxMemories of [0, 1, 100]) {
          const result = await retrieve(query, { filters: { includeConflicts }, limits: { maxMemories } })
          assert.deepEqual(result.warnings, [...fallbackWarnings, ...WARNING])
          assert.equal(result.context.length, Math.min(maxMemories, includeConflicts ? 54 : 52))
          if (maxMemories === 100) {
            const ids = retrievedMemoryIds(result)
            assert.equal(ids.includes(preferred), includeConflicts)
            assert.equal(ids.includes(rival), includeConflicts)
          }
        }
      }
    })
  }
})

test('applies service and request cutoffs to all source types and ranks relevance before importance', async () => {
  const { seed, retrieve } = harness({ minConfidence: 0.85 })
  const high = await seed('Atlas backend reports', { importance: 'high' })
  const medium = await seed('Atlas backend exports')
  const low = await seed('Atlas backend workers', { importance: 'low' })
  const inferred = await seed('The Atlas backend uses notebooks', { sourceType: 'inferred', confidence: 0.85 })
  const confirmed = await seed('The Atlas backend uses authorization tokens', { sourceType: 'confirmed', confidence: 0.92 })
  const below = await seed('The Atlas project has an active backend delivery goal', { sourceType: 'inferred', confidence: 0.75, importance: 'high' })

  assert.deepEqual(retrievedMemoryIds(await retrieve('Atlas backend', { limits: { maxMemories: 1 } })), [high])
  const ranked = await retrieve('Atlas backend')
  assert.deepEqual(retrievedMemoryIds(ranked), [high, medium, low, confirmed, inferred])
  assert.deepEqual(ranked.context.slice(-2), [
    {
      memoryId: confirmed, category: 'preferences', content: 'The Atlas backend uses authorization tokens',
      confidence: 0.92, sourceType: 'confirmed',
    },
    {
      memoryId: inferred, category: 'preferences', content: 'The Atlas backend uses notebooks',
      confidence: 0.85, sourceType: 'inferred',
    },
  ])
  assert.deepEqual(retrievedMemoryIds(await retrieve('Atlas backend workers', { limits: { maxMemories: 1 } })), [low])
  const broader = await retrieve('Atlas backend', { filters: { minConfidence: 0.75 } })
  assert.ok(retrievedMemoryIds(broader).includes(below))
  const withoutInferences = await retrieve('Atlas backend', { filters: { includeInferred: false, minConfidence: 0 } })
  assert.deepEqual(retrievedMemoryIds(withoutInferences), [high, medium, low, confirmed])
})

test('filters validity, lifecycle, categories and suppression before conflict evaluation', async () => {
  const { seed, retrieve, userId, retrieval, mutations, setNow } = harness()
  const local = { applicationId: 'ide' }
  const preferred = await seed('The Atlas backend prefers JavaScript', {
    ...local, claim: claim('preferredLanguage', 'JavaScript', { project: 'Atlas', task: 'backend' }),
  })
  const rival = await seed('The Atlas backend prefers TypeScript', {
    ...local, claim: claim('preferredLanguage', 'TypeScript', { project: 'Atlas', task: 'backend' }),
  })
  const global = await seed('The Atlas backend prefers Python', {
    claim: claim('preferredLanguage', 'Python', { project: 'Atlas', task: 'backend' }),
  })
  const pending = await seed('Atlas backend migration date', {
    ...local, category: 'events', validFrom: { kind: 'instant', value: '2026-11-30T00:00:00Z' },
  })
  const elapsed = await seed('Atlas backend expired work', {
    ...local, category: 'events', validFrom: { kind: 'instant', value: '2026-11-27T00:00:00Z' },
    validUntil: { kind: 'instant', value: NOW },
  })
  const archived = await seed('Atlas backend archived incident', { ...local, category: 'events' })
  const deleted = await seed('Atlas backend deleted incident', { ...local, category: 'events' })
  const low = await seed('Atlas backend uncertain project', { ...local, category: 'projects', confidence: 0.55 })
  await mutations.patch(archived, { status: 'archived' })
  await mutations.deleteMemory(deleted)

  const beforeSuppression = await retrieval.profile(userId, local)
  assert.deepEqual(beforeSuppression.memories, [])
  assert.deepEqual(beforeSuppression.warnings, WARNING)

  await mutations.suppress(rival)
  await mutations.suppress(global)
  for (const mode of ['exact', 'combined']) {
    const result = await retrieve('Atlas backend', { ...local, mode, filters: { includeConflicts: true } })
    assert.deepEqual(result, {
      context: [{
        memoryId: preferred, category: 'preferences', content: 'The Atlas backend prefers JavaScript',
        confidence: 0.95, sourceType: 'explicit',
      }],
      warnings: [],
    })
  }
  const profile = await retrieval.profile(userId, local)
  assert.deepEqual(profile.memories.map(({ id }) => id), [preferred])
  assert.deepEqual(profile.warnings, [])
  assert.deepEqual(new Set((await retrieval.list(userId, local)).memories.map(({ id }) => id)), new Set([
    preferred, rival, pending, elapsed, archived, low,
  ]))
  const exactBoundary = '2026-11-30T00:00:00Z'
  setNow(exactBoundary)
  const future = await retrieve('Atlas backend', { ...local, filters: { categories: ['events'] } })
  assert.deepEqual(retrievedMemoryIds(future), [pending])
})

test('only treats directly contradictory, equally qualified claims as conflicts', async () => {
  const { seed, retrieve } = harness()
  const project = { project: 'Atlas', component: 'backend' }
  const expected = await Promise.all([
    seed('I prefer JavaScript broadly', { claim: claim('preferredLanguage', 'JavaScript') }),
    seed('I prefer TypeScript for Atlas', { applicationId: 'ide', claim: claim('preferredLanguage', 'TypeScript', { project: 'Atlas' }) }),
    seed('I know Python', { claim: claim('skillMembership', true, { skill: 'Python' }) }),
    seed('I know TypeScript', { claim: claim('skillMembership', true, { skill: 'TypeScript' }) }),
    seed('Atlas backend uses Node.js as its runtime', { claim: claim('projectTechnology', 'Node.js', { ...project, technologyRole: 'runtime' }) }),
    seed('Atlas backend uses PostgreSQL as its database', { applicationId: 'ide', claim: claim('projectTechnology', 'PostgreSQL', { ...project, technologyRole: 'database' }) }),
  ])
  const compatible = await retrieve('Help with the Atlas backend', { applicationId: 'ide', mode: 'combined' })
  assert.deepEqual(new Set(retrievedMemoryIds(compatible)), new Set(expected))
  assert.deepEqual(compatible.warnings, [])

  await seed('I do not know TypeScript', { applicationId: 'ide', claim: { ...claim('skillMembership', true, { skill: 'TypeScript' }), negated: true } })
  const conflicting = await retrieve('Help with the Atlas backend', { applicationId: 'ide', mode: 'combined' })
  assert.deepEqual(new Set(retrievedMemoryIds(conflicting)), new Set(expected.filter((_, index) => index !== 3)))
  assert.deepEqual(conflicting.warnings, WARNING)
})
