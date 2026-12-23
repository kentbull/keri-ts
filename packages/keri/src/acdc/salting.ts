/**
 * Encrypted copies of existing registry roots.
 *
 * `RegistryRoot` replicates held roots to individual members with ESSR `exn`
 * messages, ported from KERIpy `keri.acdc.salting` (kentbull/keripy v2-spec).
 * Operators send them explicitly; group issuance completion and accepted group
 * rotations also send them, fire and forget (`app/credentials/root-replicating.ts`).
 *
 * Local profile, not a KERI, ACDC or #1740 standard. Upstream KERIpy uses ESSR
 * only as the v1 `/essr/req` transport envelope on direct sends.
 * `/registry/root` is the first application-route ESSR payload and the first
 * ESSR carried through a witness mailbox. Its v2 `a` field map `{essr, gid, rd}`
 * carries the payload digest that v1 puts in a string `a`; the Exchanger checks
 * only the v1 form, so this handler verifies it.
 *
 * Copies are store-and-forward: KRAM exempts the route (built-in
 * `KramPolicy` store-and-forward exemption) and the exchange store keys them by
 * SAID. Received copies are accepted automatically, with no approval step: a
 * copy that verifies on arrival is retained at once, and one that cannot yet
 * verify because local KEL, TEL, group or credential evidence is missing waits in a
 * dependency escrow (`Baser.rrpe`) that `processEscrows` retries, for at most
 * {@link ROOT_COPY_WAIT_MS}.
 */
import {
  type CesrFrame,
  concatBytes,
  Counter,
  Dater,
  Diger,
  Encrypter,
  essrChunks,
  Kinds,
  LabelDex,
  makeBlindUuid,
  type Matter,
  MtrDex,
  ParserError,
  Prefixer,
  Saider,
  Salter,
  type SerderACDC,
  type SerderKERI,
  Texter,
  unblindBlindState,
  unblindBoundState,
  type Verfer,
  Vrsn_2_0,
} from "cesr-ts";
import type { Operation } from "effection";
import type { ExchangeRouteHandler } from "../app/exchanges/exchanging.ts";
import type { Hab, Habery } from "../app/identity/habbing.ts";
import type { Manager } from "../app/identity/keeping.ts";
import {
  groupWitnesserSelection,
  isAcceptedGroupMember,
  isLocalGroupHab,
  localGroupMember,
} from "../app/multisig/group-members.ts";
import type { Notifier } from "../app/notifications/notifying.ts";
import type { ResultWatcher } from "../app/runtime/result-watcher.ts";
import type { WatchRule } from "../app/runtime/watch-rule.ts";
import type { ChangeSink, WaitResult } from "../app/runtime/workflow-contract.ts";
import { timestampDueMs } from "../core/due.ts";
import { ValidationError } from "../core/errors.ts";
import { Kever } from "../core/kel/kever.ts";
import { exchange } from "../core/protocol-eventing.ts";
import type { Baser } from "../db/basing.ts";
import { dgKey } from "../db/core/keys.ts";
import { hasNests, loadNests } from "../db/exchange/exchange-nests.ts";
import { makeNowIso8601 } from "../time/mod.ts";
import { type RegistryDisclosure, validateRip, validateUpdate, verifyRegistryAnchor, vetBlind } from "./regeventing.ts";
import type { Regery } from "./registraring.ts";
import { MemberKeyUnsupportedError, sealingKeys, takesSealedBox } from "./salt-sealing.ts";

/** A stored registry-root copy that can never be retained as received. */
export class RootRefused extends ValidationError {
  override readonly name: string = "RootRefused";
}

/** A stored registry-root copy whose root cannot yet be verified locally. */
export class RootUnverified extends ValidationError {
  override readonly name: string = "RootUnverified";
}

/** A registry-root copy whose authorization needs KEL, TEL or group state not yet local. */
export class RootDeferred extends RootUnverified {}

/** One escrowed copy awaiting automatic retention; `escrowed` is when it last entered escrow. */
export interface PendingRootCopy {
  said: string;
  sender: string;
  recipient: string;
  gid: string;
  registry: string;
  dt: string;
  escrowed: string;
}

/** Sealed-box plaintext field map. */
interface RootPlaintext {
  i: string;
  ri: string;
  gid: string;
  rd: string;
  s: string;
  e: string;
  td?: string;
}

/** How long a copy that cannot be judged yet is kept, since it entered the escrow. Its sender still owes it then. */
export const ROOT_COPY_WAIT_MS = 7 * 24 * 60 * 60 * 1000;

const PLAIN_REQUIRED = ["i", "ri", "gid", "rd", "s", "e"];
const PLAIN_ALLOWED = new Set([...PLAIN_REQUIRED, "td"]);

/** Parse a canonical primitive; malformed remote text is a ValidationError, never a parser crash. */
function canonical<T extends Matter>(value: unknown, ctor: new(args: { qb64: string }) => T): T {
  if (typeof value !== "string") throw new ValidationError("invalid registry root identity");
  try {
    const material = new ctor({ qb64: value });
    if (material.qb64 !== value) throw new ValidationError("invalid registry root identity");
    return material;
  } catch (error) {
    if (error instanceof ParserError || error instanceof RangeError || error instanceof TypeError) {
      throw new ValidationError("invalid registry root identity", { cause: error });
    }
    throw error;
  }
}

