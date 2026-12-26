import assert from 'node:assert/strict'
import { test } from 'node:test'
import { measureExtraction, measureRetrieval, summarizeExtraction, summarizeRetrieval } from '../benchmark/metrics.js'
import { createIngestionObserver, runEvent, runScenario } from '../benchmark/run.js'
import { runIntegration } from '../examples/integration.js'
import { EngineError, unusableOutput } from '../src/errors.js'
import { createScratchDatabase } from '../src/scratch-database.js'
import { createApp } from '../src/server.js'
import { candidate, testDatabaseUrl, userTurn, vector } from './db-fixtures.js'

const preference = value => ({ relationship: 'preferredLanguage', qualifiers: { project: 'Atlas' }, value })

test('confirmed recall matches qualified claims independently of source type', () => {
  const expected = [{ claim: preference('TypeScript'), sourceType: 'confirmed', userOnlySourceType: null }]
  const output = [{ claim: preference('typescript'), sourceType: 'explicit' }]
  const full = summarizeExtraction([measureExtraction(expected, output, 37)])
  const userOnly = summarizeExtraction([measureExtraction(expected, output, 20, true)])
  assert.equal(full.confirmedRecall, 1)
  assert.equal(full.sourceTypeAccuracy, 0)
  assert.equal(full.unsupported, 0)
  assert.equal(userOnly.confirmedRecall, 1)
  assert.equal(userOnly.unsupported, 1)
  assert.equal(userOnly.inputTokens, 20)
})

test('extraction scoring counts repeated claims separately from unsupported claims', () => {
  const expected = [{ claim: preference('TypeScript'), sourceType: 'confirmed' }]
  const output = [
    { claim: preference('TypeScript'), sourceType: 'explicit' },
    { claim: preference('typescript'), sourceType: 'confirmed' },
    { claim: preference('Python'), sourceType: 'explicit' },
    { claim: { ...preference('TypeScript'), qualifiers: { project: 'Hermes' } }, sourceType: 'explicit' },
    { claim: {} },
  ]
  const result = summarizeExtraction([measureExtraction(expected, output)])
  assert.equal(result.candidates, 5)
  assert.equal(result.duplicates, 1)
  assert.equal(result.unsupported, 3)
  assert.equal(result.precision, 0.25)
  assert.equal(result.confirmedRecall, 1)
  assert.equal(result.sourceTypeAccuracy, 0)
})

test('evaluation reports pre-ranking conflict loss and paired personalization baselines', () => {
  const explicit = { id: 'explicit', claim: preference('JavaScript'), sourceType: 'explicit', confidence: 0.96 }
  const inferred = { id: 'inferred', claim: preference('TypeScript'), sourceType: 'inferred', confidence: 0.55 }
  const diagnostics = { candidates: [explicit, inferred], conflicts: [{ leftId: 'explicit', rightId: 'inferred' }],
    cutoff: 0.8, eligibleIds: [] }
  const expected = { relevant: [], expectedWarning: true, expectedWithoutLowInferredConflicts: ['explicit'] }
  const body = { context: [], warnings: [{ code: 'UNRESOLVED_MEMORY_CONFLICT' }] }
  const result = measureRetrieval(expected, body, diagnostics, id => id, 8)
  const scores = [{ withMemory: { scores: { correctness: 5, relevance: 4, continuity: 3 }, inputTokens: 24 },
    withoutMemory: { scores: { correctness: 3, relevance: 2, continuity: 1 }, inputTokens: 20 } }]
  const summary = summarizeRetrieval([result], [result], scores)
  assert.deepEqual(summary.preRankingConflictLoss, { excluded: 1, eligible: 1, share: 1 })
  assert.equal(summary.conflictResolutionAccuracy, 1)
  assert.equal(summary.personalizationImprovement, 2)
  assert.equal(summary.contextTokenOverhead, 4)
  assert.deepEqual(summary.retrievalLatencyMs, { p50: 8, p95: 8 })

  const stillEligible = { ...diagnostics, eligibleIds: ['explicit'] }
  for (const context of [[], [{ memoryId: 'explicit' }]]) {
    const kept = measureRetrieval(expected, { ...body, context }, stillEligible, id => id, 8)
    assert.equal(kept.conflictLossEligible, 1)
    assert.equal(kept.conflictLoss, 0)
  }
})

