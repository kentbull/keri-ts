/**
 * Sealing one registry salt to the members of a local group, and opening it again.
 *
 * One rule serves every carrier: the `salts` of a `/multisig/bup` and of a `/multisig/rpy` proposal, and the key choice of
 * a `/registry/root` copy.
 *
 * - the sender makes one sealed box for each current signing key of each member, the key converted to X25519. Everything
 *   it needs is in the member's KEL, so no member announces a key
 * - the receiver tries its current keys against the boxes, the key at index 0 first. Any key that opens any box is enough
 * - a proposal carries at most {@link MAX_SALT_CIPHERS} boxes
 *
 * A key that takes no sealed box is refused by name before anything is anchored ({@link MemberKeyUnsupportedError}). Any
 * single key of a member with several reads alone: a member's threshold protects its signature, not what it reads.
 */
import { Encrypter, Matter, MtrDex, ParserError, Salter, type Verfer } from "cesr-ts";
import type { Hab } from "../app/identity/habbing.ts";
import { ValidationError } from "../core/errors.ts";
import type { Baser } from "../db/basing.ts";

/** The most sealed boxes one proposal carries, for all its members, keys and salts together. */
export const MAX_SALT_CIPHERS = 64;

/** The attribute of a `/multisig/bup` or `/multisig/rpy` proposal that holds the boxes. */
export const SALTS_FIELD = "salts";

const ED25519_CODES: readonly string[] = [MtrDex.Ed25519, MtrDex.Ed25519N];

/**
 * Why a member of a group cannot be sent a salt.
 *
 * - `keyStateUnknown`: its KEL is not here
 * - `notEd25519`: a current key has no X25519 form
 * - `externallyHeld`: this member's device cannot use the private key itself, so it opens no box
 * - `tooManyKeys`: the members together hold more current keys than one proposal has boxes
 */
export type MemberKeyReason = "keyStateUnknown" | "notEd25519" | "externallyHeld" | "tooManyKeys";

const KEY_REASONS: Readonly<Record<MemberKeyReason, string>> = {
  keyStateUnknown: "its key state is not known here",
  notEd25519: "a current signing key is not Ed25519, so nothing can be sealed to it",
  externallyHeld: "its signing key is held outside this wallet, which therefore cannot open what is sealed to it",
  tooManyKeys: `the signing members hold more than ${MAX_SALT_CIPHERS} current keys altogether`,
};

/** A group with this member cannot share blinded registry state (issue 1178); nothing was anchored. */
export class MemberKeyUnsupportedError extends ValidationError {
  override readonly name: string = "MemberKeyUnsupportedError";
  constructor(readonly member: string, readonly reason: MemberKeyReason) {
    super(`Group member ${member} cannot take part in blinded issuance: ${KEY_REASONS[reason]}`);
  }
}

/** Whether a sealed box can be made to a public key. */
export function takesSealedBox({ code }: Verfer): boolean {
  return ED25519_CODES.includes(code);
}

/** The current signing keys of an identifier that a sealed box can be made to; empty when its KEL is unknown. */
export function sealingKeys(db: Baser, aid: string): Verfer[] {
  const kever = db.getKever(aid, { refresh: true });
  return (kever?.verfers ?? []).filter(takesSealedBox);
}

/**
 * The current keys a salt is sealed to for `members`, in member order.
 *
 * @throws MemberKeyUnsupportedError for the first member that cannot be sealed to, or when there are too many keys.
 */
export function requireSealingKeys(db: Baser, members: readonly string[]): Verfer[] {
  const keys: Verfer[] = [];
  for (const member of members) {
    const kever = db.getKever(member, { refresh: true });
    if (!kever) throw new MemberKeyUnsupportedError(member, "keyStateUnknown");
    if (!kever.verfers.every(takesSealedBox)) throw new MemberKeyUnsupportedError(member, "notEd25519");
    keys.push(...kever.verfers);
    if (keys.length > MAX_SALT_CIPHERS) throw new MemberKeyUnsupportedError(member, "tooManyKeys");
  }
  return keys;
}

/**
 * Refuse a local member whose device cannot open a sealed box. Only that member knows, so it asks before it approves.
 *
 * @throws MemberKeyUnsupportedError when no private key of the member is usable here.
 */
export function requireOpeningKey(member: Hab): void {
  const canOpen = member.kever!.verfers.some(({ qb64 }) => member.mgr.canOpen(qb64));
  if (!canOpen) throw new MemberKeyUnsupportedError(member.pre!, "externallyHeld");
}

/**
 * Seal each of `salts` to every current key of `members`: all boxes of the first salt, then those of the next. Each box
 * is a `X25519_Cipher_Salt` primitive, as KERIpy's `Encrypter` makes it.
 */
export function sealSalts(db: Baser, members: readonly string[], salts: readonly Salter[]): string[] {
  const keys = requireSealingKeys(db, members);
  if (keys.length * salts.length > MAX_SALT_CIPHERS) {
    throw new MemberKeyUnsupportedError(members[members.length - 1], "tooManyKeys");
  }
  return salts.flatMap((salt) => keys.map(({ qb64 }) => new Encrypter({ verkey: qb64 }).encrypt({ prim: salt }).qb64));
}

/** What a proposal's `salts` attribute holds, or null when it is no list this side reads. */
export function saltCiphers(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SALT_CIPHERS) return null;
  return value.every((cipher) => typeof cipher === "string") ? value : null;
}

/** The different salts that `member` can open among `ciphers`, in their order. Empty when it opens none. */
export function openSalts(member: Hab, ciphers: readonly string[]): Salter[] {
  const verfers = member.kever!.verfers.filter((verfer) => takesSealedBox(verfer) && member.mgr.canOpen(verfer.qb64));
  const found = new Map<string, Salter>();
  for (const cipher of ciphers) {
    const box = saltBox(cipher);
    if (!box) continue;
    for (const verfer of verfers) {
      const plain = member.mgr.open(box, verfer), salt = plain && saltOf(plain);
      if (!salt) continue;
      found.set(salt.qb64, salt);
      break;
    }
  }
  return [...found.values()];
}

/** The sealed bytes of one entry, or null when it is no sealed Salt128. */
function saltBox(qb64: string): Uint8Array | null {
  try {
    const cipher = new Matter({ qb64 });
    return cipher.code === MtrDex.X25519_Cipher_Salt && cipher.qb64 === qb64 ? cipher.raw : null;
  } catch (error) {
    if (error instanceof ParserError) return null;
    throw error;
  }
}

function saltOf(plain: Uint8Array): Salter | null {
  try {
    const salt = new Salter({ qb64b: plain });
    return salt.code === MtrDex.Salt_128 ? salt : null;
  } catch (error) {
    if (error instanceof ParserError) return null;
    throw error;
  }
}
