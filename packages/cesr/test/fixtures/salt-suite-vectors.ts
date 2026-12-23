/**
 * Salt-suite vectors that KERIpy or the ACDC specification own.
 *
 * `S1` vectors stay in `packages/keri/test/fixtures/dhke.json`, and the upstream Argon2id blinds and BLIDs in
 * `keripy-primitive-vectors.ts`.
 */

/**
 * `S0` between the X25519 pairs that `pysodium.crypto_box_seed_keypair` makes from the seeds `01` x 32 and `02` x 32, as
 * KERIpy's `tests/acdc/test_auxing.py` does. That call hashes its seed, so these scalars are not the seeds.
 * `blinds` and `blids` come from a run of its `Blinder`, and `acdc` is `Diger(ser=b"blind-share-vector-acdc")`.
 */
export const HSALSA20_SALT_VECTOR = {
  issuerPrivate: "5ce86efb75fa4e2c410f46e16de9f6acae1a1703528651b69bc176c088bef3ee",
  issuerPublic: "CBsbWN1Q6hS2DaF7eQzQJ1TZcMm6uGTrs8DzAW_lHT9X",
  issueePrivate: "aa3c626bc9c38c8c201878ebb1d5b0b50ac40e8986c78793db1d4ef369fca1ce",
  issueePublic: "CGA0bnyRGl9roVQSkXTK_nWylKw7vVVJYy9IzsYmb4QQ",
  shared: "4181d7302557342bdb6d061c4b1eebea828ecb625c3368b7111680793307220b",
  boxKey: "13258dcfb05c10ba16a2005936b2d4cacb01ee3ef83a0887abd63e4a0b80b3f4",
  salt: "0AATJY3PsFwQuhaiAFk2stTK",
  blinds: [
    { sn: 1n, uuid: "aPLWzmQ85_5gMKRy5vvxTTrir-kAfPAPsVG8xokoQQlr" },
    { sn: 2n, uuid: "aNUkNLWEh6xNtcGwPYjckWkkochFGF4qw_2IYlYcqUhf" },
    { sn: 10n, uuid: "aFP3L4HT6nHGWoSQFM_Hm5LPq7ldJREd_BQlNSFia0Km" },
    { sn: 16n, uuid: "aBRCfFQFac3HadVjIuna97HYHIlLJpNcKUeCsXbd9W2N" },
  ],
  acdc: "EKr18asZuyt5W5HFQ8DPOS3UJ9mi9mqHlIiiYITQIe62",
  blids: [
    { sn: 1n, state: "issued", said: "EMWC7t0GzMhJ2a_QWgFPMln0BvgJJO7bByzwrHHOVBX7" },
    { sn: 1n, state: "revoked", said: "EBume0KW1Ih99dbP37TAhNxP9KpO8iJjHhqVWlHsnSQm" },
  ],
} as const;

/**
 * The example table of "Deriving the blind" in ACDC specification PR #233
 * (`trustoverip/kswg-acdc-specification` at 52af467f8a3b910d33ccf816023f3a1b16a3360c). The PR is open, so these can move.
 */
export const BLAKE3_REGISTRY_BLIND_VECTORS = {
  salt: "0ABhY2Rjc3BlY3dvcmtyYXdm",
  registry: "ECOWJI9kAjpCFYJ7RenpJx2w66-GsGlhyKLO-Or3qOIQ",
  blinds: [
    { sn: 1n, uuid: "aMg3PISUn55q68Xl-V05siESm4e33Qs5KUcFBAZEicGh" },
    { sn: 2n, uuid: "aMvFJYmPOqGyJ2K7Mv6sydiPbvNOBZySV2s6FaTs2dla" },
    { sn: 26n, uuid: "aH1fFk9ilO1FS4B9Ghe2K8k_oBj2Xxbjgtyuj4jSenqR" },
  ],
} as const;
