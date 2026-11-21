import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createStorage } from 'unstorage'
import fsDriver from 'unstorage/drivers/fs-lite'
import lockfile from 'proper-lockfile'
import { digest } from './keys.js'
import { definePlugin } from './plugins.js'

// This configuration coordinates processes that use the same local directory.
export async function openDiskStore(directory) {
  const locks = join(directory, '.claims')
  await mkdir(locks, { recursive: true })
  const storage = createStorage({ driver: fsDriver({ base: directory, atomic: true }) })
  return {
    storage,
    async withClaim({ scope, id, ids = [id] }, work) {
      const held = []
      try {
        for (const name of [...new Set(ids)].sort()) {
          const path = join(locks, digest(JSON.stringify([scope, name])))
          held.push(await lockfile.lock(path, { realpath: false,
            retries: { retries: 120, factor: 1.15, minTimeout: 25, maxTimeout: 1000 } }))
        }
        return await work()
      } finally {
        await Promise.all(held.map(release => release()))
      }
    },
    close: () => storage.dispose()
  }
}

export async function diskPlugin(directory) {
  const { storage, withClaim, close } = await openDiskStore(directory)
  return definePlugin({ name: 'disk', provides: { storage, withClaim }, close })
}
