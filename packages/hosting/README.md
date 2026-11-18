# @keri-ts/hosting

Concrete Deno/Node HTTP hosting, app middleware and protocol route composition
for KERI runtimes. The package borrows public `keri-ts/runtime` and `cesr-ts`
operations; KERI continues to own protocol evidence and acceptance.

```ts
import { createProtocolHandler, createTufaApp, runHostKernel, startServer } from "@keri-ts/hosting";
```

`runHostKernel` composes the existing runtime and HTTP listener over a borrowed
Habery. It joins companion tasks, workers, active responses and owned resources
before teardown. `startServer` owns the concrete Deno/Node adapter lifecycle.
`createTufaApp` retains the existing Hono middleware/error policy around
`createProtocolHandler`; direct handler consumers close its artifact responses.
Names, routes, shutdown ordering and HTTP behavior are unchanged by extraction.

## did:webs host and resolver

`runDidWebsHost(runtime, options)` serves the did:webs artifact routes
(`GET /{didPath}/{aid}/did.json` and `keri.cesr`, generated from accepted state
on each GET for `hostedPrefixes` only) and the Universal Resolver route
`GET /1.0/identifiers/{did}`, which returns a bare DID document or, with
`?meta=true` or `Accept: application/did-resolution+json`, a resolution
envelope. Every other path is a 404. It borrows the runtime: the embedding
server creates, runs and closes it. `createDidWebsHandler(runtime, options)` is
the same routing as a fetch handler for mounting inside another server; await
its `close()` before closing the runtime.

```ts
function* serveDidWebs(hby: Habery, hab: Hab): Operation<void> {
  const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, { reger: null });
  try {
    yield* runDidWebsHost(runtime, {
      port: 7723,
      hostedPrefixes: [hab.pre],
      didPath: "dws",
      insecureHttp: true, // local stack only: fetch artifacts over http:// first
    });
  } finally {
    yield* runtime.close();
  }
}
```

`did:webs:localhost%3A7723:dws:{aid}` then resolves at
`http://localhost:7723/1.0/identifiers/{did}`. Designated aliases come from the
runtime's registries; a runtime without a legacy VDR registry (`reger: null`)
hosts and resolves identifiers whose documents carry no `alsoKnownAs`. A
production host serves HTTPS (`tls`) and leaves `insecureHttp` off.

Tufa retains CLI registration and indirect/role/witness TCP composition. This
package introduces no role router, provider abstraction or alternate scheduler.
Import hosting APIs from this package directly; Tufa publishes its CLI surface.

Run `deno task check`, `deno task test` and `deno task build:npm` in this directory.
Licensed under Apache-2.0; see the repository's `LICENSE`.
