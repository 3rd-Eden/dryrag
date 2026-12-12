# Bring your own integrations

DRYRAG accepts native Avvio plugins. Avvio loads them in registration order, waits for startup and runs shutdown hooks in reverse order. DRYRAG binds their storage, coordination, retrieval and generation settings to one artifact library. Applications can also pass these settings directly to the synchronous `createDryrag(options)` API. [Avvio API](https://github.com/fastify/avvio#api)

## Write and load a plugin

A plugin is an Avvio function. The example below could be the default export of an independent npm package. It supplies a configured Unstorage instance to the library and registers cleanup for the resource it opens.

```js
import { createStorage } from 'unstorage'
import fsDriver from 'unstorage/drivers/fs-lite'

export default async function companyStorage(host, { directory }) {
  const storage = createStorage({ driver: fsDriver({ base: directory, atomic: true }) })
  host.onClose(() => storage.dispose())
  host.dryragOptions.storage = storage
}
```

Register providers first. The library binds their settings after they load. To attach an interface such as MCP in the same group, register `dryragPlugin` at the point where the interface needs the library.

```js
import companyStorage from 'company-storage'
import { createDryrag } from 'dryrag'
import { dryragPlugin } from 'dryrag/plugins'
import { mcpPlugin } from 'dryrag/mcp'

const host = await createDryrag({ plugins: async app => {
  app.use(companyStorage, { directory: './artifacts' })
  app.use(dryragPlugin)
  app.use(mcpPlugin, { scope: 'travel', instructions: 'Search for an existing skill first.' })
} })
try {
  const result = await host.search({ scope: 'travel', key: 'check-in' })
  console.log(result.action)
  // Use host.mcp.connect(transport) with the host's MCP transport.
} finally {
  await host.close()
}
```

Use `plugins: [pluginA, pluginB]` for plugins with default settings. Existing Avvio applications can set `app.dryragOptions = artifactOptions(settings)` with `artifactOptions` from `dryrag/plugins`, use the same plugins and read `app.library` after `app.ready()`. The package exports the native `avvio` function from `dryrag/plugins`. The settings bind storage and claim providers once. Competing providers fail startup because a claim must commit to the same authority that serves reads. Let the application close clients it supplies. Plugins register cleanup for resources they create. Await background publication before closing the host.

The bundled plugins are `diskPlugin` (`{ directory }`), `etcdPlugin` (`{ client, namespace, ttl, waitMs }`), `gitPlugin` (publisher options), `oramaPlugin` (retrieval options), and `mcpPlugin` (server options). The judge plugins `intentPlugin`, `jevPlugin` and `openaiPlugin` take `{ client, model, onUsage, budget }`. The experimental `fmPlugin` takes `{ evaluator }`. Import each plugin from the same ESM subpath as its factory in the table below. Install the optional dependencies for the integrations you choose.

To migrate a plugin written for the prototype's `definePlugin({ provides })` API, export an Avvio function that assigns those library options to `host.dryragOptions`. Replace `await diskPlugin(directory)` with `host.use(diskPlugin, { directory })`. Await `createDryrag({ plugins })` before calling library methods. A loaded MCP interface is available as `host.mcp`.

## Apple Foundation Models

Run `npm install fm-decisions@^0.1.0` in the host application to install the [standalone evaluator](https://www.npmjs.com/package/fm-decisions). Register the judge before binding the library. You can also pass `judge: fmJudge(evaluator)` directly. Applications that use other judges can omit the evaluator.

```js
import { createDryrag } from 'dryrag'
import { fmPlugin } from 'dryrag/decisions/fm'
import { createEvaluator } from 'fm-decisions'

const evaluator = createEvaluator({ contextTokens: 4096 })
const library = await createDryrag({
  retrieval,
  readExcerpt,
  plugins: async host => { host.use(fmPlugin, { evaluator }) }
})
```

The evaluator knows which choice fits the request. It cannot authorize a pinned read or confirm that a candidate belongs to a catalog. `fmJudge` binds source IDs to the offered revision, checks quotes, and asks for a target if another catalog also fits. `fmPlugin` installs the judge on the artifact options before Avvio starts the library.

For short catalogs, you can supply `fm-profile` through the same plugin or direct option. Run `npm pack ./packages/fm-profile` from the DRYRAG checkout and install the tarball in your application. Replace the evaluator import and construction above with the following code.

```js
import { createProfile } from 'fm-profile'

const evaluator = createProfile({ confirmChannel: true })
```

This optional check can request clarification when the user asks for a text message and a candidate offers only email. It adds two model calls when the request mentions a possible delivery channel. The default is off. The profile handles one short source per candidate. Use `fm-decisions` for searches that require multiple sources. Both options leave the host in control of revision checks and publication.

## Use a storage driver

Use Node.js 26 and install the provider dependencies in your application. This example mounts an existing filesystem driver in an Unstorage instance. The Node lock covers all writers to this example's directory within one process.

```js
import { locks } from 'node:worker_threads'
import { createStorage } from 'unstorage'
import fsDriver from 'unstorage/drivers/fs-lite'
import { createDryrag } from 'dryrag'

const storage = createStorage()
storage.mount('dryrag', fsDriver({ base: './artifacts', atomic: true }))
const library = createDryrag({
  storage,
  withClaim: (_identity, work) => locks.request('artifact-directory', () => work()),
  validate({ artifact }) {
    if (!artifact.files['SKILL.md']?.trim()) throw new Error('The skill needs instructions')
  }
})

try {
  const ref = { scope: 'travel', id: 'check-in' }
  await library.cas({ ...ref, expected: null, artifact: {
    kind: 'skill', description: 'Issue a boarding pass.',
    files: { 'SKILL.md': 'Confirm the passenger and issue the boarding pass.' }
  } })
  console.log((await library.read(ref)).files['SKILL.md'])
} finally {
  await storage.dispose()
}
```

To use another store, import its Unstorage driver and pass its configured instance to the same mount. A vendor package can export any compatible Unstorage driver. Read-only hosts can omit the claim and validator. For independent processes sharing a directory, use `openDiskStore` and its filesystem claim. Across machines, use a shared transactional authority such as etcd. A separate `blobs` store can hold large immutable revisions.

For example, an application can use SQLite by installing `db0` alongside `unstorage`. Supply this storage instance to the same library setup above. The Unstorage driver uses db0 and Node's built-in SQLite client.

```js
import { createDatabase } from 'db0'
import nodeSqlite from 'db0/connectors/node-sqlite'
import { createStorage } from 'unstorage'
import dbDriver from 'unstorage/drivers/db0'

const database = createDatabase(nodeSqlite({ path: './artifacts.sqlite' }))
const storage = createStorage({ driver: dbDriver({ database }) })
```

Two separate Node 26 processes verified this configuration with db0 0.4.2 and Unstorage 2.0.0-beta.0. One published a skill, then the other searched for it and read its files. Unstorage marks its db0 driver experimental. Choose a shared claim before running concurrent writers.

### Storage and claims

| Capability | Contract |
| --- | --- |
| `storage.getItem(key)` | Return the stored JSON value or `null` for an absent key. Propagate service failures. |
| `storage.getKeys(prefix)` | Return all keys under the supplied prefix. Discovery uses these keys to determine which records exist in a scope. |
| `storage.getItems(keys)` | Return rows of `{ key, value }` for the requested keys. Values use the same representation as `getItem`. Handle an empty batch. |
| `storage.setItem(key, value)` | Store a JSON value atomically at one key. A write of `null` must yield `null` on the next read. The local exclusive-claim path uses this for head changes. With a transactional guard, the guard writes the heads. |
| `blobs.getItem(key)`, `blobs.setItem(key, artifact)` | Read and store complete immutable revisions. Defaults to `storage`. A successful write must be visible to the workers that can publish or recover it. |
| `withClaim({ scope, id, ids? }, work)` | Acquire exclusive ownership of the ID and any additional IDs. Return the result of `await work(guard)` and retain ownership until that promise settles. |

Discovery uses the existing Unstorage batch methods for ordinary drivers. The etcd integration reads a scope's artifact heads in one etcd3 range request so a reader sees both sides of a committed merge together. It delegates individual reads to the same client and accepts a revision write only if the bytes are new or identical. Use your existing etcd3 client for general key enumeration or bulk reads.

Keys belong to DRYRAG. Pass them unchanged to the provider, including their prefixes. Preserve JSON objects, arrays, strings, numbers, booleans and null across round trips. Isolate the store by application or tenant as appropriate. The heads used for eligibility and revision comparisons must reflect committed writes. A delayed search index can rank candidates, while the storage authority determines which revision is current. Keep historical revision keys readable after an update or alias. An immutable revision can be retried with identical content. Reject attempts to replace its bytes.

An exclusive local claim can call `work()` with no guard when every writer uses the same lock and the store replaces one record atomically. A content merge that changes multiple heads requires a transactional authority. If a claim can expire, pass a guard with `async commit(changes)`. For each change, compare the current record with `expected`. A null expectation requires absence. An omitted `value` is a comparison only, a null value clears the record, and any other value replaces it. Check ownership and every expected record in the same transaction as all writes. Return `true` on success and `false` on conflict. Propagate unavailability. Retry claim acquisition on contention. Replaying the generation callback can repeat an expensive model call. The etcd integration shows the lease and transaction path.

### Bundled integrations

| ESM import | Host configuration |
| --- | --- |
| `openDiskStore` from `dryrag/disk` | Await the factory and pass its storage and claim to the library. Call the store's `close()` after background work settles. |
| `createEtcdStore` from `dryrag/etcd` | Supply your etcd3 client and pass the returned storage and fenced claim to the library. |
| `createGitPublisher` from `dryrag/git` | Pass the returned `publisher` alongside the storage and coordination options. |
| `createRetrieval` from `dryrag/orama` | Use the default storage index, configure `retrievalOptions`, or supply your own `retrieval` client. |
| `fmJudge` and `fmPlugin` from `dryrag/decisions/fm` | Supply an evaluator with a `decide` method. |
| `intentJudge`, `jevJudge`, `openaiJudge` from their `dryrag/decisions/*` subpaths | Pass your configured client and use the returned `judge` function. |
| `createDryragMcpServer` from `dryrag/mcp` | Supply the composed library, authorized scope and instructions. The host connects and closes the SDK transport. |

For a `needs-context` result, the MCP client handles the conversation and retries with the clarified arguments. [Answer a clarification](../README.md#answer-a-clarification)

See the [package guide](../README.md) for the resolver, publication and MCP examples.
