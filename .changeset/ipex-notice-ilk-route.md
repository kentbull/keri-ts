---
"keri-ts": patch
---

v2 IPEX notices now name the message type in their route, as KERIpy does: `/xip/ipex/apply`, `/xip/ipex/offer`
and `/xip/ipex/grant` for a message that opens an exchange, and `/exn/ipex/...` for every reply. Previously every
v2 notice used `/exn/ipex/...`, so a reader could not tell a new exchange from a continuation and KERIpy-style
filters such as `kli ipex list` missed keri-ts openers. v1 notices keep `/exn/ipex/...`; v1 has no `xip`.
