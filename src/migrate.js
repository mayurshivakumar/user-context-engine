import { databaseUrlFromEnvironment } from './config.js'
import { createStore, migrate } from './store.js'

const store = createStore(databaseUrlFromEnvironment())
try {
  await migrate(store)
  process.stdout.write('Database migrations are current.\n')
} finally {
  await store.close()
}
