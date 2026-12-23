/**
 * The derivations of an IPEX blind share: from one Diffie-Hellman agreement to a registry's salt and blinds.
 *
 * A suite names how both sides turn an X25519 agreement into a Salt128, that salt into a registry's salt, and a
 * registry's salt into the blind of one update. Two parties that use different suites derive different blinds without an
 * error. No message names the suite, so only an update that opens shows which one its author used.
 *
 * Boundary rule:
 * - every function here is pure and works on raw bytes; results are fresh arrays the caller owns and may wipe
 * - callers validate wire material, choose the suite, and store and retire the keys and salts
 */
import { blake3 } from "npm:@noble/hashes@1.8.0/blake3";
import { hkdf } from "npm:@noble/hashes@1.8.0/hkdf";
import { sha256 } from "npm:@noble/hashes@1.8.0/sha2";
import { b, concatBytes } from "../../core/bytes.ts";
import { Tiers } from "../../core/vocabulary.ts";
import { boxKeyFromSharedSecret } from "../crypto/sealed-box.ts";
import { x25519PublicKey, x25519SharedSecret } from "../crypto/x25519.ts";
import { NumberPrimitive } from "../values/number.ts";
import { makeBlindUuid } from "./disclosure.ts";

const PRIVATE_KEY_BYTES = 32;
const SALT_BYTES = 16;
const BLIND_BYTES = 32;

/**
 * An ephemeral X25519 key pair for one agreement, for one transaction, role and registry.
 *
 * It is a class with a private key of its own so that no other pair, such as the sealed-box pair of a signing key, can
 * be passed where this one is meant. `S0` depends on that: its salt is half of the `crypto_box` key of the same pair,
 * so a pair that also sealed or opened boxes would expose it.
 *
 * The private bytes stay the caller's array. Wiping it ends the use of the pair.
 */
export class DhkeKeyPair {
  readonly publicKey: Uint8Array;
  readonly #privateKey: Uint8Array;

  /** Restore the pair of one 32-byte private scalar. */
  constructor(privateKey: Uint8Array) {
    if (privateKey.length !== PRIVATE_KEY_BYTES) {
      throw new RangeError(`X25519 private key must be ${PRIVATE_KEY_BYTES} bytes`);
    }
    this.#privateKey = privateKey;
    this.publicKey = x25519PublicKey(privateKey);
  }

  /** Make a fresh pair, independent of every signing key. */
  static generate(): DhkeKeyPair {
    return new DhkeKeyPair(crypto.getRandomValues(new Uint8Array(PRIVATE_KEY_BYTES)));
  }

  /** Raw X25519 output with a peer's public key, or null when that key is noncontributory. */
  sharedSecret(peerPublic: Uint8Array): Uint8Array | null {
    return x25519SharedSecret(this.#privateKey, peerPublic);
  }
}

/** The exchange one agreement belongs to, as the qualified text both sides see on the wire. */
export interface DhkeTranscript {
  /** SAID of the message that opened the exchange, which can differ from the Grant's. */
  xid: string;
  grant: string;
  registry: string;
  issuer: string;
  issuee: string;
  issuerPublicKey: string;
  issueePublicKey: string;
}

/** Where in a registry a salt or blind applies. */
export interface BlindCoords {
  registry: string;
  /** SAID of the credential, for a suite that derives one salt per credential. */
  acdc?: string;
  /** Position in a bulk issuance, for a suite that derives one salt per copy. */
  index?: number;
}

/** One named set of derivations. A suite may ignore an argument it does not need. */
export interface SaltSuite {
  /** The suite's local name. No message carries it; for `S1` it is also an input of the derivation. */
  readonly label: string;
  /** Derive the 16-byte secret both sides share, or null when the peer's key is noncontributory. */
  agree(own: DhkeKeyPair, peerPublic: Uint8Array, transcript: DhkeTranscript): Uint8Array | null;
  /** Derive a registry's 16-byte salt from an agreed secret. */
  registrySalt(secret: Uint8Array, coords: BlindCoords): Uint8Array;
  /** Derive the 32-byte blind of the registry update at `sn`. */
  blind(registrySalt: Uint8Array, coords: BlindCoords, sn: bigint): Uint8Array;
}

/** The registry salt of a suite without a second derivation layer: a copy of the agreed secret. */
function secretAsRegistrySalt(secret: Uint8Array): Uint8Array {
  return secret.slice();
}

/**
 * KERIpy's default blind: Argon2id over the update's sequence number.
 *
 * The tier is fixed at low, which `Blinder` uses. A blind made at another tier does not open under any suite here.
 */
function argon2idBlind(registrySalt: Uint8Array, sn: bigint): Uint8Array {
  return makeBlindUuid({ raw: registrySalt, sn, tier: Tiers.low }).raw;
}

/** Prefix each field with its 4-byte big-endian length, so that no two transcripts encode alike. */
function lengthPrefixed(fields: readonly string[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const field of fields) {
    const bytes = b(field);
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, bytes.length, false);
    parts.push(length, bytes);
  }
  return concatBytes(...parts);
}

