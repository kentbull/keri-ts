---
"keri-ts": patch
---

Refusing a v1 IPEX answer to a v2 prior now says why and what to do: the prior is a KERI v2 exchange,
which a v1 answer cannot answer, and it is answered through the v2 presentation flow (`present`). Before,
for example `tufa ipex offer --apply` against a v2 Apply reported only "Unsupported IPEX conversation
profile."