test('conflict accuracy fails when an expected relevant memory was never extracted', () => {
  const expected = { relevant: ['expected'], filters: { includeInferred: false } }
  const body = { context: [], warnings: [] }
  const diagnostics = { candidates: [], conflicts: [], cutoff: 0.8, eligibleIds: [] }
  const result = measureRetrieval(expected, body, diagnostics, () => undefined, 8)
  assert.equal(result.checkConflict, true)
  assert.equal(result.conflictCorrect, 0)
  assert.equal(summarizeRetrieval([result], [result], []).conflictResolutionAccuracy, 0)
})

async function startEvaluationApp(t, provider, { clock, observeRetrieval } = {}) {
  const database = await createScratchDatabase(testDatabaseUrl())
  let server
  t.after(async () => {
    try {
      await server?.stop()
    } finally {
      await database.close()
    }
  })
  server = await createApp({ store: database.store, provider, port: 0, clock, observeRetrieval })
  await server.start()
  return { server, store: database.store }
}

test('benchmark runner scores decoded claims when validation or embedding fails', async t => {
  const scenario = { id: 'evaluation-failure' }
  const event = {
    messages: [
      { role: 'assistant', content: 'Do you prefer TypeScript?' },
      { role: 'user', content: 'Yes.' },
    ],
    expectedClaims: [{ claim: preference('TypeScript'), sourceType: 'confirmed', userOnlySourceType: null }],
  }
  const valid = {
    category: 'preferences', topic: 'Atlas', content: 'Prefers TypeScript for Atlas', claim: preference('TypeScript'),
    importance: 'high', confidence: 0.98, sourceType: 'confirmed', conversation: {
      primary: { turnRef: 'turn_2', excerpt: 'Yes.' },
      context: [{ turnRef: 'turn_1', excerpt: 'Do you prefer TypeScript?' }],
    },
  }
  const unsupported = { ...valid, claim: preference('Python'), conversation: {
    ...valid.conversation, primary: { turnRef: 'turn_2', excerpt: 'No.' },
  } }
  const result = (candidates, inputTokens) => ({ modelId: 'fixture', promptVersion: 'v1', candidates, inputTokens })
  let fullCalls = 0
  let embeddingCalls = 0
  const provider = {
    async extractClaims({ messages }) {
      if (messages.length === 1) return result([valid], 7)
      fullCalls += 1
      if (fullCalls === 1) return result([valid, unsupported], 12)
      if (fullCalls === 2) return result([valid], 11)
      throw unusableOutput('The benchmark provider submitted unusable extraction output')
    },
    async embed() {
      embeddingCalls += 1
      throw new EngineError(503, 'OPENAI_CONNECTION_FAILED', 'The benchmark provider did not connect for embeddings')
    },
  }
  const ingestion = createIngestionObserver(provider)
  const { server, store } = await startEvaluationApp(t, ingestion.provider)
  const services = { baseURL: server.info.uri, provider, ingestion }
  const report = { overallExtraction: [], fullTranscripts: [], userOnly: [], failures: [], extractionModels: new Set() }
  for (const index of [0, 1, 2]) {
    assert.deepEqual(await runEvent(services, scenario, event, index, report), [undefined])
  }
  assert.equal(embeddingCalls, 1)
  assert.deepEqual(await store.listScope({ userId: 'evaluation-failure-subject' }), [])
  assert.deepEqual(report.failures.map(failure => failure.step), [
    'full-validation', 'user-only-validation', 'full-embedding', 'user-only-validation',
    'full-extraction', 'user-only-validation',
  ])
  assert.deepEqual(report.fullTranscripts.map(row => [row.confirmedMatched, row.unsupported, row.inputTokens]), [
    [1, 1, 12], [1, 0, 11], [0, 0, 0],
  ])
  assert.deepEqual(report.userOnly.map(row => [row.confirmedMatched, row.unsupported, row.inputTokens]), [
    [1, 1, 7], [1, 1, 7], [1, 1, 7],
  ])
})