/** Latest member establishment whose first key is in `verfers`, as KERIpy `fetchLatestContribTo`. */
function contribution(
  db: Baser,
  member: string,
  verfers: readonly Verfer[],
): { sn: number; index: number; key: string } | null {
  const state = db.getKever(member);
  if (!state) return null;
  const keys = verfers.map(verfer => verfer.qb64);
  for (const [, sn, said] of db.kels.getOnItemBackIter(member, state.lastEst.s)) {
    if (db.kels.getLast(member, sn) !== said) continue;
    const event = db.getEvtSerder(member, said);
    if (!event?.estive) continue;
    const key = event.verfers[0]?.qb64 ?? "", index = keys.indexOf(key);
    if (index >= 0) return { sn, index, key };
  }
  return null;
}

/** Qualify one sealed box as a variable-size bytes Texter, as KERIpy `Texter(raw=...)`. */
function essrTexter(raw: Uint8Array): Texter {
  const rem = raw.length % 3;
  return new Texter({ code: rem === 0 ? LabelDex.Bytes_L0 : rem === 1 ? LabelDex.Bytes_L1 : LabelDex.Bytes_L2, raw });
}

/**
 * The sealed boxes of a copy: each payload fragment is one, unless the whole payload is a single box that came in
 * fragments.
 */
function sealedBoxes(essrs: readonly Texter[]): Uint8Array[] {
  const each = essrs.map(({ raw }) => raw);
  return each.length > 1 ? [...each, essrBytes(essrs)] : each;
}

/** Concatenate ordered ESSR fragments into the sealed payload bytes. */
function essrBytes(essrs: readonly Texter[] | null | undefined): Uint8Array {
  return concatBytes(...(essrs ?? []).map(texter => texter.raw));
}

/**
 * Return one signed v2 `/registry/root` ESSR exchange carrying `root`.
 *
 * The individual `hab` signs a bare `exn` (`x`/`p` empty) whose `a` is
 * `{essr, gid, rd}`: `essr` is the Blake3-256 digest of the payload, one
 * libsodium sealed box for each current Ed25519 key of `recipient`, in key order.
 * Each box is one ESSR Texter and holds the same JSON field map
 * `{i, ri, gid, rd, s, e[, td]}`: sender, recipient, holder AID, registry,
 * Salt128 root, one accepted BUP SAID and an optional ACDC SAID hint. A recipient
 * with one key so gets one box, as KERIpy makes it. Callers apply policy first.
 *
 * @throws MemberKeyUnsupportedError when nothing can be sealed to the recipient.
 */
export function rootExn(
  hab: Hab,
  recipient: string,
  gid: string,
  registry: string,
  root: Salter,
  { event, td }: { event: string; td?: string },
): Uint8Array {
  if (!hab.pre || hab.db.getHab(hab.pre)?.mid) {
    throw new ValidationError("registry root copies are signed by an individual habitat");
  }
  if (!(root instanceof Salter) || root.code !== MtrDex.Salt_128) {
    throw new ValidationError("registry root must be a Salt128 primitive");
  }
  const verfers = sealingKeys(hab.db, recipient);
  if (verfers.length === 0) throw new MemberKeyUnsupportedError(recipient, "notEd25519");
  const plain: RootPlaintext = { i: hab.pre, ri: recipient, gid, rd: registry, s: root.qb64, e: event };
  if (td) plain.td = td;
  const ser = new TextEncoder().encode(JSON.stringify(plain));
  const boxes = verfers.map(({ qb64 }) => new Encrypter({ verkey: qb64 }).encrypt({ ser }).raw);
  const sealed = concatBytes(...boxes);
  const digest = new Diger({ code: MtrDex.Blake3_256, raw: Diger.digest(sealed, MtrDex.Blake3_256) });
  const serder = exchange(RegistryRoot.Route, {
    sender: hab.pre,
    receiver: recipient,
    attributes: { essr: digest.qb64, gid, rd: registry },
    pvrsn: Vrsn_2_0,
    kind: Kinds.json,
  });
  const signed = hab.endorse(serder, { gvrsn: Vrsn_2_0, pipelined: false });
  const atc = concatBytes(signed.slice(serder.raw.length), ...essrChunks(boxes.map(essrTexter), { gvrsn: Vrsn_2_0 }));
  return concatBytes(serder.raw, Counter.enclose({ qb64: atc, code: "AttachmentGroup", version: Vrsn_2_0 }));
}

/**
 * Replicate held registry roots to individual members by ESSR `exn`.
 *
 * Local profile route `/registry/root`; see `rootExn` for the wire.
 * `createAgentRuntime` registers one instance on its Exchanger whenever a v2
 * registry is available (`runtime.registryRoot`), so every runtime that polls
 * the `credential` mailbox retains copies with no extra command. Authorization
 * uses the accepted KEL and TEL only:
 *
 * - recipient `ri`: a local individual habitat that is a current signing or
 *   rotation member of `gid` (or is `gid`, an individual holder) with a local
 *   group habitat for `gid`;
 * - sender `i`: an individual AID, other than the recipient, that is a
 *   historical signing member of `gid`, the registry issuer, or a historical
 *   signing member of the issuer group;
 * - registry `rd`: an accepted, issuer-anchored registry with a BUP head;
 * - `a.essr`: the Blake3-256 digest of the attached ESSR payload.
 *
 * `verify` refuses, so nothing persists, when the copy can never be retained
 * here: malformed exchange or identifiers, ESSR digest mismatch, `ri` not a
 * local individual habitat, `i == ri`, `gid` a local habitat that is not this
 * member's group, a recipient without an Ed25519 key, or a membership or
 * sender-authority failure against complete local state. A SAID already
 * stored is ignored while its root is retained or the copy is still escrowed,
 * so duplicate deliveries are idempotent; an identical resend of a stored copy
 * that is neither escrows it again.
 *
 * Acceptance is automatic. `handle` escrows the stored copy (exchange store plus
 * an `rrpe` entry) and immediately tries to retain it: full authorization,
 * decryption, plaintext binding and proof against the registry itself: the root
 * has to reproduce every blinded update anchored on it, for a credential held here
 * ({@link RegistryRoot.accept}). On success the root is retained and the
 * escrow entry removed; a newly retained root adds one informational Notifier
 * note. A copy not yet verifiable (missing registry TEL, sender, recipient or
 * holder key state, local group habitat, a credential of the registry or a locked
 * Keeper) stays escrowed and `processEscrows` retries it, which the Exchanger
 * drives from its own `processEscrows`, for {@link ROOT_COPY_WAIT_MS}. A copy refused on any attempt
 * (plaintext mismatch, undecryptable, membership lost, or a different root
 * already retained, which is never replaced) is dropped from escrow; the signed
 * exchange stays in `exns`. `receive` is a manual retry that can supply a BUP or
 * opening. `reconcile`, run on construction, adopts copies an Exchanger without
 * this handler stored earlier.
 *
 * TypeScript divergences: `verify` runs inside the Exchanger's synchronous LMDB
 * writer, so it only reads stores; `handle` escrows and attempts after commit.
 * A locked Keeper is a `RootUnverified` here (KERIpy raises `AuthError`), so it
 * keeps the copy escrowed rather than refusing it.
 */
