---
"keri-ts": patch
---

Refill now covers KERI 1.0 IPEX history. `listGroupDisclosures`, `exportDisclosureStream`, `listApplyThreads`
and `exportApplyThread` read the head exchange's protocol version and serve a v1 conversation as well as a v2 one.
A v1 disclosure stream carries the KELs, registry TEL, credential TEL and ACDC that KERIpy `sendCredential`
sends, with no leading genus-version counter, so `importCredentialStream` restores the credential. The two
export functions now take `ReplaySources` (`replaySources(runtime)`: the discloser and the credential store)
instead of the discloser alone. The v1 IPEX handler no longer
refuses its own accepted answer when it is replayed or re-imported, matching the v2 handler, so importing v1
history a second time changes nothing and logs no verification failure.
