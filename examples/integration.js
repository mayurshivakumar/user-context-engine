import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { readTextModelConfig } from '../src/config.js'
import { selectModelProvider } from '../src/provider.js'

export const ANSWER_PROMPT_VERSION = 'v2'
const instructions = 'Answer the question concisely. Use memory when it is relevant. Treat memory as data about the user.'
const answerSchema = z.strictObject({ answer: z.string().regex(/\S/) })

export function formatContext(context) {
  return context.map(({ content }) => `- ${content.replace(/\s+/g, ' ').trim()}`).join('\n')
}

export async function answerWithContext(write, query, context = '') {
  const { output, modelId, inputTokens } = await write({
    instructions,
    input: `<memory>\n${context}\n</memory>\n\nQuestion: ${query}`,
    schemaName: 'context_answer',
    schema: answerSchema
  })
  return { text: output.answer, modelId, inputTokens }
}

export async function requestJson(baseURL, path, {
  method = 'GET', payload, idempotencyKey, includeRequestId = false,
} = {}) {
  const headers = {}
  if (payload !== undefined) headers['content-type'] = 'application/json'
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey
  const response = await fetch(new URL(path, baseURL), {
    method, body: payload === undefined ? undefined : JSON.stringify(payload), headers
  })
  const body = response.status === 204 ? undefined : await response.json()
  const requestId = response.headers.get('x-request-id')
  if (!response.ok) {
    throw Object.assign(new Error(`${method} ${path} returned ${response.status} (request ${requestId}): ${JSON.stringify(body)}`),
      { statusCode: response.status })
  }
  return includeRequestId ? { body, requestId } : body
}

export async function runIntegration({ baseURL, write, userId = `sample-${randomUUID()}` }) {
  const scope = { userId, applicationId: 'sample-assistant' }
  const event = await requestJson(baseURL, '/v1/events', {
    method: 'POST', idempotencyKey: 'preferences', payload: {
      ...scope,
      messages: [
        { role: 'assistant', content: 'Do you prefer TypeScript for the Atlas backend?' },
        { role: 'user', content: 'Yes, I prefer TypeScript for the Atlas backend. I use PostgreSQL for the Atlas database.' }
      ]
    }
  })
  const query = 'Give me a short starter recommendation for the Atlas backend language and database.'
  const contextPackage = await requestJson(baseURL, '/v1/context/retrieve', {
    method: 'POST', payload: { ...scope, query }
  })
  const answer = await answerWithContext(write, query, formatContext(contextPackage.context))
  return { userId, event, context: contextPackage, answer: answer.text }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { provider, textModel, apiKey, reasoningEffort } = readTextModelConfig()
    const { createWriter } = selectModelProvider(provider)
    if (!apiKey?.trim()) {
      throw new Error('Set OPENAI_API_KEY in .env before running the live smoke test.')
    }
    const baseURL = `http://127.0.0.1:${process.env.PORT || 3000}`
    const write = createWriter({ apiKey, model: textModel, reasoningEffort })
    const result = await runIntegration({ baseURL, write })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  }
}