export class RegistryRoot implements ExchangeRouteHandler {
  static readonly Route = "/registry/root";
  static readonly Note = "/exn/registry/root";
  static readonly States = ["issued", "revoked", "presented"] as const;
  readonly resource = RegistryRoot.Route;
  readonly protocolMajor = 2;
  readonly hby: Habery;
  readonly rgy: Regery;
  readonly notifier: Notifier | null;
  /** Told `{kind: "root", id: registry}` after a copy is retained, so an embedder that waited for the root can act. */
  readonly changes: ChangeSink | undefined;

  private readonly now: () => number;

  constructor(
    hby: Habery,
    rgy: Regery,
    notifier: Notifier | null = null,
    changes?: ChangeSink,
    now: () => number = Date.now,
  ) {
    if (rgy.hby !== hby) throw new ValidationError("registry root replication requires the Habery's registry owner");
    this.hby = hby;
    this.rgy = rgy;
    this.notifier = notifier;
    this.changes = changes;
    this.now = now;
    if (!hby.readonly) this.reconcile();
  }

  // policy

  /** True when `member` contributed to any accepted establishment of `group`. */
  private historical(member: string, group: string): boolean {
    const db = this.hby.db, gkever = db.getKever(group);
    if (!db.getKever(member) || !gkever) return false;
    for (const [, sn, said] of db.kels.getOnItemBackIter(group, gkever.sn)) {
      if (db.kels.getLast(group, sn) !== said) continue;
      const event = db.getEvtSerder(group, said);
      if (event?.estive && contribution(db, member, event.verfers)) return true;
    }
    return false;
  }

  /** True when `member`'s latest contributing key is in `group`'s current keys. */
  private current(member: string, group: string): boolean {
    const gkever = this.hby.db.getKever(group);
    return !!gkever && !!this.hby.db.getKever(member) && !!contribution(this.hby.db, member, gkever.verfers);
  }

  /** Return the accepted, issuer-anchored `rip`; RootDeferred when not yet accepted locally. */
  registry(registry: string): SerderACDC {
    const store = this.rgy.store, rip = store.seqEvent(registry, 0), head = store.headEvent(registry);
    const inception = rip && validateRip(rip);
    if (!rip || rip.said !== registry || inception?.kind !== "valid" || !head || head.ilk !== "bup") {
      throw new RootDeferred("registry is not yet accepted locally with a registry update");
    }
    const anchor = store.anchor(rip.said!);
    if (
      !verifyRegistryAnchor(inception.event, {
        db: this.hby.db,
        issuer: rip.issuer!,
        number: anchor?.[0],
        diger: anchor?.[1],
      })
    ) {
      throw new RootDeferred("registry is not yet anchored in the local issuer KEL");
    }
    return rip;
  }

  /** Raise ValidationError for malformed or self-addressed copy identities. */
  private static identities(sender: unknown, recipient: unknown, gid: unknown, registry: unknown): void {
    for (const aid of [sender, recipient, gid]) canonical(aid, Prefixer);
    canonical(registry, Saider);
    if (sender === recipient) throw new ValidationError("registry root sender and recipient must differ");
  }

  /**
   * Raise ValidationError unless this KEL/TEL state authorizes the copy.
   * RootDeferred (a RootUnverified) means only local state is missing: sender,
   * recipient or holder key state, or the registry TEL.
   */
  authorize(sender: string, recipient: string, gid: string, registry: string): SerderACDC {
    RegistryRoot.identities(sender, recipient, gid, registry);
    const db = this.hby.db;
    const missing = [sender, recipient, gid].filter((aid, index, all) => all.indexOf(aid) === index)
      .filter(aid => !db.getKever(aid));
    if (missing.length) throw new RootDeferred(`key state is not yet local for ${missing.join(", ")}`);
    if (sealingKeys(db, recipient).length === 0) throw new MemberKeyUnsupportedError(recipient, "notEd25519");
    const isMember = recipient === gid || this.current(recipient, gid) || isAcceptedGroupMember(db, gid, recipient);
    if (!isMember) {
      const isJoining = db.getHab(gid)?.mid === recipient && !this.historical(recipient, gid);
      if (isJoining) throw new RootDeferred("the holder rotation that adds the recipient is not yet accepted");
      throw new ValidationError("recipient is not a current member of the holder");
    }
    const rip = this.registry(registry), issuer = rip.issuer!;
    if (!(this.historical(sender, gid) || sender === issuer || this.historical(sender, issuer))) {
      throw new ValidationError("sender is not a historical holder member or registry issuer");
    }
    return rip;
  }

