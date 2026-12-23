---
"keri-ts": minor
---

An individual issuer now derives its blind-share salt with the suite `S0` by default, the one an upstream KERIpy holder opens.
It used `S1`, which such a holder never opens. Set the runtime option `issuerSaltSuite: "S1"` to keep it.

An individual holder still tries `S0` and then `S1`. A group derives `S1` alone, on either side.
