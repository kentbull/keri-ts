---
"keri-ts": patch
---

A KERI v1 IPEX answer (Offer, Agree, Grant, Admit or Spurn) to a v2 prior is now refused. Before, the v1
handler checked only that the answer was v1 and the prior's route fit, so a v1 Offer could answer a v2
Apply and take its one response slot without the v2 recipient binding ever being checked. Local
preflight (`ipexConversationReady` and the send helpers that check a prior) refuses a v2 prior the same
way. A v2 answer to a v1 prior was already refused.
