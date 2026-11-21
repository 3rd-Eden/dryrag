# Use DRYRAG plugins

A plugin supplies a capability such as storage, a search index, or a judge. An application imports its plugins as ESM modules and passes the configured instances to `createDryrag`. The same protocol works for a module in your application, an npm package, and the bundled integrations.

## Start with local storage

Use Node.js 26. Install `dryrag` and the peers for its disk plugin, `unstorage` and `proper-lockfile`. This example stores a skill, then finds it by its stable key. Running it again opens the same published record.

```js
import { createDryrag } from 'dryrag'
import { diskPlugin } from 'dryrag/disk'

const library = createDryrag({
  plugins: [await diskPlugin('./artifacts')],
  validate({ artifact }) {
    if (!artifact.files['SKILL.md']?.trim()) throw new Error('The skill needs instructions')
  }
})

try {
  const ref = { scope: 'travel', id: 'check-in' }
  await library.cas({
    ...ref, expected: null,
    artifact: {
      kind: 'skill', description: 'Issue a boarding pass.',
      files: { 'SKILL.md': 'Confirm the passenger and issue the boarding pass.' }
    }
  })
  const found = await library.search({ scope: ref.scope, key: ref.id })
  console.log((await library.read(found.match)).files['SKILL.md'])
} finally {
  await library.close()
}
```

## Publish your own storage plugin

Export a function from your package's ESM entry point. Declare `dryrag` as a peer dependency so the application selects the version. This plugin accepts an existing Unstorage instance. The same code works with a configured document database driver that satisfies the storage contract below.

```js
// index.mjs in your storage plugin package
import { definePlugin } from 'dryrag'

export function companyStorage(storage) {
  return definePlugin({ name: 'company-storage', provides: { storage } })
}
```

A host can use the plugin for reads on its own. To write, supply the application's existing exclusive claim as another capability. For example, the following host uses an in-memory Unstorage instance and Node's lock manager. All writers in this example share one process and one lock for the store, including operations that change two records.

```js
import { locks } from 'node:worker_threads'
import { createStorage } from 'unstorage'
import { createDryrag, definePlugin } from 'dryrag'
import { companyStorage } from 'your-storage-package'

const storage = createStorage()
const claims = definePlugin({
  name: 'process-claims',
  provides: {
    withClaim(_identity, work) {
      return locks.request('company-artifacts', () => work())
    }
  }
})
const library = createDryrag({ plugins: [companyStorage(storage), claims] })
try {
  console.log(await library.search({ scope: 'travel', key: 'check-in' }))
} finally {
  await library.close()
  await storage.dispose()
}
```

For independent processes that share a directory, use the disk plugin. For independent machines, supply a shared authority that covers every writer and the head records they update. One deployment can keep claims and heads in etcd and supply a separate `blobs` plugin for large immutable revisions. The application's existing storage driver can implement that plugin with `provides: { blobs: storage }`.

## Version 1 contract

`definePlugin({ name, provides, interfaces, close })` produces a descriptor with `apiVersion: 1`. You can also export a plain descriptor with that version. Supply a unique name and the capabilities or interface factories your plugin implements. Await any asynchronous factory before passing the descriptor to `createDryrag`.

- **Composition.** Supply plugins in `plugins: [...]`. You can still supply options directly, for example a generator and validator. A duplicate plugin name, capability, or interface name fails at setup. Each capability has one owner, including capabilities passed directly to the constructor.
- **Interfaces.** An interface factory receives the composed library. For example, `mcpPlugin({ scope: 'travel', instructions: 'Search before generating.' })` exposes an MCP server through `library.interfaces.mcp()`. The host chooses the SDK transport and closes each server it creates.
- **Lifecycle.** A plugin can supply `close()` to release resources it created. Finish active calls and await outstanding background persistence before calling `await library.close()`. DRYRAG invokes plugin cleanup once in reverse registration order. The host owns clients it supplies to a plugin unless it explicitly transfers that responsibility.

### Storage and claims

| Capability | Contract |
| --- | --- |
| `storage.getItem(key)` | Return the stored JSON value or `null` for an absent key. Propagate service failures. |
| `storage.getKeys(prefix)` | Return all keys under the supplied prefix. Discovery uses these keys to determine which records exist in a scope. |
| `storage.getItems(keys)` | Return rows of `{ key, value }` for the requested keys. Values use the same representation as `getItem`. Handle an empty batch. |
| `storage.setItem(key, value)` | Store a JSON value atomically at one key. A write of `null` must yield `null` on the next read. The local exclusive-claim path uses this for head changes. With a transactional guard, the guard writes the heads. |
| `blobs.getItem(key)`, `blobs.setItem(key, artifact)` | Read and store complete immutable revisions. Defaults to `storage`. A successful write must be visible to the workers that can publish or recover it. |
| `withClaim({ scope, id, ids? }, work)` | Acquire exclusive ownership of the ID and any additional IDs. Return the result of `await work(guard)` and retain ownership until that promise settles. |

Keys belong to DRYRAG. Pass them unchanged to the provider, including their prefixes. Preserve JSON objects, arrays, strings, numbers, booleans and null across round trips. Isolate the store by application or tenant as appropriate. The heads used for eligibility and revision comparisons must reflect committed writes. A delayed search index can rank candidates, while the storage authority determines which revision is current. Keep historical revision keys readable after an update or alias. An immutable revision can be retried with identical content. Reject attempts to replace its bytes.

An exclusive local claim can call `work()` with no guard when every writer uses the same lock and the store replaces one record atomically. A content merge that changes multiple heads requires a transactional authority. If a claim can expire, pass a guard with `async commit(changes)`. For each change, compare the current record with `expected`. A null expectation requires absence. An omitted `value` is a comparison only, a null value clears the record, and any other value replaces it. Check ownership and every expected record in the same transaction as all writes. Return `true` on success and `false` on conflict. Propagate unavailability. Retry claim acquisition on contention. Replaying the generation callback can repeat an expensive model call. The bundled etcd plugin shows the lease and transaction path.

### Bundled integrations

Import only the integrations your host needs and install the corresponding peers or SDKs. Existing clients keep their configuration and credentials.

| Import | Factory | Capability |
| --- | --- | --- |
| `dryrag/disk` | `await diskPlugin(directory)` | Local Unstorage and filesystem claims |
| `dryrag/etcd` | `etcdPlugin(client, options)` | Shared heads, revisions and fenced claims using an etcd3 client |
| `dryrag/git` | `gitPlugin(options)` | Direct or pull-request publication. Combine with a storage and claim plugin. |
| `dryrag/orama` | `oramaPlugin(options)` | Orama index. Supply embeddings and their dimensions for hybrid search. |
| `dryrag/decisions/intent` | `intentPlugin(client, model)` | Intent judge using a chat completions client |
| `dryrag/decisions/jev` | `jevPlugin(client, model)` | Jev decision judge |
| `dryrag/decisions/openai` | `openaiPlugin(client, model)` | OpenAI Decisions judge |
| `dryrag/mcp` | `mcpPlugin(options)` | Scoped MCP server using the official SDK |

For complete examples of resolution, publication policies, and MCP transport setup, see the [package guide](../README.md).
