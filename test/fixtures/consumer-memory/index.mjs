import { definePlugin } from 'dryrag'
import { createStorage } from 'unstorage'
import memory from 'unstorage/drivers/memory'

export function memoryStoragePlugin() {
  const storage = createStorage({ driver: memory() })
  return definePlugin({ name: 'consumer-memory', provides: { storage }, close: () => storage.dispose() })
}