  /** Return `ghab`'s accepted `rotation` and the establishment before it; ValidationError otherwise. */
  private rotation(ghab: Hab, rotation: string): [SerderKERI, SerderKERI] {
    const db = this.hby.db, pre = ghab.pre;
    if (!pre || ghab.db !== db || !isLocalGroupHab(this.hby, ghab)) {
      throw new ValidationError("newcomers require a local group habitat");
    }
    const event = db.getEvtSerder(pre, rotation);
    if (!event || !["rot", "drt"].includes(event.ilk!) || db.kels.getLast(pre, event.sn!) !== rotation) {
      throw new ValidationError("newcomers require an accepted group rotation");
    }
    for (const [, sn, said] of db.kels.getOnItemBackIter(pre, event.sn! - 1)) {
      if (db.kels.getLast(pre, sn) !== said) continue;
      const candidate = db.getEvtSerder(pre, said);
      if (candidate?.estive) return [event, candidate];
    }
    throw new ValidationError("rotation has no accepted prior establishment");
  }

  /**
   * Return current signing member AIDs added by one accepted group rotation.
   *
   * Members, not keys, are compared: a continuing member usually rotates its
   * own key, so it contributes to both establishments. `rekeyed` also returns
   * continuing members whose contributing key changed, the recipients a
   * re-seal must reach under their new key. Candidates are the AIDs with
   * accepted key state in this Habery.
   */
  newcomers(ghab: Hab, rotation: string, { rekeyed = false }: { rekeyed?: boolean } = {}): string[] {
    const db = this.hby.db, pre = ghab.pre!, [event, prior] = this.rotation(ghab, rotation);
    const found: [number, string][] = [];
    for (const [keys] of db.states.getTopItemIter()) {
      const aid = keys.join(".");
      if (aid === pre || !db.getKever(aid)) continue;
      const added = contribution(db, aid, event.verfers), before = contribution(db, aid, prior.verfers);
      if (added && this.current(aid, pre) && (!before || rekeyed && before.key !== added.key)) {
        found.push([added.index, aid]);
      }
    }
    return found.sort((left, right) => left[0] - right[0]).map(([, aid]) => aid);
  }

  /**
   * Return the members `ghab`'s local member re-seals held roots to after `rotation`.
   *
   * Only a signer of the accepted rotation that held a key in the prior
   * establishment sends, and it sends to each current signing member that is
   * new in the rotation or whose contributing key changed (`newcomers` with
   * `rekeyed`). Every such signer sends: copies are idempotent, so no single
   * sender is elected. An empty list means nothing is owed.
   */
  resealed(ghab: Hab, rotation: string): string[] {
    const recipients = this.newcomers(ghab, rotation, { rekeyed: true });
    const db = this.hby.db, [event, prior] = this.rotation(ghab, rotation);
    const member = localGroupMember(this.hby, ghab.pre!).pre;
    const own = contribution(db, member, event.verfers);
    if (!own || !contribution(db, member, prior.verfers)) return [];
    const { indices } = Kever.verifyIndexedSignatures(
      event.raw,
      db.sigs.get(dgKey(ghab.pre!, rotation)),
      event.verfers,
    );
    if (!indices.includes(own.index)) return [];
    return recipients.filter(aid => aid !== member);
  }

  /** The current members of `gid` known to this Habery: the signing ones in key order, then those that only rotate. */
  members(gid: string): string[] {
    const db = this.hby.db, gkever = db.getKever(gid), signing: [number, string][] = [], rotating: string[] = [];
    if (!gkever) return [];
    for (const [keys] of db.states.getTopItemIter()) {
      const aid = keys.join(".");
      if (aid === gid) continue;
      const contributed = contribution(db, aid, gkever.verfers);
      if (contributed) signing.push([contributed.index, aid]);
      else if (isAcceptedGroupMember(db, gid, aid)) rotating.push(aid);
    }
    return [...signing.sort((left, right) => left[0] - right[0]).map(([, aid]) => aid), ...rotating.sort()];
  }

  /** SAID of the establishment event whose keys a copy for `member` is sealed to now, or null while its KEL is unknown. */
  sealedAt(member: string): string | null {
    return this.hby.db.getKever(member, { refresh: true })?.lastEst.d ?? null;
  }

  /**
   * The registries of `gid` whose root reached the local member as another member's copy. A pure read of the stored
   * exchanges: a root that is held and not among them was retained by this member's own work.
   */
  copied(gid: string): Set<string> {
    const member = this.hby.db.getHab(gid)?.mid;
    return member ? copiedRoots(this.hby, gid, member) : new Set();
  }

  /** Return the registry SAIDs with a root retained locally for `gid`. */
  held(gid: string): string[] {
    return this.hby.mgr.registriesWithRoot(gid);
  }

  /** True when `ghab`'s local member is the elected sender for `rotation`. */
  witnesser(ghab: Hab, rotation: string): boolean {
    const db = this.hby.db, event = ghab.pre ? db.getEvtSerder(ghab.pre, rotation) : null;
    if (!event) return false;
    const selection = groupWitnesserSelection(db, ghab.pre!, { sn: event.sn!, said: rotation });
    const member = db.getHab(ghab.pre!)?.mid;
    if (!selection || !member) return false;
    return contribution(db, member, selection.establishment.verfers)?.index === selection.index;
  }

  // sending

