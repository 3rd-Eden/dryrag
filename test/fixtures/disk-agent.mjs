import { createDryrag } from 'dryrag'
import { openDiskStore } from 'dryrag/disk'

const [dir, role] = process.argv.slice(2)
const store = await openDiskStore(dir)
const release = Promise.withResolvers()
process.once('message', () => release.resolve())
const storage = Object.create(store.storage)
storage.setItem = async (key, value) => {
  if (role === 'owner' && key.startsWith('dryrag:heads:') && value?.state === 'published') await release.promise
  return store.storage.setItem(key, value)
}
try {
  const rag = createDryrag({ ...store, storage, assess: () => ({ state: 'fresh' }), validate: () => {},
    generate: () => {
      process.send({ event: 'generate' })
      return { description: 'Show flight details', files: { view: '{}' } }
    } })
  const query = { scope: 'travel', kind: 'view', key: 'departures' }
  if (role === 'follower') process.send({ event: 'search', action: (await rag.search(query)).action })
  const result = await rag.resolve({ ...query, persist: role === 'owner' ? 'background' : 'await' })
  process.send({ event: 'delivery', state: result.status, revision: result.artifact.revision })
  if (result.persistence) process.send({ event: 'saved', result: await result.persistence })
} finally {
  await store.close()
  process.disconnect()
}
