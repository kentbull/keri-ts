---
"keri-ts": minor
"@keri-ts/wallet": minor
---

An IPEX exchange now lasts seven days by default instead of five minutes, or 24 hours in the web wallet, because a
person has to consent on the receiving side. `DEFAULT_KRAM_CACHES` and `WALLET_KRAM_CACHES` have a row with seven-day
exchange windows (`xl`, `pxl`) for each Apply, Offer, Agree, Grant, Admit and Spurn. How late a message may arrive after
its own date is unchanged, and so are the KRAM rows of the DH and Unblind queries and replies. A DH query or reply is
taken during the life of its Grant, so it gains the seven days with the Grant.

- Each side judges by its own windows, so both need the longer ones.
- `runtime.kram.caches` still replaces all rows. The new export `withIpexExchangeWindows(windows)` adds the IPEX rows to
  a host's own catchall.
- A store that was opened before with KRAM on and no configured caches keeps its stored five minutes. Pass
  `DEFAULT_KRAM_CACHES` as `caches` once to change it.