  /**
   * Return one authorized copy of a root held locally for `gid` or the issuer.
   *
   * `hab` is the local individual sender. `event` defaults to the registry's
   * accepted BUP head. `td` is the recipient's verification hint: omitted, it
   * is derived for this registry (`hint`); `""` sends none; any other value is
   * an override. Before sealing, a derived or override hint must let this
   * sender's own root reproduce the BUP `b` commitment, so a copy never carries
   * a hint that cannot verify it. `hinted` refuses with RootUnverified, instead
   * of sending a copy without a hint, when no local evidence yields one;
   * automatic sends set it.
   */
  prepare(
    hab: Hab,
    recipient: string,
    gid: string,
    registry: string,
    { event, td, hinted = false }: { event?: string; td?: string; hinted?: boolean } = {},
  ): Uint8Array {
    const rip = this.authorize(hab.pre!, recipient, gid, registry);
    let root: Salter | null = null;
    for (const holder of [gid, rip.issuer!]) {
      if (this.hby.habs.has(holder)) {
        root = this.hby.mgr.getRegistryRoot(holder, registry);
        if (root) break;
      }
    }
    if (!root) throw new ValidationError("no local root is held for this registry");
    const [bup, sn] = this.event(registry, event ?? this.rgy.store.headEvent(registry)!.said!, rip);
    const uuid = makeBlindUuid({ salt: root.qb64, sn }).qb64;
    let hint: string | undefined = td;
    if (hint === undefined) {
      hint = this.hint(gid, registry, uuid, bup) ?? undefined;
      if (hint === undefined && hinted) {
        throw new RootUnverified(
          `no held opening or stored Grant ACDC lets this root reproduce registry ${registry} update ${bup.said}; `
            + "send it with an ACDC hint",
        );
      }
    } else if (hint && !this.reproduces(bup.sad!.b as string, uuid, hint, gid)) {
      throw new ValidationError(
        `the local root does not reproduce registry ${registry} update ${bup.said} with ACDC hint ${hint}`,
      );
    }
    return rootExn(hab, recipient, gid, registry, root, { event: bup.said!, td: hint });
  }

  /**
   * Return the ACDC SAID by which `uuid` reproduces `bup`'s commitment, or null.
   *
   * Derived per registry, never shared across registries: the ACDC of the
   * BUP's locally held opening first, then each ACDC of `registry` nested in a
   * locally stored exchange. A candidate counts only when it reproduces the
   * commitment, which is the sender self-check.
   */
  hint(gid: string, registry: string, uuid: string, bup: SerderACDC): string | null {
    const held = this.rgy.store.publicOpening(bup.said!)?.td.nonce;
    const blid = bup.sad!.b as string;
    if (held && this.reproduces(blid, uuid, held, gid)) return held;
    for (const td of this.acdcs(registry)) {
      if (this.reproduces(blid, uuid, td, gid)) return td;
    }
    return null;
  }

  /**
   * Yield SAIDs of ACDCs in `registry` nested in any locally stored exchange.
   *
   * A custodian finds them in its own `/ipex/grant`; a member holding only a
   * received copy finds them nested in the `/multisig/exn` proposal it signed.
   * Nests are walked recursively, so the wrapper depth does not matter, and no
   * index table is needed. An exchange whose stored nests no longer decode is
   * skipped: hint search is advisory and the self-check still guards the copy.
   */
  private *acdcs(registry: string): Generator<string> {
    const db = this.hby.db;
    for (const [keys] of db.exns.getTopItemIter()) {
      const said = keys.join(".");
      if (!hasNests(db, said)) continue;
      let nests: CesrFrame[];
      try {
        nests = loadNests(db, said);
      } catch (error) {
        if (error instanceof ParserError || error instanceof ValidationError) continue;
        throw error;
      }
      yield* RegistryRoot.nested(nests, registry);
    }
  }

  /** Depth-first SAIDs of nested bodies whose `rd` is `registry`. */
  private static *nested(nests: readonly CesrFrame[], registry: string): Generator<string> {
    for (const nest of nests) {
      if (nest.body.ked?.rd === registry && nest.body.said) yield nest.body.said;
      yield* RegistryRoot.nested(nest.nests ?? [], registry);
    }
  }

  // receiving

  /** Recheck exact accepted BUP membership and issuer anchoring; return the BUP and its ordinal. */
  private event(registry: string, said: string, rip?: SerderACDC): [SerderACDC, bigint] {
    const store = this.rgy.store, body = store.event(said);
    const update = body && validateUpdate(body, registry);
    if (
      !body || body.said !== said || update?.kind !== "valid" || update.event.sn > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw new RootUnverified("root verification requires an accepted registry BUP");
    }
    if (store.seqSaider(registry, Number(update.event.sn))?.qb64 !== said) {
      throw new RootUnverified("root verification BUP is not accepted");
    }
    const inception = rip ?? store.seqEvent(registry, 0), anchor = store.anchor(said);
    if (
      !inception || !verifyRegistryAnchor(update.event, {
        db: this.hby.db,
        issuer: inception.issuer!,
        number: anchor?.[0],
        diger: anchor?.[1],
      })
    ) {
      throw new RootUnverified("root verification BUP lacks accepted issuer anchoring");
    }
    return [body, update.event.sn];
  }

