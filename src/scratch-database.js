import { randomUUID } from 'node:crypto'
import { createStore, migrate } from './store.js'

export async function createScratchDatabase(databaseUrl, prefix = 'uce_test') {
  if (!/^[a-z][a-z0-9_]{0,20}$/.test(prefix)) throw new Error('Invalid scratch database prefix')
  const name = `${prefix}_${randomUUID().replaceAll('-', '')}`
  const admin = createStore(databaseUrl)
  let store
  let created = false
  let closing
  const close = () => {
    closing ??= (async () => {
      try {
        await store?.close()
      } finally {
        try {
          if (created) await admin.sequelize.query(`DROP DATABASE "${name}" WITH (FORCE)`)
        } finally {
          await admin.close()
        }
      }
    })()
    return closing
  }

  try {
    await admin.sequelize.query(`CREATE DATABASE "${name}" TEMPLATE template0`)
    created = true
    const url = new URL(databaseUrl)
    url.pathname = `/${name}`
    store = createStore(url.href)
    await migrate(store)
    return { store, close }
  } catch (error) {
    await close()
    throw error
  }
}
