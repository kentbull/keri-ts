---
"keri-ts": minor
"@keri-ts/tufa": patch
---

The names of facts, packets and their connections in `keri-ts/runtime` say what changed and which way it goes. There are
no aliases for the old names. Of these, only `IpexCredentialFact` was in a published release.

- `PacketPort` -> `Outlet`
- `RequestPort` -> `ProtocolOutlet`
- `DISCARD_REQUESTS` -> `DISCARD_OUTPUT`
- `Requested` -> `Nudge`
- `PromptedPacket` -> `PromptNudge`
- `OwnPacket` -> `OwnNudge` (not exported by itself; part of `WorkPacket`)
- `IpexCredentialFact` -> `IpexCredential`
- `AskRequest.request` -> `AskRequest.query`
- `work` -> `owners` in the dependencies of `IssuanceOperations`, `GroupIpexOperations`, `PresentationOperations`,
  `UnblindingOperations` and `RootReplicator`. The `work` of a worker's own input keeps its name.
- Fact kinds: `keyState` -> `keyStateNotice`, `root` -> `registryRoot`, `delegated` -> `delegationAdvanced`,
  `staged` -> `kramStaged`. The `root` change a `ChangeSink` receives keeps its name.