  /**
   * Check the outer exchange and authorize it; return [recipient hab, gid, rd].
   * Raises ValidationError for a copy that can never be retained here and
   * RootDeferred when only local KEL, TEL or group state is missing.
   */
  private scope(serder: SerderKERI, essr: Uint8Array): [Hab, string, string] {
    const sad = serder.sad ?? {}, data = sad.a;
    if (
      serder.pvrsn.major !== 2 || serder.pvrsn.minor !== 0 || serder.ilk !== "exn" || sad.r !== RegistryRoot.Route
      || sad.x || sad.p || (sad.q && (typeof sad.q !== "object" || Object.keys(sad.q).length))
      || !data || typeof data !== "object" || Array.isArray(data)
      || Object.keys(data).sort().join() !== "essr,gid,rd"
      || Object.values(data).some(value => typeof value !== "string")
    ) {
      throw new ValidationError("invalid registry root exchange");
    }
    const { essr: commitment, gid, rd: registry } = data as Record<string, string>;
    const recipient = sad.ri;
    const hab = typeof recipient === "string" ? this.hby.habs.get(recipient) : undefined;
    if (!hab || isLocalGroupHab(this.hby, hab)) {
      throw new ValidationError("registry root recipient is not a local individual habitat");
    }
    const holder = this.hby.habs.get(gid);
    if (gid !== recipient && holder && this.hby.db.getHab(gid)?.mid !== recipient) {
      throw new ValidationError("registry root holder is not this member's local group");
    }
    if (!essr.length) throw new ValidationError("registry root exchange requires an ESSR payload");
    if (!RegistryRoot.essrMatches(commitment, essr)) {
      throw new ValidationError("ESSR payload does not match its digest");
    }
    if (gid !== recipient && !holder) {
      RegistryRoot.identities(serder.pre, recipient, gid, registry);
      throw new RootDeferred("the holder group habitat is not yet local");
    }
    this.authorize(serder.pre!, recipient as string, gid, registry);
    return [hab, gid, registry];
  }

  /** True when `commitment` is the canonical Blake3-256 digest of the sealed box. */
  static essrMatches(commitment: string, essr: Uint8Array): boolean {
    let digest: Diger;
    try {
      digest = canonical(commitment, Diger);
    } catch (error) {
      if (error instanceof ValidationError) return false;
      throw error;
    }
    return digest.code === MtrDex.Blake3_256 && digest.verify(essr);
  }

  /**
   * Store authorized or deferred copies once; refuse the rest; never decrypt here.
   *
   * A stored SAID is ignored while it is escrowed or its holder already retains
   * a root for that registry. Otherwise an identical resend falls through and
   * `handle` escrows it again.
   */
  verify(args: { serder: SerderKERI; essrs?: readonly Texter[] }): boolean {
    const said = args.serder.said!;
    if (this.hby.db.exns.get([said]) && (this.hby.db.rrpe.get([said]) || this.retains(args.serder))) return false;
    try {
      this.scope(args.serder, essrBytes(args.essrs));
    } catch (error) {
      if (error instanceof RootDeferred) return true;
      if (error instanceof ValidationError) return false;
      throw error;
    }
    return true;
  }

  /** True when the copy's holder already retains a root for its registry; never decrypts. */
  private retains(serder: SerderKERI): boolean {
    const data = serder.sad?.a;
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    const { gid, rd } = data as Record<string, unknown>;
    return typeof gid === "string" && typeof rd === "string" && this.hby.mgr.hasRegistryRoot(gid, rd);
  }

  /** Escrow the stored copy and retain its root now when it verifies. */
  handle(args: { serder: SerderKERI; essrs?: readonly Texter[] }): void {
    const said = args.serder.said!;
    this.hby.db.rrpe.put([said], new Dater({ dts: makeNowIso8601(new Date(this.now())) }));
    this.attempt(said);
  }

  private stored(said: string): [SerderKERI, Texter[]] {
    const serder = this.hby.db.exns.get([said]);
    if (!serder || serder.route !== RegistryRoot.Route) throw new ValidationError("no stored registry root copy");
    return [serder, this.hby.db.getEssrs(said) ?? []];
  }

  /** Return [gid, rd, root, plaintext] after decrypting and binding the box. */
  private open(serder: SerderKERI, essrs: readonly Texter[]): [string, string, Salter, RootPlaintext] {
    const [hab, gid, registry] = this.scope(serder, essrBytes(essrs));
    try {
      hab.mgr.requireRegistryRootAccess();
    } catch (error) {
      if (error instanceof ValidationError) throw new RootUnverified(error.message, { cause: error });
      throw error;
    }
    const plain = this.unsealed(hab, essrs);
    const fields = plain && typeof plain === "object" && !Array.isArray(plain)
      ? plain as Record<string, unknown>
      : null;
    if (
      !fields || PLAIN_REQUIRED.some(key => !(key in fields))
      || Object.keys(fields).some(key => !PLAIN_ALLOWED.has(key))
      || Object.values(fields).some(value => typeof value !== "string")
      || fields.i !== serder.pre || fields.ri !== hab.pre || fields.gid !== gid || fields.rd !== registry
    ) {
      throw new RootRefused("registry root plaintext does not match its exchange");
    }
    let root: Salter;
    try {
      root = canonical(fields.s, Salter);
    } catch {
      throw new RootRefused("registry root is not a canonical Salt128");
    }
    if (root.code !== MtrDex.Salt_128) throw new RootRefused("registry root is not a canonical Salt128");
    return [gid, registry, root, fields as unknown as RootPlaintext];
  }

  /** What a copy's boxes hold, under any current key of the recipient; the key at index 0 is tried first. */
  private unsealed(hab: Hab, essrs: readonly Texter[]): unknown {
    const current = hab.kever!.verfers.filter(takesSealedBox);
    const usable = current.filter(({ qb64 }) => hab.mgr.canOpen(qb64));
    for (const verfer of usable) {
      for (const box of sealedBoxes(essrs)) {
        const plain = hab.mgr.open(box, verfer);
        if (plain) return parsedPlaintext(plain);
      }
    }
    // Without a key's signer the copy stays pending until the host holds it.
    if (usable.length < current.length) {
      throw new RootUnverified("the recipient's signer is not held; the copy stays pending until it is");
    }
    throw new RootRefused("registry root cannot be decrypted with a current recipient key; resend needed");
  }

