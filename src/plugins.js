import { z } from 'zod'

const callable = z.custom(value => typeof value === 'function', 'Expected a function')
function client(...methods) {
  return z.custom(value => methods.every(method => typeof value?.[method] === 'function'),
    'Expected client methods ' + methods.join(', '))
}
const name = z.string().trim().min(1)
const capabilities = z.strictObject({
  storage: client('getItem', 'getKeys', 'getItems'), blobs: client('getItem', 'setItem'),
  coordinator: client('withClaim'), withClaim: callable, retrieval: client('retrieve'),
  publisher: client('read', 'list', 'publish'), createIndex: callable,
  retrievalOptions: z.record(z.string(), z.unknown()), judge: callable, rerank: callable,
  generate: callable, validate: callable, assess: callable, freshness: callable,
  identify: callable, readExcerpt: callable, countTokens: callable
}).partial()
const descriptor = z.strictObject({
  apiVersion: z.literal(1), name, provides: capabilities.optional(),
  interfaces: z.record(name, callable).optional(), close: callable.optional()
}).refine(plugin => Object.keys(plugin.provides ?? {}).length + Object.keys(plugin.interfaces ?? {}).length > 0,
  'A plugin must provide a capability or interface')

export function definePlugin(plugin) {
  return descriptor.parse({ apiVersion: 1, ...plugin })
}

// A capability has one owner per library. Direct configuration and plugin
// packages go through the same composition step, without a global registry.
export function composePlugins({ plugins, ...options }, create) {
  const installed = z.array(descriptor).parse(plugins)
  const names = new Set()
  const interfaces = new Map()
  const aliases = { coordinator: 'withClaim', freshness: 'assess' }
  const canonical = key => Object.hasOwn(aliases, key) ? aliases[key] : key
  const supplied = new Set(Object.keys(options).filter(key => options[key] !== undefined).map(canonical))
  for (const plugin of installed) {
    if (names.has(plugin.name)) throw new Error('Duplicate plugin name: ' + plugin.name)
    names.add(plugin.name)
    for (const [key, value] of Object.entries(plugin.provides ?? {})) {
      if (value === undefined) throw new Error('Undefined plugin capability: ' + key)
      if (supplied.has(canonical(key))) throw new Error('Multiple providers for ' + key)
      supplied.add(canonical(key))
      options[key] = value
    }
    for (const [name, factory] of Object.entries(plugin.interfaces ?? {})) {
      if (interfaces.has(name)) throw new Error('Multiple providers for interface ' + name)
      interfaces.set(name, factory)
    }
  }
  if (!options.storage && !options.retrieval) throw new Error('Configure storage or retrieval to create a library')
  const library = create(options)
  library.interfaces = Object.fromEntries([...interfaces].map(([name, factory]) =>
    [name, (...args) => factory(library, ...args)]))
  const resources = new AsyncDisposableStack()
  for (const plugin of installed) if (plugin.close) resources.defer(() => plugin.close())
  let closing
  library.close = () => closing ??= resources.disposeAsync()
  return library
}
