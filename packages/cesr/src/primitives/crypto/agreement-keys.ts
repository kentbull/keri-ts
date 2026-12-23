/**
 * Which public keys of a peer an X25519 agreement takes, and what an Ed25519 key becomes for one.
 *
 * Every honest key is a multiple of the base point, so it has the curve's prime order. Any other key is refused here,
 * because the two sides' libraries do not refuse the same ones: libsodium converts no Ed25519 key outside the prime-order
 * subgroup, noble converts all of them, and both agree with an X25519 key of mixed order. An implementation that keeps
 * this rule refuses exactly the keys of `packages/keri/test/fixtures/dhke-peer-keys.json`.
 *
 * Boundary rule: raw 32-byte keys in and out; CESR codes and what a refusal means for an exchange belong to the caller.
 */
import { ed25519 } from "npm:@noble/curves@1.9.7/ed25519";

/**
 * Why a key is refused.
 *
 * - `malformed`: not the one encoding of a point of the curve
 * - `smallOrder`: a point of order 1, 2, 4 or 8. An agreement with it gives a value anybody knows
 * - `mixedOrder`: a prime-order point plus one of small order. It has several spellings that agree to the same secret
 */
export type AgreementKeyRefusal = "malformed" | "smallOrder" | "mixedOrder";

/** A key an agreement may use, as raw X25519 bytes. */
export interface UsableAgreementKey {
  kind: "usable";
  publicKey: Uint8Array;
}

/** A key no agreement may use. */
export interface RefusedAgreementKey {
  kind: "refused";
  reason: AgreementKeyRefusal;
}

/** What a peer's raw public key is to an agreement. */
export type AgreementKey = UsableAgreementKey | RefusedAgreementKey;

const KEY_BYTES = 32;
const { Fp } = ed25519.CURVE;

/** Judge an Ed25519 public key and convert a usable one to X25519. */
export function agreementKeyFromEd25519(raw: Uint8Array): AgreementKey {
  const reason = refusalOfPoint(raw);
  return reason === null ? { kind: "usable", publicKey: ed25519.utils.toMontgomery(raw) } : { kind: "refused", reason };
}

/** Judge an X25519 public key; a usable one stays as it is. */
export function agreementKeyFromX25519(raw: Uint8Array): AgreementKey {
  const reason = refusalOfCoordinate(raw);
  return reason === null ? { kind: "usable", publicKey: raw.slice() } : { kind: "refused", reason };
}

/** Why an Ed25519 point is refused, or null. */
function refusalOfPoint(raw: Uint8Array): AgreementKeyRefusal | null {
  if (raw.length !== KEY_BYTES) return "malformed";
  let point;
  try {
    point = ed25519.Point.fromBytes(raw);
  } catch {
    // Noble's only failure for 32 bytes: they encode no point of the curve, or not in the one canonical way.
    return "malformed";
  }
  if (point.isSmallOrder()) return "smallOrder";
  return point.isTorsionFree() ? null : "mixedOrder";
}

/**
 * Why an X25519 coordinate is refused, or null: judged as the Ed25519 point it is the image of. The sign that X25519
 * leaves out changes no point's order, so either one will do.
 */
function refusalOfCoordinate(raw: Uint8Array): AgreementKeyRefusal | null {
  if (raw.length !== KEY_BYTES) return "malformed";
  const u = littleEndian(raw);
  const isCanonical = u < Fp.ORDER;
  if (!isCanonical) return "malformed";
  // -1 is the one coordinate without an image. It is a point of order 4 on the curve's twist.
  const hasImage = !Fp.eql(u, Fp.neg(Fp.ONE));
  if (!hasImage) return "smallOrder";
  const y = Fp.div(Fp.sub(u, Fp.ONE), Fp.add(u, Fp.ONE));
  return refusalOfPoint(Fp.toBytes(y));
}

function littleEndian(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes.toReversed()) value = value << 8n | BigInt(byte);
  return value;
}
