/**
 * What a group member checks before it signs a blinded registry update of its group.
 *
 * A blinded update shows a digest only, so a member needs the registry's root to know what it signs. The proposal of the
 * first blinded update brings the root, sealed to every member ({@link sealSalts}); a later one brings nothing, because
 * each member then holds it. Either way the member finds the credential and the state behind the digest, or it signs
 * nothing. It keeps the root before it signs, so whoever signed can always read what it signed.
 *
 * Where a salt came from is not checked: that is for the issuee, whose own salt does not open an update made with another
 * one.
 */
import { makeBlindUuid, type Salter, type SerderACDC } from "cesr-ts";
import { openUpdateFor, registrySubjects } from "../../acdc/blind-updates.ts";
import type { RegistryDisclosure } from "../../acdc/regeventing.ts";
import type { RegistryStore } from "../../acdc/registering.ts";
import { openSalts, requireOpeningKey, requireSealingKeys, sealSalts } from "../../acdc/salt-sealing.ts";
import { ValidationError } from "../../core/errors.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { groupSigningMembers } from "./group-members.ts";

/**
 * Why a member signs no blinded update.
 *
 * - `saltMissing`: it holds no root and the proposal brings none; a `/registry/root` copy may still arrive
 * - `saltUnopenable`: none of its current keys opens a salt of the proposal
 * - `updateMismatch`: the root does not account for the update with any credential of the registry known here
 */
export type BlindUpdateReason = "saltMissing" | "saltUnopenable" | "updateMismatch";

const REASONS: Readonly<Record<BlindUpdateReason, string>> = {
  saltMissing: "its root is not held here and the proposal brings none",
  saltUnopenable: "no current key of this member opens a salt of the proposal",
  updateMismatch: "its root does not reproduce the update for a credential held here",
};

/** This member does not sign a blinded update; nothing was signed or kept. */
export class BlindUpdateRefused extends ValidationError {
  override readonly name: string = "BlindUpdateRefused";
  constructor(readonly registry: string, readonly reason: BlindUpdateReason) {
    super(`The proposed update of registry ${registry} is not signed: ${REASONS[reason]}`);
  }
}

/** A blinded update of a group's registry and what came with it. */
export interface BlindUpdateProposal {
  group: string;
  bup: SerderACDC;
  /** The sealed salts of the proposal; null when it brings none. */
  salts: readonly string[] | null;
}

/** A blinded update that this member can read: what it says, and the root that opens it. */
export interface ReadUpdate {
  opening: RegistryDisclosure;
  root: Salter;
}

/**
 * Read a proposed update as `member` of its group.
 *
 * @throws BlindUpdateRefused when it holds and receives no root, opens no salt, or the update says something else.
 */
export function readBlindUpdate(hby: Habery, member: Hab, { group, bup, salts }: BlindUpdateProposal): ReadUpdate {
  const registry = bup.regid!, held = hby.mgr.getRegistryRoot(group, registry);
  if (!held && !salts) throw new BlindUpdateRefused(registry, "saltMissing");
  const roots = held ? [held] : openSalts(member, salts!);
  if (roots.length === 0) throw new BlindUpdateRefused(registry, "saltUnopenable");
  const subjects = [...registrySubjects(hby.db, registry)];
  for (const root of roots) {
    const opening = openUpdateFor(hby.db, bup, root, subjects);
    if (opening) return { opening, root };
  }
  throw new BlindUpdateRefused(registry, "updateMismatch");
}

/** Whether an update that came with its opening is a blinded one all the same: its blind is made from the group's root. */
export function isBlindedByRoot(hby: Habery, group: string, bup: SerderACDC, opening: RegistryDisclosure): boolean {
  const root = hby.mgr.getRegistryRoot(group, bup.regid!);
  return root !== null && makeBlindUuid({ salt: root.qb64, sn: BigInt(`0x${bup.sad!.n}`) }).qb64 === opening.u.qb64;
}

/** The salts a proposal of `bup` brings: the root for every signing member until a blinded update is accepted, then none. */
export function saltsFor(hby: Habery, store: RegistryStore, group: string, bup: SerderACDC): string[] | null {
  const registry = bup.regid!, root = hby.mgr.getRegistryRoot(group, registry);
  if (!root) throw new BlindUpdateRefused(registry, "saltMissing");
  if (hasBlindedUpdate(store, registry)) return null;
  return sealSalts(hby.db, groupSigningMembers(hby, group), [root]);
}

/**
 * Refuse a group that could not share blinded registry state, before it anchors anything.
 *
 * @param salts How many salts one proposal of the group has to carry.
 * @throws MemberKeyUnsupportedError naming the first member whose keys take or open no sealed box.
 */
export function requireSaltSharing(hby: Habery, member: Hab, group: string, salts = 1): void {
  requireSealingKeys(hby.db, groupSigningMembers(hby, group), salts);
  requireOpeningKey(member);
}

/** Whether an accepted update of the registry was never opened in public: the members that signed it hold its root. */
function hasBlindedUpdate(store: RegistryStore, registry: string): boolean {
  const last = Number(BigInt(`0x${store.headEvent(registry)?.sad?.n ?? "0"}`));
  for (let ordinal = 1; ordinal <= last; ordinal++) {
    const update = store.seqEvent(registry, ordinal);
    if (update?.ilk === "bup" && !store.opening(update.said!)) return true;
  }
  return false;
}
