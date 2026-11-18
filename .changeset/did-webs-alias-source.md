---
"keri-ts": minor
"@keri-ts/hosting": minor
---

did:webs no longer needs the legacy (KERI 1.x VDR) registry. Document projection, `did.json`/`keri.cesr` generation
and did:webs/did:keri resolution take a `DesignatedAliasSource` instead of the legacy `Regery`:
`generateDidWebsArtifacts(hby, aliases, options)`, `generateDidWebsJson`, `generateDidWebsCesr`,
`generateDidDocument`, `generateBareDidDocument`, `resolveDidWebs(hby, aliases, reactor, http, options)` and
`resolveDidKeri(hby, aliases, did)`. `designatedAliasSource(runtime)` selects `LegacyDesignatedAliasSource` when the
runtime has a VDR registry and `EMPTY_DESIGNATED_ALIAS_SOURCE` otherwise; an identifier with no designated aliases
yields a document without `alsoKnownAs` and resolves. `createAgentRuntime` accepts `reger: null` to compose no legacy
registry. The hosting routes no longer fail with "Legacy credential registry is unavailable".

`@keri-ts/hosting` adds `runDidWebsHost(runtime, options)`, a listener serving only the did:webs artifact routes and
`/1.0/identifiers/{did}` over a borrowed runtime, and `createDidWebsHandler` for mounting the same routes inside
another server.