/**
 * `S0`: the derivation of WebOfTrust KERIpy's `/ipex/dhke` example, the first half of `crypto_box_beforenm`.
 *
 * The transcript does not enter the salt, so nothing here ties a salt to its exchange. The caller must use a fresh key
 * pair for each transaction, role and registry, and use it for nothing else.
 */
export const SALT_SUITE_S0: SaltSuite = {
  label: "KERI/ipex/dhke/X25519-HSalsa20-Salt128/v0",

  agree(own: DhkeKeyPair, peerPublic: Uint8Array): Uint8Array | null {
    const shared = own.sharedSecret(peerPublic);
    if (shared === null) return null;
    const boxKey = boxKeyFromSharedSecret(shared);
    try {
      return boxKey.slice(0, SALT_BYTES);
    } finally {
      shared.fill(0);
      boxKey.fill(0);
    }
  },

  registrySalt(secret: Uint8Array): Uint8Array {
    return secretAsRegistrySalt(secret);
  },

  blind(registrySalt: Uint8Array, _coords: BlindCoords, sn: bigint): Uint8Array {
    return argon2idBlind(registrySalt, sn);
  },
};

const S1_LABEL = "KERI/ipex/dhke/X25519-HKDF-SHA256-Salt128/v1";

/**
 * `S1`: the HKDF-SHA256 profile keri-ts and the `kentbull/keripy` fork share. It is not a KERI standard.
 *
 * The HKDF info is the label and then every transcript field in the order below, so a salt is bound to its exchange.
 */
export const SALT_SUITE_S1: SaltSuite = {
  label: S1_LABEL,

  agree(own: DhkeKeyPair, peerPublic: Uint8Array, transcript: DhkeTranscript): Uint8Array | null {
    const shared = own.sharedSecret(peerPublic);
    if (shared === null) return null;
    const info = lengthPrefixed([
      S1_LABEL,
      transcript.xid,
      transcript.grant,
      transcript.registry,
      transcript.issuer,
      transcript.issuee,
      transcript.issuerPublicKey,
      transcript.issueePublicKey,
    ]);
    try {
      return hkdf(sha256, shared, sha256(b(S1_LABEL)), info, SALT_BYTES);
    } finally {
      shared.fill(0);
    }
  },

  registrySalt(secret: Uint8Array): Uint8Array {
    return secretAsRegistrySalt(secret);
  },

  blind(registrySalt: Uint8Array, _coords: BlindCoords, sn: bigint): Uint8Array {
    return argon2idBlind(registrySalt, sn);
  },
};

/**
 * The blind that ACDC specification PR #233 proposes: BLAKE3 `derive_key` with the registry and sequence number in its
 * context.
 *
 * It belongs to no suite and has no suite label, because the PR is open and no peer uses it. It takes the arguments of
 * {@link SaltSuite.blind} so that a suite can adopt it. The text before the registry is the PR's own domain label.
 */
export function blake3RegistryBlind(registrySalt: Uint8Array, coords: BlindCoords, sn: bigint): Uint8Array {
  if (registrySalt.length !== SALT_BYTES) throw new RangeError(`Registry salt must be ${SALT_BYTES} bytes`);
  const ordinal = NumberPrimitive.fromNum(sn).numh;
  const context = `KERI ACDC blindable state blind ${coords.registry}.${ordinal}`;
  return blake3(registrySalt, { context, dkLen: BLIND_BYTES });
}