  /**
   * Refuse a root that does not account for every update anchored on the registry.
   *
   * No proposal comes with a copy, so the registry is the proof. The root reproduces the update a copy names, and each
   * other one unless that was opened here under a blind of another making (a public one). The credentials are those held
   * here, with the ones the copy or its reader names: naming one steers nothing, because the update commits to it.
   *
   * @throws RootUnverified for an update that nothing here explains; the credential it is about may still arrive.
   */
  private requireWholeRegistry(copy: OpenedCopy, named: SerderACDC, credentials: ReadonlySet<string>): void {
    const { gid, registry, root } = copy,
      { store } = this.rgy,
      last = Number(BigInt(`0x${store.headEvent(registry)!.sad!.n}`));
    for (let ordinal = 1; ordinal <= last; ordinal++) {
      const update = store.seqEvent(registry, ordinal);
      if (update?.ilk !== "bup") continue;
      const [bup, sn] = this.event(registry, update.said!), blid = bup.sad!.b as string;
      const uuid = makeBlindUuid({ salt: root.qb64, sn }).qb64;
      const isReproduced = [...credentials].some((credential) => this.reproduces(blid, uuid, credential, gid));
      if (isReproduced) continue;
      const published = store.publicOpening(bup.said!);
      const isOpenedOtherwise = published !== null && published.u.qb64 !== uuid && vetBlind(published, blid);
      if (!isOpenedOtherwise || bup.said === named.said) {
        throw new RootUnverified(`root does not reproduce registry update ${bup.said} for a credential held here`);
      }
    }
  }

  /**
   * Verify one stored copy and retain its root; return true when newly retained.
   *
   * Throws RootUnverified (or its RootDeferred) while the copy may still verify
   * later, and RootRefused or another ValidationError when it never can be
   * retained here.
   */
  private accept(said: string, { event, opening }: { event?: string; opening?: RegistryDisclosure } = {}): boolean {
    const [serder, essrs] = this.stored(said);
    let opened: [string, string, Salter, RootPlaintext];
    try {
      opened = this.open(serder, essrs);
    } catch (error) {
      if (error instanceof RootDeferred) {
        throw new RootDeferred(
          `registry root copy is not yet verifiable: ${error.message}; it stays pending until that state is local`,
        );
      }
      throw error;
    }
    const [gid, registry, root, plain] = opened;
    // A retained root is immutable, so a copy carrying a different root can
    // never be retained here: refuse it before awaiting verification evidence.
    const retained = this.hby.mgr.getRegistryRoot(gid, registry);
    if (retained && retained.qb64 !== root.qb64) {
      throw new RootRefused("a different root is already retained for this holder and registry");
    }
    const [bup] = this.event(registry, event ?? plain.e);
    if (opening && !vetBlind(opening, bup.sad!.b as string)) {
      throw new ValidationError("held opening does not match the registry commitment");
    }
    const published = this.rgy.store.publicOpening(bup.said!);
    const named = [plain.td, opening?.td.nonce, published?.td.nonce].filter((acdc) => acdc !== undefined);
    // The empty one stands for an update that names no credential.
    const credentials = new Set(["", ...named, ...this.acdcs(registry)]);
    this.requireWholeRegistry({ gid, registry, root }, bup, credentials);
    const added = this.hby.mgr.putRegistryRoot(gid, registry, root);
    this.hby.db.rrpe.rem([said]);
    if (added && this.notifier) {
      this.notifier.add({
        r: RegistryRoot.Note,
        d: said,
        i: serder.pre!,
        ri: serder.sad!.ri as string,
        gid,
        rd: registry,
      });
    }
    if (added) this.changes?.push({ kind: "root", id: registry });
    return added;
  }

  /** Whether a copy has waited its whole time in the escrow. */
  private hasWaited(said: string): boolean {
    const since = timestampDueMs(this.hby.db.rrpe.get([said])?.dts);
    return since !== null && this.now() >= since + ROOT_COPY_WAIT_MS;
  }

  /** Try one escrowed copy: true retained, null still pending, false dropped. */
  private attempt(said: string): boolean | null {
    try {
      this.accept(said);
    } catch (error) {
      const isKept = error instanceof RootUnverified && !this.hasWaited(said);
      if (isKept) return null;
      if (error instanceof ValidationError) {
        this.hby.db.rrpe.rem([said]);
        return false;
      }
      throw error;
    }
    return true;
  }

  /**
   * Retry every escrowed copy; drop refused ones. The Exchanger
   * calls this from its own `processEscrows` when this handler is registered,
   * so ordinary escrow loops drive it.
   */
  processEscrows(): void {
    for (const [keys] of [...this.hby.db.rrpe.getTopItemIter()]) this.attempt(keys.join("."));
  }

