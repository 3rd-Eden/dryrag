import avvio from 'avvio'
import { createDryrag } from './dryrag.js'

export { avvio }

// A claim commits heads to one authority. Changing either provider during
// startup can make a successful write invisible to the library's next read.
export function artifactOptions(initial = {}) {
  const options = new Proxy({}, {
    set(target, key, value) {
      if (['storage', 'coordinator', 'withClaim'].includes(key) && target[key] !== undefined && target[key] !== value) {
        throw new Error('Conflicting artifact authority option: ' + key)
      }
      return Reflect.set(target, key, value)
    }
  })
  return Object.assign(options, initial)
}

// Bind the artifact library after its storage, claim and retrieval providers load.
export async function dryragPlugin(host, options) {
  if (host.library) throw new Error('The artifact library is already bound to this host')
  const configured = Object.assign(host.dryragOptions ??= artifactOptions(), options)
  if (configured.coordinator && configured.withClaim) throw new Error('Configure one artifact claim provider')
  if (!configured.storage && !configured.retrieval) throw new Error('Configure artifact storage or retrieval before loading the library')
  host.dryragOptions = Object.freeze(configured)
  host.library = createDryrag(configured)
}

// Publish the library to the caller only after Avvio has loaded its providers.
export async function openPluginLibrary({ plugins, ...options }) {
  const host = { dryragOptions: artifactOptions(options) }
  avvio(host, { autostart: false })
  try {
    for (const plugin of Array.isArray(plugins) ? plugins : [plugins]) host.use(plugin)
    host.use(async () => {
      if (!host.library) await dryragPlugin(host)
    })
    await host.ready()
    return Object.assign(host, host.library)
  } catch (error) {
    try { await host.close() } catch (closeError) {
      throw new AggregateError([error, closeError], 'Artifact plugin startup and cleanup failed', { cause: error })
    }
    throw error
  }
}
