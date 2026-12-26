import { readConfig } from './config.js'
import { selectModelProvider } from './provider.js'
import { createApp } from './server.js'
import { createStore } from './store.js'

const config = readConfig()
const { createProvider } = selectModelProvider(config.models.provider)
const provider = createProvider(config.models)
const store = createStore(config.databaseUrl)
const log = entry => process.stdout.write(`${JSON.stringify(entry)}\n`)

try {
  await store.sequelize.authenticate()
  const server = await createApp({
    store,
    provider,
    port: config.port,
    minConfidence: config.minConfidence,
    logResponseBody: config.logResponseBody,
    log,
  })
  await server.start()
  log({ event: 'listening', url: server.info.uri })

  let shutdown
  const stop = () => {
    shutdown ??= server.stop({ timeout: 5000 }).finally(() => store.close())
    shutdown.catch(() => {
      process.exitCode = 1
      log({ event: 'shutdown_failed' })
    })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
} catch (error) {
  await store.close()
  throw error
}