  /**
   * Adopt stored copies that never reached this handler's escrow.
   *
   * An Exchanger without this route registered still authenticates and stores
   * a `/registry/root` copy in `exns` and `essrs`, but nothing escrows or
   * retries it. Scan the ESSR-bearing exchanges for stored copies addressed to
   * a local individual habitat that are neither escrowed nor already retained
   * for their `(gid, rd)`, escrow each and attempt it like a fresh arrival.
   * Every attempt re-runs full authorization against current local state; a
   * locked or unencrypted Keeper leaves the copy escrowed. Its wait counts from
   * the copy's own date, so one dropped after its wait is judged once more by
   * each start and does not wait again. Returns the SAIDs newly escrowed.
   */
  reconcile(): string[] {
    const db = this.hby.db, adopted: string[] = [];
    const saids = new Set([...db.essrs.getTopItemIter()].map(([keys]) => keys.join(".")));
    for (const said of saids) {
      const serder = db.exns.get([said]);
      if (serder?.route !== RegistryRoot.Route || db.rrpe.get([said]) || this.retains(serder)) continue;
      const recipient = serder.sad?.ri;
      const hab = typeof recipient === "string" ? this.hby.habs.get(recipient) : undefined;
      if (!hab || isLocalGroupHab(this.hby, hab)) continue;
      const sentAt = Math.min(timestampDueMs(serder.stamp) ?? this.now(), this.now());
      db.rrpe.put([said], new Dater({ dts: makeNowIso8601(new Date(sentAt)) }));
      adopted.push(said);
      this.attempt(said);
    }
    return adopted;
  }

  /**
   * Manually retry one stored copy with an optional BUP and held opening.
   *
   * Retention is automatic; use this only to supply evidence the copy lacks:
   * `event` overrides the sender's BUP hint and `opening` is a held opening for
   * that BUP. Without one, a held public opening in the registry store is used,
   * else the BUP `b` commitment is reproduced from `(uuid, td, ts)` using the
   * sender's `td` hint. Returns true on retention. RootRefused marks a copy that
   * can never be retained and drops it from escrow; RootUnverified leaves it as
   * it was; its RootDeferred subclass names the local state still missing.
   */
  receive(said: string, { event, opening }: { event?: string; opening?: RegistryDisclosure } = {}): boolean {
    try {
      this.accept(said, { event, opening });
    } catch (error) {
      if (error instanceof ValidationError && !(error instanceof RootUnverified)) this.hby.db.rrpe.rem([said]);
      throw error;
    }
    return true;
  }

  private reproduces(blid: string, uuid: string, td: string, gid: string): boolean {
    const states = [...RegistryRoot.States];
    if (unblindBlindState({ said: blid, uuid, acdc: td, states })) return true;
    const db = this.hby.db, kever = db.getKever(gid), bounds: [number, string][] = [];
    for (let sn = 0; kever && sn <= kever.sn; sn++) {
      const dig = db.kels.getLast(gid, sn);
      if (dig) bounds.push([sn, dig]);
    }
    return unblindBoundState({ said: blid, uuid, acdc: td, states, bounds }) !== null;
  }

  /** List escrowed copies awaiting automatic retention, without decrypting. */
  pending(): PendingRootCopy[] {
    const items: PendingRootCopy[] = [];
    for (const [keys, escrowed] of this.hby.db.rrpe.getTopItemIter()) {
      const said = keys.join("."), serder = this.hby.db.exns.get([said]);
      if (!serder) continue;
      const data = (serder.sad?.a ?? {}) as Record<string, string>;
      items.push({
        said,
        sender: serder.pre!,
        recipient: serder.sad?.ri as string,
        gid: data.gid,
        registry: data.rd,
        dt: serder.sad?.dt as string,
        escrowed: escrowed.dts,
      });
    }
    return items;
  }
}

/** A copy's own claim, before it is checked. */
interface OpenedCopy {
  gid: string;
  registry: string;
  root: Salter;
}

/** The JSON a box held; anything else reads as no field map and is refused as unbound. */
function parsedPlaintext(plain: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(plain));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** The registries whose root `member` of `group` was sent in a `/registry/root` copy; reads the stored exchanges. */
export function copiedRoots(hby: Habery, group: string, member: string): Set<string> {
  const registries = new Set<string>();
  for (const [, copy] of hby.db.exns.getTopItemIter()) {
    if (copy.route !== RegistryRoot.Route || copy.pre === member || copy.sad?.ri !== member) continue;
    const data = copy.sad?.a as { gid?: string; rd?: string } | undefined;
    if (data?.gid === group && typeof data.rd === "string") registries.add(data.rd);
  }
  return registries;
}

/** The one thing a wait for a registry root reads from a keystore's `Manager`. */
export type RegistryRootReader = Pick<Manager, "hasRegistryRoot">;

/** Wait until this keystore retains the root of one registry for `holder`. */
export interface RegistryRootWatch {
  readonly kind: "registryRoot";
  readonly mgr: RegistryRootReader;
  readonly holder: string;
  readonly registry: string;
}

/** The status is whether the root is retained. */
export const REGISTRY_ROOT_WATCH: WatchRule<RegistryRootWatch, boolean> = {
  wakes: {
    registryRoot: (fact, watch) => fact.aid === watch.holder,
  },
  key: ({ registry }) => registry,
  read({ mgr, holder, registry }) {
    const status = mgr.hasRegistryRoot(holder, registry);
    return { status, isReached: status };
  },
};

/** Collaborators of {@link waitForRegistryRoot}; a `Habery` is one. */
export interface RegistryRootWaitDeps {
  readonly mgr: RegistryRootReader;
}

/** Wait choices of {@link waitForRegistryRoot}. */
export interface RegistryRootWaitOptions {
  /** Wall-clock budget. */
  timeoutMs: number;
}

/** Observe until the root of `registry` is retained for `holder`, or the budget expires. Starts no worker. */
export function* waitForRegistryRoot(
  results: ResultWatcher,
  { mgr }: RegistryRootWaitDeps,
  holder: string,
  registry: string,
  { timeoutMs }: RegistryRootWaitOptions,
): Operation<WaitResult<boolean>> {
  return yield* results.wait({ kind: "registryRoot", mgr, holder, registry }, timeoutMs);
}
