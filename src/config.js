function numberFromEnvironment(environment, name, fallback, isValid) {
  const raw = environment[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!raw.trim() || !Number.isFinite(value) || !isValid(value)) {
    throw new Error(`Invalid ${name}`)
  }
  return value
}

function requiredFromEnvironment(environment, name) {
  const value = environment[name]?.trim()
  if (!value) throw new Error(`Set ${name} to a non-empty value`)
  return value
}

export function databaseUrlFromEnvironment(environment = process.env) {
  const value = environment.DATABASE_URL
  if (!value || !['postgres:', 'postgresql:'].includes(URL.parse(value)?.protocol)) {
    throw new Error('Set DATABASE_URL to a PostgreSQL connection string')
  }
  return value
}

export function readTextModelConfig(environment = process.env) {
  return {
    provider: requiredFromEnvironment(environment, 'MODEL_PROVIDER'),
    textModel: requiredFromEnvironment(environment, 'OPENAI_TEXT_MODEL'),
    apiKey: environment.OPENAI_API_KEY,
    reasoningEffort: environment.OPENAI_REASONING_EFFORT?.trim() || undefined,
  }
}

export function readConfig(environment = process.env) {
  return {
    databaseUrl: databaseUrlFromEnvironment(environment),
    port: numberFromEnvironment(environment, 'PORT', 3000,
      value => Number.isInteger(value) && value > 0 && value <= 65535),
    minConfidence: numberFromEnvironment(environment, 'MIN_CONFIDENCE', 0.8,
      value => value >= 0 && value <= 1),
    logResponseBody: environment.LOG_RESPONSE_BODY === 'true',
    models: {
      ...readTextModelConfig(environment),
      embeddingModel: requiredFromEnvironment(environment, 'OPENAI_EMBEDDING_MODEL'),
      timeoutMs: numberFromEnvironment(environment, 'OPENAI_TIMEOUT_MS', 30000,
        value => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647),
    },
  }
}