test('benchmark runner correlates HTTP retrieval diagnostics and renders the answer pair', async t => {
  const statement = 'I prefer JavaScript for the Atlas backend.'
  const query = 'Which language should I use for the Atlas backend?'
  const claim = preference('JavaScript')
  const provider = {
    extractClaims: async () => ({ modelId: 'fixture', promptVersion: 'v1', candidates: [candidate(statement, { claim })] }),
    embed: async texts => texts.map(vector),
  }
  const ingestion = createIngestionObserver(provider)
  const observations = new Map()
  const { server } = await startEvaluationApp(t, ingestion.provider, {
    clock: () => new Date('2026-11-29T16:00:00Z'),
    observeRetrieval: observation => observations.set(observation.requestId, observation),
  })
  const scenario = {
    id: 'evaluation-retrieval',
    events: [{ messages: [userTurn(statement)], expectedClaims: [{ claim, sourceType: 'explicit' }] }],
    retrievals: [{ query, relevant: [{ event: 0, claim: 0 }] }],
    rubric: { correctness: 'Use JavaScript.', relevance: 'Answer for Atlas.', continuity: 'Use the stated preference.' },
  }
  const prompts = []
  const scores = { correctness: 5, relevance: 5, continuity: 5 }
  const report = await runScenario({
    baseURL: server.info.uri, provider, ingestion,
    takeDiagnostics(requestId) {
      assert.match(requestId, /^req_/)
      const observation = observations.get(requestId)
      assert.ok(observation)
      observations.delete(requestId)
      return observation
    },
    async write({ input }) {
      prompts.push(input)
      return { output: { answer: 'Use JavaScript.' }, modelId: 'fixture', inputTokens: 14 }
    },
    grade: async () => ({ output: { a: scores, b: scores }, modelId: 'fixture' }),
  }, scenario, 0)

  assert.equal(observations.size, 0)
  assert.deepEqual(report.failures, [])
  assert.equal(report.retrievals[0].relevantAt5, 1)
  assert.deepEqual(prompts, [
    `<memory>\n- ${statement}\n</memory>\n\nQuestion: ${query}`,
    `<memory>\n\n</memory>\n\nQuestion: ${query}`,
  ])
})

test('sample integration submits turns and hands retrieved context to its separate model', async t => {
  const preferenceExcerpt = 'I prefer TypeScript for the Atlas backend.'
  const content = 'Use TypeScript for the Atlas\n  backend'
  const model = {
    async extractClaims(input) {
      assert.deepEqual(input.messages.map(message => message.role), ['assistant', 'user'])
      return { modelId: 'fixture', promptVersion: 'v1', candidates: [{
        category: 'preferences', topic: 'Atlas backend', content,
        claim: { ...preference('TypeScript'), qualifiers: { project: 'Atlas', task: 'backend' } },
        sourceType: 'explicit', confidence: 0.99, importance: 'high',
        conversation: { primary: { turnRef: 'turn_2', excerpt: preferenceExcerpt }, context: [] }
      }] }
    },
    embed: async texts => texts.map(() => [1, ...Array(1535).fill(0)])
  }
  const { server } = await startEvaluationApp(t, model)
  let finalRequest
  const sample = await runIntegration({ baseURL: server.info.uri, write: async request => {
    finalRequest = request
    return { output: { answer: 'Use TypeScript.' }, modelId: 'fixture', inputTokens: 14 }
  } })
  assert.equal(sample.answer, 'Use TypeScript.')
  assert.deepEqual(sample.context, {
    context: [{ memoryId: sample.event.memoryIds[0], category: 'preferences', content, confidence: 0.99, sourceType: 'explicit' }],
    warnings: [],
  })
  assert.equal(finalRequest.schemaName, 'context_answer')
  assert.equal(finalRequest.schema.safeParse({ answer: ' ' }).success, false)
  assert.match(finalRequest.input, /<memory>\n- Use TypeScript for the Atlas backend\n<\/memory>/)
})
