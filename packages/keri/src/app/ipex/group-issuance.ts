/**
 * Blind sharing where the issuer or the holder is a local group.
 *
 * A group runs the same DH round as an individual, in the same live table (`issuance.ts`). This module holds what a
 * group adds: the consent calls, how the members sign the one query or reply of their group, and how they sign the
 * registry update that the round leads to.
 *
 * Consent is one call for each member, and nothing else is asked of a person:
 *
 * | who                          | call                                 | what it signs                                         |
 * | ---------------------------- | ------------------------------------ | ----------------------------------------------------- |
 * | issuer member that proposes  | {@link proposeGroupIssuance}         | its part of a fresh Grant                             |
 * | every other issuer member    | {@link approveGroupIssuance}         | its part of that Grant                                |
 * | holder member                | {@link approveGroupIssuanceExchange} | nothing yet                                           |
 *
 * What follows from a consent, in `processOnce`:
 *
 * - **Issuer group.** The member that proposed the Grant is its custodian: it alone makes keys. When the Grant has the
 *   group's threshold it makes the query, and the members sign it. Only then do the Grant and the query go out, so that
 *   the peer's time starts when the query is ready. From the reply the custodian makes the registry update, and proposes
 *   it with the salt sealed to every member. A member signs it once it read in it what the group approved
 *   ({@link signUpdate}).
 * - **Holder group.** Nobody is chosen. A member that holds the issuer's query and saw no reply to it makes one, and sends
 *   the salts it derived with it. Every member signs each reply it sees. More than one may go out: the issuer takes the
 *   first, and its update shows whose salt is right.
 *
 * Where a member's part is stored, and what a restart does:
 *
 * | stored last                              | after a restart                                                          |
 * | ---------------------------------------- | ------------------------------------------------------------------------ |
 * | consent, before the group's threshold    | its signature on the Grant goes to the members again                     |
 * | the Grant has the threshold              | custodian: the query is made. Others: they wait for it                   |
 * | custodian: its key or its query's body   | the same body goes to the members again                                  |
 * | custodian: the signed query              | Grant and query go out again, the same bytes                             |
 * | custodian: the reply, its salt, its root | the update is made                                                       |
 * | custodian: the staged update             | the same update is proposed again, sealed to the members' present keys   |
 * | issuer member: the root of the update    | the update's proposal is read and signed again                           |
 * | holder: candidates, a signed reply       | what it signed goes to the members again, and the group's reply out again |
 *
 * A member that did not consent signs nothing. It accepts the Grant once it can read the update: from the root another
 * member sent it (`/registry/root`), or from a member's public proof (`/multisig/ipex-proof`).
 */
import {
  bytesEqual,
  type CesrFrame,
  collectPayload,
  concatBytes,
  Counter,
  framePayload,
  parseBytes,
  SerderACDC,
  SerderKERI,
  Vrsn_2_0,
} from "cesr-ts";
import { call, type Operation } from "npm:effection@^3.6.0";
import { MAX_GROUP_BODIES } from "../../acdc/dhke-rounds.ts";
import { DHKE_ROUTE, dhkeParameters, sentKeys } from "../../acdc/dhke-wire.ts";
import type { Dhke } from "../../acdc/dhking.ts";
import { QueryRepeats } from "../../acdc/query-resend.ts";
import { vet } from "../../acdc/regeventing.ts";
import { openSalts, sealSalts } from "../../acdc/salt-sealing.ts";
import { ValidationError } from "../../core/errors.ts";
import { Kever } from "../../core/kel/kever.ts";
import { multiKeyQueryWindow } from "../../core/mailbox/kram-policy.ts";
import type { PacketBatch } from "../../core/packets.ts";
import { messagize } from "../../core/protocol-serialization.ts";
import type { DhkeRoundRecord, GroupBodyShape } from "../../core/records.ts";
import { loadNests } from "../../db/exchange/exchange-nests.ts";
import { makeNowIso8601, timestampMicros } from "../../time/mod.ts";
import { type RegistryEventRef, registryEventRef, registryEventStatus } from "../credentials/registry-settling.ts";
import type { ExchangeInput, Exchanger } from "../exchanges/exchanging.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import {
  type BlindUpdateReason,
  BlindUpdateRefused,
  readBlindUpdate,
  requireSaltSharing,
} from "../multisig/blind-approval.ts";
import type { CounselInputs } from "../multisig/counseling.ts";
import {
  type DhkeContribution,
  frameWire,
  pooledMessage,
  storedDhkeContribution,
  wrapForGroup,
} from "../multisig/dhke-wrappers.ts";
import {
  groupMemberHasKey,
  groupSigningMembers,
  isLocalGroupHab,
  localGroupMember,
} from "../multisig/group-members.ts";
import {
  acdcV2RegistryProposal,
  MULTISIG_BUP_ROUTE,
  MULTISIG_EXN_ROUTE,
  MULTISIG_IPEX_PROOF_ROUTE,
  MULTISIG_QRY_ROUTE,
  MULTISIG_RPY_ROUTE,
  type MultisigChildRoute,
  type RegistryProposal,
} from "../multisig/grouping.ts";
import { remoteGroupMembers } from "../multisig/multisig-messaging.ts";
import { approveRegistryV2Proposal, signedInstead } from "../multisig/multisig-workflows.ts";
import { proposeRegistryEvent, type RegistryProposeDeps } from "../multisig/proposing.ts";
import { storedWrappers, type WrapperLook } from "../multisig/stored-wrappers.ts";
import { envelopeFromFrame } from "../protocol/parsering.ts";
import { MemberOutboxes } from "../runtime/delivery-outbox.ts";
import { GROUP_ANCHOR_REFUSAL } from "./ipex-admitting.ts";
import { isAnchorRequired } from "./ipex-building.ts";
import { exchangeWire, type IssuanceGrantOptions } from "./ipex-discloser.ts";
import { acceptedRegistryEvidence, isIssuanceOrigin } from "./ipex-node-authentication.ts";
import {
  type GrantDraft,
  type GrantParty,
  type IssuanceBegun,
  type IssuanceDeps,
  type IssuanceOperations,
  type LiveIssuance,
  partyComplete,
} from "./issuance.ts";

/** Collaborators only a group needs; an owner without them issues as an individual alone. */
export interface GroupIssuanceDeps {
  /** Collaborators of a registry update's proposal and approval. */
  readonly registry: RegistryProposeDeps;
}

/** A prepared Grant and the proposal the other issuer members consent to. */
export interface PreparedGroupGrant {
  grant: string;
  proposal: Uint8Array;
}

/** Choices of an issuer member's consent to a Grant. */
export interface GroupConsentOptions {
  /** Witness codes and counseling choices for the registry update's anchor; the CLI passes `fallbackAfterMs: 0`. */
  anchor?: CounselInputs;
}

/** Choices of an issuer member's approval of a stored or supplied Grant proposal. */
export interface GroupApprovalOptions extends GroupConsentOptions {
  /** The proposal as bytes; omitted: the stored proposal wrapper. */
  proposal?: Uint8Array;
}

/** A stored Grant proposal a member may consent to. */
export interface GroupIssuanceProposal {
  /** SAID of the Grant to pass to {@link approveGroupIssuance}. */
  grant: string;
  /** SAID of the `/multisig/exn` wrapper that carries it. */
  wrapper: string;
  /** The group that issues. */
  group: string;
  /** AID of the member that proposed it, which exchanges the keys for the group. */
  proposer: string;
  recipient: string;
  /** True once this member's runtime holds the accepted Grant, so nothing is left to consent to. */
  complete: boolean;
}

/** The first gap after which a member tells its group again what it told it; it doubles up to an hour. */
export const GROUP_RETELL_MS = 60_000;

/** What a member could not do in a round that goes on, because its group may do it without that member. */
export interface IssuanceNotice {
  /** `saltUnopenable` in a holder group: a reply was signed, and its salt will come from another member later. */
  reason: NoticeReason;
  registry: string;
}

/**
 * Why a member signed no registry update of its group.
 *
 * - `anchorMismatch`: the anchoring event does more than seal the update, or changes the group's keys
 * - `anchorConflict`: the member accepted or signed another group event at the anchor's sequence number. The custodian
 *   anchors the same update again at the next one, once it has that event
 * - the others: {@link BlindUpdateReason}
 */
export type NoticeReason = BlindUpdateReason | "anchorMismatch" | "anchorConflict";

/** What one live operation of a group's member remembers; a new process reads all of it again from the stores. */
export class GroupPart {
  /** What the members signed of this round's query or replies, by the SAID of its wrapper. */
  readonly contributions = new Map<string, DhkeContribution>();
  /** The proposals of the round's registry update, by SAID, that were not looked at yet. */
  readonly updates = new Map<string, SerderKERI>();
  /** What this member owes the others. */
  readonly outboxes = new MemberOutboxes();
  /** Whether the stored wrappers were read. */
  isRead = false;
  /** Whether this member's signature on the Grant was sent in this process. */
  isAnnounced = false;
  /** The signatures on queries and replies that were sent in this process, by body and the group's keys. */
  readonly told = new Set<string>();
  /** The wrappers whose salts were tried, by SAID. */
  readonly opened = new Set<string>();
  /** Whether the group's Grant, with its threshold, was sent to the members in this process. */
  isGrantShared = false;
  /** When the custodian makes its query anew for want of signatures (epoch ms). */
  renewAt: number | null = null;
  /** The custodian's proposed update. */
  registryUpdate: RegistryEventRef | null = null;
  /** The members' keys the last proposal of the update was sealed to. */
  sealedTo: string | null = null;
  notice: IssuanceNotice | null = null;
  /** When this member tells the others again what it told them: one may have lost it, and nobody can see that. */
  private readonly retells = new QueryRepeats(GROUP_RETELL_MS);

  /** @param anchor Witness codes and counseling choices for the update's anchor; a restart loses them. */
  constructor(readonly anchor?: CounselInputs) {}

  /** When {@link retell} is due (epoch ms). */
  get retellAt(): number {
    return this.retells.nextAt;
  }

  /** Forget what the members were told, when it is due, so that the steps tell it again: the same bodies, newly wrapped. */
  retell(now: number): void {
    if (now < this.retells.nextAt) return;
    this.retells.sent(now);
    this.isAnnounced = this.isGrantShared = false;
    this.told.clear();
    this.sealedTo = null;
    this.outboxes.clear();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Consent

/** The local group `pre` names. */
function localGroup(deps: IssuanceDeps, pre: unknown): Hab {
  if (!deps.group) throw new ValidationError("This issuance owner was composed without group collaborators");
  const group = typeof pre === "string" ? deps.hby.habs.get(pre) : undefined;
  if (!group || !isLocalGroupHab(deps.hby, group)) {
    throw new ValidationError("The Grant is not sent or received by a local group identifier");
  }
  return group;
}

/** The time as a wrapper's date. */
function stampOf({ clock }: IssuanceDeps): string {
  return makeNowIso8601(new Date(clock.now()));
}

/**
 * Prepare a fresh Grant of a group with this member's signature, and return the proposal the other members consent to.
 * It is filed here; nothing is sent and no exchange of keys is agreed to. The group is the one that owns the credential's
 * registry, and this member becomes the one that exchanges the keys for it.
 *
 * @throws GroupRoundOpenError while this member has an open round of the group with another custodian,
 * MemberKeyUnsupportedError when a member's keys could not take the registry's salt, and ValidationError for a
 * credential or registry no fresh Grant can be made for.
 */
export function* prepareGroupIssuance(ops: IssuanceOperations, draft: GrantDraft): Operation<PreparedGroupGrant> {
  const { deps, discloser } = ops, { credential, options } = draft;
  const owner = credential.regid ? deps.rgy.regs.get(credential.regid)?.hab : undefined;
  if (!owner) throw new ValidationError("Fresh issuance requires the issuing group's managed local registry");
  const group = localGroup(deps, owner.pre), member = localGroupMember(deps.hby, group.pre!);
  if (options.anchor) throw new ValidationError("A group issues only Grants without an anchor");
  deps.dhkes.dhke(group).requireNoOtherCustodian(member.pre!);
  requireSaltSharing(deps.hby, member, group.pre!);
  const prepared = yield* discloser.prepareIssuanceGrantBody(group.pre!, credential, options);
  const [child] = parseBytes(exchangeWire(group, prepared.exn, prepared.nests));
  const proposal = yield* wrapForGroup(member, group, { route: MULTISIG_EXN_ROUTE, child, stamp: stampOf(deps) });
  yield* fileGrant(deps.exc, child);
  yield* deps.reactor.processBytes(concatBytes(discloser.proofSupport(prepared.raw, group), proposal), { local: true });
  return { grant: prepared.exn.said!, proposal };
}

/** Take a Grant into this member's exchange store, where the signatures of the others join it. */
function* fileGrant(exc: Exchanger, child: CesrFrame): Operation<void> {
  const proof = envelopeFromFrame(child);
  yield* exc.processEvent({
    serder: child.body as SerderKERI,
    tsgs: proof.tsgs,
    lsgs: proof.ssgs,
    cigars: proof.cigars,
    nests: child.nests,
    gvrsn: Vrsn_2_0,
  });
}

/**
 * Take in again, from its stored proposal, each Grant a member consented to and that is not in the exchange store: the
 * process ended between the consent and this member's signature.
 */
export function* restoreGrants(ops: IssuanceOperations): Operation<void> {
  const { hby, exc } = ops.deps;
  for (const { row } of [...ops.rounds.entries()]) {
    const { phase, outcome, grant } = row, isUnsigned = phase === "sign" && outcome === undefined;
    const isStored = hby.db.epse.get([grant!]) !== null || exc.complete(grant!);
    if (!isUnsigned || isStored) continue;
    const proposal = proposalOf(hby, grantCopies(hby, grant!));
    if (proposal) yield* fileGrant(exc, proposal.copy.child);
  }
}

/** A `/multisig/exn` wrapper of a group's fresh Grant. */
interface GrantWrapper {
  wrapper: SerderKERI;
  child: CesrFrame;
  grant: SerderKERI;
}

/** What `wrapper` proposes, if it is a fresh Grant of a local group from one of its members; else null. */
function grantWrapper(hby: Habery, wrapper: SerderKERI): GrantWrapper | null {
  if (wrapper.route !== MULTISIG_EXN_ROUTE || wrapper.pvrsn.major !== 2) return null;
  const [child] = loadNests(hby.db, wrapper.said!), grant = child?.body;
  const isGrant = grant instanceof SerderKERI && grant.route === "/ipex/grant" && typeof grant.sad?.ri === "string";
  if (!isGrant || !isIssuanceOrigin(grant.pre!, child.nests?.[0])) return null;
  const group = hby.habs.get(grant.pre!);
  if (!group || !isLocalGroupHab(hby, group)) return null;
  const isFromMember = groupSigningMembers(hby, group.pre!).includes(wrapper.pre!);
  return isFromMember ? { wrapper, child, grant } : null;
}

/** The members whose signatures a Grant's copy carries, in their order. */
function signersOf(hby: Habery, { child, grant }: GrantWrapper): string[] {
  const members = groupSigningMembers(hby, grant.pre!), signers: string[] = [];
  for (const { pre, said, sigers } of envelopeFromFrame(child).tsgs) {
    const establishment = hby.db.getEvtSerder(pre, said);
    if (pre !== grant.pre || !establishment?.estive) continue;
    const { sigers: verified } = Kever.verifyIndexedSignatures(grant.raw, sigers, establishment.verfers);
    for (const { index } of verified) {
      const key = establishment.verfers[index].qb64;
      const signer = members.find((member) => groupMemberHasKey(hby.db, member, key));
      if (signer) signers.push(signer);
    }
  }
  return signers;
}

/**
 * The wrapper by which a Grant was proposed, among all of it.
 *
 * - a member that approves adds its signature to those it saw, so the proposal is the copy that only its sender signed
 * - KERIpy members each send only their own signature: the earliest copy is then the proposal
 * - without such a copy, the first signature is the proposer's
 */
function proposalOf(hby: Habery, copies: readonly GrantWrapper[]): { proposer: string; copy: GrantWrapper } | null {
  const inOrder = [...copies].sort((left, right) => left.wrapper.stamp! < right.wrapper.stamp! ? -1 : 1);
  for (const copy of inOrder) {
    const signers = signersOf(hby, copy), sender = copy.wrapper.pre!;
    const isOnlySenders = signers.length > 0 && signers.every((signer) => signer === sender);
    if (isOnlySenders) return { proposer: sender, copy };
  }
  const [copy] = inOrder, [proposer] = copy ? signersOf(hby, copy) : [];
  return proposer ? { proposer, copy } : null;
}

/** Stored Grant proposals, one per Grant, of `group` or of every local group. */
export function groupIssuanceProposals(ops: IssuanceOperations, group?: Hab): GroupIssuanceProposal[] {
  const { hby, exc } = ops.deps, copies = new Map<string, GrantWrapper[]>();
  for (const [, stored] of hby.db.exns.getTopItemIter()) {
    const copy = grantWrapper(hby, stored), said = copy?.grant.said;
    if (!copy || !said || (group && copy.grant.pre !== group.pre)) continue;
    copies.set(said, [...copies.get(said) ?? [], copy]);
  }
  const found: GroupIssuanceProposal[] = [];
  for (const [said, all] of copies) {
    const proposal = proposalOf(hby, all);
    if (!proposal) continue;
    const { proposer, copy: { wrapper, grant } } = proposal;
    found.push({
      grant: said,
      wrapper: wrapper.said!,
      group: grant.pre!,
      proposer,
      recipient: grant.sad!.ri as string,
      complete: exc.complete(said),
    });
  }
  return found;
}

/** Every stored copy of one Grant. */
function grantCopies(hby: Habery, grant: string): GrantWrapper[] {
  return storedWrappers(hby.db, grant, "stored")
    .map((wrapper) => grantWrapper(hby, wrapper))
    .filter((copy) => copy !== null)
    .filter((copy) => copy.grant.said === grant);
}

/**
 * An issuer member's one consent: to the Grant, and with it to the group's DH query and to the registry update that
 * issues exactly this credential. It checks that the Grant is the fresh issuance it claims to be, signs it, files it and
 * returns; `processOnce` sends the signature to the members and does the rest.
 *
 * @throws GroupRoundOpenError while this member has an open round of the group with another custodian,
 * MemberKeyUnsupportedError when a member's keys could not take the registry's salt, and ValidationError for a
 * proposal the stores do not prove, an operation already begun, or a Grant that differs from its fresh issuance inputs.
 */
export function* approveGroupIssuance(
  ops: IssuanceOperations,
  grantSaid: string,
  options: GroupApprovalOptions = {},
): Operation<IssuanceBegun> {
  const { deps } = ops, { hby } = deps;
  if (ops.liveOf(grantSaid, "issuer") || partyComplete(deps, grantSaid, "issuer")) {
    throw new ValidationError("Issuance was already begun for this Grant");
  }
  if (options.proposal) yield* deps.reactor.processBytes(options.proposal);
  const proposal = proposalOf(hby, grantCopies(hby, grantSaid));
  if (!proposal) throw new ValidationError("Select one exact group issuance Grant proposal");
  const { proposer, copy } = proposal, { grant, child, wrapper } = copy;
  if (!deps.exc.verifyAccepted(wrapper.said!, MULTISIG_EXN_ROUTE)) {
    throw new ValidationError("Grant proposal lacks member authentication");
  }
  const group = localGroup(deps, grant.pre);
  requireSaltSharing(hby, localGroupMember(hby, group.pre!), group.pre!);
  requireOnlyGroupSignatures(group, copy);
  yield* requireFreshGrant(ops, group, copy);
  const xid = deps.dhkes.dhke(group).consent(grant, child.nests ?? [], proposer);
  yield* signGrant(ops, group, copy);
  const found: GrantParty = { hab: group, grant: grantSaid, role: "issuer" };
  ops.begin(ops.liveEntry(found, { serder: grant, nests: child.nests }, new GroupPart(options.anchor)));
  ops.changed(grantSaid);
  return { grant: grantSaid, xid };
}

/** Refuse a copy of a Grant with anything beside signatures of the group that all verify. */
function requireOnlyGroupSignatures({ pre, db }: Hab, { child, grant }: GrantWrapper): void {
  const { tsgs, attachmentGroups } = envelopeFromFrame(child);
  const isOnlySignatures = attachmentGroups.every(({ name }) => name.replace(/^Big/, "") === "TransIdxSigGroups");
  const isEachValid = tsgs.every((group) => {
    const accepted = group.sn <= BigInt(Number.MAX_SAFE_INTEGER) ? db.kels.getLast(group.pre, Number(group.sn)) : null;
    const establishment = accepted ? db.getEvtSerder(group.pre, accepted) : null;
    if (group.pre !== pre || accepted !== group.said || !establishment?.estive || !group.sigers.length) return false;
    const { sigers } = Kever.verifyIndexedSignatures(grant.raw, group.sigers, establishment.verfers);
    return sigers.length === group.sigers.length;
  });
  if (!tsgs.length || !isOnlySignatures || !isEachValid) {
    throw new ValidationError("The Grant proposal carries more or less than valid signatures of its group");
  }
}

/** Refuse a Grant that this member would not have made from the same fresh credential. */
function* requireFreshGrant(ops: IssuanceOperations, group: Hab, { grant, child }: GrantWrapper): Operation<void> {
  const nodes = child.nests ?? [], origin = nodes[0]?.body, attrs = grant.sad!.a as Record<string, unknown>;
  if (!(origin instanceof SerderACDC)) throw new ValidationError("Group Grant lacks its exact origin");
  if (isAnchorRequired(grant)) throw new ValidationError("A group issues only Grants without an anchor");
  const rebuilt = yield* ops.discloser.prepareIssuanceGrantBody(group.pre!, origin, {
    recipient: grant.sad!.ri as string,
    message: attrs.m as string,
    priorSaid: grant.sad!.p as string || undefined,
    date: grant.stamp!,
    kind: grant.kind,
    plan: (grant.sad!.q as { dp: [IssuanceGrantOptions["plan"]] }).dp[0],
    attrs: Object.fromEntries(Object.entries(attrs).filter(([name]) => !["m", "o", "ax"].includes(name))),
    anchor: (attrs.ax as boolean[] | undefined)?.[0],
    artifacts: yield* call(() => Promise.all(nodes.slice(1).map((node) => collectPayload(framePayload(node))))),
  });
  const exact = grant.ilk === "xip"
    ? new SerderKERI({ sad: { ...rebuilt.exn.sad!, u: grant.sad!.u }, kind: grant.kind, makify: true })
    : rebuilt.exn;
  if (!bytesEqual(exact.raw, grant.raw)) {
    throw new ValidationError("Selected Grant differs from exact fresh issuance inputs");
  }
}

/** Sign a Grant for the local member, with the signatures the copy brought, unless this member's own copy is stored. */
function* signGrant(ops: IssuanceOperations, group: Hab, { child, grant }: GrantWrapper): Operation<void> {
  const { deps } = ops, member = localGroupMember(deps.hby, group.pre!);
  const isSigned = grantCopies(deps.hby, grant.said!).some(({ wrapper }) => wrapper.pre === member.pre);
  if (isSigned) return;
  const [own] = parseBytes(exchangeWire(group, grant));
  own.nests = child.nests;
  own.attachments = [...child.attachments, ...own.attachments];
  yield* fileGrant(deps.exc, own);
  const wrapped = yield* wrapForGroup(member, group, { route: MULTISIG_EXN_ROUTE, child: own, stamp: stampOf(deps) });
  yield* deps.reactor.processBytes(wrapped, { local: true });
}

/**
 * The one consent of the member that issues for its group: it prepares the Grant ({@link prepareGroupIssuance}) and
 * approves its own proposal ({@link approveGroupIssuance}). The other members approve the proposal it sends.
 */
export function* proposeGroupIssuance(
  ops: IssuanceOperations,
  draft: GrantDraft,
  options: GroupConsentOptions = {},
): Operation<IssuanceBegun> {
  const { grant } = yield* prepareGroupIssuance(ops, draft);
  return yield* approveGroupIssuance(ops, grant, options);
}

/**
 * A holder member's one consent to the key exchange of a pending Grant addressed to its group. The group's reply follows
 * from `processOnce`. Admitting the credential is a separate consent.
 *
 * @throws MemberKeyUnsupportedError when a member's keys could not take the salts, and ValidationError for a Grant that is
 * not pending for a local group, or an operation already begun.
 */
export function approveGroupIssuanceExchange(ops: IssuanceOperations, grant: string): IssuanceBegun {
  const { deps } = ops, { hby } = deps;
  if (ops.liveOf(grant, "holder") || partyComplete(deps, grant, "holder")) {
    throw new ValidationError("Issuance was already begun for this Grant");
  }
  const retained = deps.exc.retainedInput(grant, { pending: true }), origin = retained?.nests?.[0]?.body;
  const isIssuance = origin instanceof SerderACDC && origin.regid !== undefined;
  if (!retained || !isIssuance) {
    throw new ValidationError("The Grant is not an authenticated pending group issuance");
  }
  if (isAnchorRequired(retained.serder)) throw new ValidationError(GROUP_ANCHOR_REFUSAL);
  const group = localGroup(deps, retained.serder.sad!.ri), member = localGroupMember(hby, group.pre!);
  const registries = registriesOf(retained.nests ?? []);
  requireSaltSharing(hby, member, group.pre!, registries.size);
  const xid = deps.dhkes.dhke(group).approve(grant);
  ops.begin(ops.liveEntry({ hab: group, grant, role: "holder" }, retained, new GroupPart()));
  ops.changed(grant);
  return { grant, xid };
}

/** The registries of the credentials in `nests`. */
export function registriesOf(nests: readonly CesrFrame[]): Set<string> {
  const registries = new Set<string>();
  for (const nest of nests) {
    const rd = nest.body.ked?.rd;
    if (typeof rd === "string") registries.add(rd);
  }
  return registries;
}

// ---------------------------------------------------------------------------------------------------------------------
// What a consenting member does

/** One live operation of a group's member, with what its steps use. */
interface GroupStep {
  ops: IssuanceOperations;
  op: LiveIssuance;
  part: GroupPart;
  dh: Dhke;
  row: DhkeRoundRecord;
}

/** Send one message to every other member, behind this member's key state: one of them may not know its latest keys. */
function broadcast({ ops, op, dh }: GroupStep, msg: Uint8Array): void {
  const { hby } = ops.deps, members = groupSigningMembers(hby, op.hab.pre!), src = dh.member.pre!;
  for (const dest of remoteGroupMembers(hby, dh.member, members)) {
    op.group!.outboxes.enqueue({ src, dest, msg, topic: "multisig", sender: src }, ops.deps.retry);
  }
}

/** Store this member's wrapper of `child`, then send it to every other member. */
function* tellMembers(
  step: GroupStep,
  route: MultisigChildRoute,
  child: CesrFrame,
  salts?: readonly string[],
): Operation<void> {
  const { ops, op, dh, part } = step, { deps } = ops;
  const wrapped = yield* wrapForGroup(dh.member, op.hab, { route, child, salts, stamp: stampOf(deps) });
  yield* deps.reactor.processBytes(wrapped, { local: true });
  const { said } = parseBytes(wrapped)[0].body, stored = deps.hby.db.exns.get([said!]);
  const contribution = stored && storedDhkeContribution(deps.hby, stored);
  if (contribution) part.contributions.set(contribution.said, contribution);
  broadcast(step, wrapped);
}

/** Hand the wrappers that arrived to the live operations they are for. */
export function noteGroupWrappers(ops: IssuanceOperations, packets: PacketBatch): void {
  const members = ops.liveOps().filter(({ group }) => group?.isRead);
  if (members.length === 0) return;
  for (const { said } of packets.of("exn")) {
    const wrapper = ops.deps.hby.db.exns.get([said]);
    if (wrapper) for (const op of members) noteWrapper(ops.deps.hby, op, wrapper);
  }
}

function noteWrapper(hby: Habery, op: LiveIssuance, wrapper: SerderKERI): void {
  const part = op.group!, { gid } = (wrapper.sad?.a ?? {}) as { gid?: unknown };
  if (gid !== op.hab.pre) return;
  if (wrapper.route === MULTISIG_BUP_ROUTE) part.updates.set(wrapper.said!, wrapper);
  const contribution = storedDhkeContribution(hby, wrapper);
  if (contribution?.xid === op.xid) part.contributions.set(contribution.said, contribution);
}

/**
 * One pass of a group member's part in a round, before what it has in common with an individual's.
 *
 * @returns Whether the round's messages to and from the peer are this member's to handle now.
 */
export function* stepGroup(ops: IssuanceOperations, op: LiveIssuance): Operation<boolean> {
  const part = op.group!, { hby } = ops.deps, { dh } = op, row = dh.round(op.xid)!;
  // Another party of this Habery, or another member's proof, finished the round.
  if (row.outcome === "confirmed") {
    op.finished = true;
    return false;
  }
  if (!part.isRead) {
    part.isRead = true;
    for (const wrapper of [...hby.db.exns.getTopItemIter()].map(([, stored]) => stored)) noteWrapper(hby, op, wrapper);
  }
  part.retell(ops.deps.clock.now());
  const step: GroupStep = { ops, op, part, dh, row };
  if (op.role === "holder") {
    yield* answerAsGroup(step);
    return true;
  }
  const isGrantOpen = row.phase === "sign" || row.phase === "agree";
  if (!part.isAnnounced && isGrantOpen) yield* announceGrant(step);
  if (row.phase === "sign") {
    ops.setPhase(op, "awaitingGrantSignatures");
    return false;
  }
  if (row.phase === "agree") ops.setPhase(op, "exchangingKeys");
  if (row.custodian === dh.member.pre) return yield* makeQuery(step);
  yield* signForCustodian(step);
  return false;
}

/** Send this member's signature on the Grant to the members, making it first if the process ended before that. */
function* announceGrant(step: GroupStep): Operation<void> {
  const { ops, op, dh, part } = step, { hby } = ops.deps;
  const proposal = proposalOf(hby, grantCopies(hby, op.grant));
  if (!proposal) throw new ValidationError("The Grant this member approved is no longer stored");
  yield* signGrant(ops, op.hab, proposal.copy);
  const own = grantCopies(hby, op.grant).find(({ wrapper }) => wrapper.pre === dh.member.pre)!;
  yield* tellMembers(step, MULTISIG_EXN_ROUTE, own.child);
  part.isAnnounced = true;
}

/** Give the other members the Grant with its threshold, which each needs before it signs anything that follows. */
function shareGrant(step: GroupStep): void {
  const { ops, op, part } = step, { raw, grantWire } = op.issuer!;
  part.isGrantShared = true;
  broadcast(step, concatBytes(ops.discloser.proofSupport(raw, op.hab), grantWire));
}

/**
 * Sign one body of the round for the group and tell the members, once in this process for each set of the group's keys.
 *
 * @param signed This member's signature on it, or null when it may sign no more.
 */
function* signBody(step: GroupStep, { route, signed, salts, key }: MemberSignature): Operation<void> {
  const { part, op } = step, told = [key, op.hab.kever!.lastEst.d].join("|");
  if (part.told.has(told)) return;
  part.told.add(told);
  const wire = signed();
  if (wire === null) return;
  const [child] = parseBytes(concatBytes(Counter.makeGVC(Vrsn_2_0), wire));
  yield* tellMembers(step, route, child, salts);
}

/** What {@link signBody} signs. */
interface MemberSignature {
  route: MultisigChildRoute;
  /** What makes telling it again worth it. */
  key: string;
  signed: () => Uint8Array | null;
  salts?: readonly string[];
}

/** Whether `body` is a query or reply this round may have: it names exactly its registries, inside the Grant's life. */
function isOfRound({ ops, row, op }: GroupStep, body: SerderKERI): boolean {
  const isQuery = op.role === "issuer", asksReply = body.sad!.rr === DHKE_ROUTE;
  if (!ops.rounds.isInLife(row, body) || (isQuery && !asksReply)) return false;
  try {
    sentKeys(dhkeParameters(body, isQuery ? "q" : "a"), row.registries!);
    return true;
  } catch (error) {
    if (error instanceof ValidationError) return false;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Issuer group

/**
 * Custodian: have the group sign the one query, before the peer hears of the Grant.
 *
 * @returns Whether the query is signed, under the group's present keys.
 */
function* makeQuery(step: GroupStep): Operation<boolean> {
  const { ops, op, part, dh, row } = step, { exc } = ops.deps, isAnswered = row.phase !== "agree";
  const retained = exc.retainedInput(op.grant, { pending: true }) ?? exc.retainedInput(op.grant)!;
  op.issuer ??= yield* ops.issuerPart(op.hab, retained, part.anchor?.auths);
  // The peer that answered has the Grant.
  if (isAnswered) op.issuer.sent = true;
  if (!part.isGrantShared) shareGrant(step);
  if (isAnswered) return true;
  const wasReleased = row.own !== undefined;
  if (wasReleased && !dh.needsNewSignature(op.xid)) return true;
  const { said, wire } = currentQuery(step);
  yield* signBody(step, { route: MULTISIG_QRY_ROUTE, key: said, signed: () => new TextEncoder().encode(wire) });
  const pooled = pooledMessage(op.hab, part.contributions.values(), said);
  if (pooled === null || !dh.release(op.xid, pooled)) return false;
  part.renewAt = null;
  if (wasReleased) {
    // The peer needs the group's new keys before the query it is signed under.
    ops.enqueue(op, { src: dh.member.pre!, dest: op.peer, msg: ops.discloser.kel(op.hab) });
    op.issuer!.repeats.restart();
  }
  return true;
}

/**
 * The query body the custodian asks its members to sign. One that they did not sign while a peer would still have taken it
 * is made again with a new date, a few times; none of them was sent to the peer.
 */
function currentQuery({ ops, op, part, dh, row }: GroupStep): GroupBodyShape {
  const { clock, hby } = ops.deps, window = multiKeyQueryWindow(hby.db, DHKE_ROUTE);
  const renewAt = ({ wire, ordinal }: GroupBodyShape): number | null => {
    const isLast = ordinal >= MAX_GROUP_BODIES, isSent = row.own !== undefined;
    if (window === null || isLast || isSent) return null;
    const [{ body }] = parseBytes(concatBytes(Counter.makeGVC(Vrsn_2_0), new TextEncoder().encode(wire)));
    return Date.parse((body as SerderKERI).stamp!) + window;
  };
  let proposed = dh.proposal(op.xid) ?? dh.proposeQuery(op.xid);
  part.renewAt = renewAt(proposed);
  const isLate = part.renewAt !== null && clock.now() >= part.renewAt;
  if (isLate) {
    proposed = dh.proposeQuery(op.xid);
    part.renewAt = renewAt(proposed);
  }
  return proposed;
}

/** Every other issuer member: sign the custodian's query, then its registry update, and finish from the root it brought. */
function* signForCustodian(step: GroupStep): Operation<void> {
  const { ops, op, part, dh, row } = step, { store } = ops.deps.rgy, custodian = row.custodian!;
  if (row.phase === "agree") {
    for (const { sender, body } of part.contributions.values()) {
      if (sender !== custodian || !isOfRound(step, body)) continue;
      const signed = () => dh.cosign(op.xid, custodian, body);
      yield* signBody(step, { route: MULTISIG_QRY_ROUTE, key: body.said!, signed });
    }
  }
  if (store.headEvent(op.registry)?.ilk === "rip") return yield* signUpdate(step);
  dh.joinUpdate(op.xid);
  const isReadable = op.hab.mgr.hasRegistryRoot(op.hab.pre!, op.registry);
  if (!isReadable) return ops.setPhase(op, "awaitingRoot");
  ops.setPhase(op, "proving");
  yield* dh.finish(op.xid);
  if (!ops.deps.exc.complete(op.grant)) throw new ValidationError("Issued group Grant remains unaccepted");
  // The custodian may be gone since it proposed the update, so each member tells the holder. Another member may have lost
  // the signature that anchored the update, and this one has nothing more to say to it.
  yield* ops.sendSupport(op);
  broadcast(step, yield* ops.supportOf(op));
  op.finished = true;
}

/** The newest proposal of the custodian for the round's first update, or null. */
function newestUpdate({ ops, op, part, row }: GroupStep): SerderKERI | null {
  const { hby, rgy } = ops.deps;
  const proposals = [...part.updates.values()].filter((wrapper) => {
    const proposal = acdcV2RegistryProposal(wrapper, loadNests(hby.db, wrapper.said!), rgy.store);
    return wrapper.pre === row.custodian && proposal?.tel.regid === op.registry;
  });
  return proposals.sort((left, right) => left.stamp! < right.stamp! ? -1 : 1).at(-1) ?? null;
}

/**
 * Sign the custodian's registry update, without asking a person again, if it does what the member approved:
 *
 * 1. the anchoring event seals this update and does nothing else
 * 2. the salt opens here and reproduces the update, for this Grant's credential in the state `issued`
 *
 * It keeps the root before it signs, and signs nothing while another group event has the anchor's place
 * ({@link isPlaceTaken}). An update that fails is not signed, and the status names the reason
 * ({@link IssuanceNotice}). A person may still approve it as any other proposal.
 */
function* signUpdate(step: GroupStep): Operation<void> {
  const { ops, op, part, dh } = step, { hby, rgy } = ops.deps, { registry } = ops.deps.group!;
  const wrapper = newestUpdate(step);
  if (!wrapper) return;
  const proposal = acdcV2RegistryProposal(wrapper, loadNests(hby.db, wrapper.said!), rgy.store)!;
  const group = op.hab.pre!, { tel: bup, anchor, salts } = proposal, reason = refusalOf(step, proposal);
  if (reason !== null) {
    part.updates.clear();
    return ops.notice(op, { reason, registry: op.registry });
  }
  const { root } = readBlindUpdate(hby, dh.member, { group, bup, salts });
  if (!op.hab.mgr.hasRegistryRoot(group, op.registry)) op.hab.mgr.putRegistryRoot(group, op.registry, root);
  dh.joinUpdate(op.xid);
  ops.setPhase(op, "awaitingAnchor");
  if (isPlaceTaken(hby, anchor)) {
    part.updates.clear();
    return ops.notice(op, { reason: "anchorConflict", registry: op.registry });
  }
  yield* approveRegistryV2Proposal(hby, registry, wrapper, MULTISIG_BUP_ROUTE, { resume: true });
  registry.counselor.start({ pre: group, sn: anchor.sn!, said: anchor.said! }, part.anchor);
  part.updates.clear();
  ops.notice(op, null);
}

/** Whether this member accepted or signed another group event at the sequence number of `anchor`. */
function isPlaceTaken(hby: Habery, anchor: SerderKERI): boolean {
  const accepted = hby.db.kels.getLast(anchor.pre!, anchor.sn!);
  const isOtherAccepted = accepted !== null && accepted !== anchor.said;
  return isOtherAccepted || signedInstead(hby, anchor) !== null;
}

/** Why the member does not sign a proposed update by itself, or null. */
function refusalOf({ ops, op, dh }: GroupStep, { tel: bup, anchor, salts }: RegistryProposal): NoticeReason | null {
  const isAnchorPlain = anchor.ilk === "ixn" && anchor.seals.length === 1;
  if (!isAnchorPlain) return "anchorMismatch";
  try {
    const { opening } = readBlindUpdate(ops.deps.hby, dh.member, { group: op.hab.pre!, bup, salts });
    const isApproved = opening.td.nonce === op.credential && opening.ts.label === "issued";
    return isApproved ? null : "updateMismatch";
  } catch (error) {
    if (error instanceof BlindUpdateRefused) return error.reason;
    throw error;
  }
}

/**
 * Custodian: propose the staged registry update, with the root sealed to every member, until the registry accepts it. The
 * same update goes again after a restart, when a member's keys changed, and when another group event took its anchor's
 * place.
 *
 * @returns Whether the registry accepted it.
 */
export function* proposeUpdate(ops: IssuanceOperations, op: LiveIssuance, event: SerderACDC): Operation<boolean> {
  const part = op.group!, { hby, rgy } = ops.deps, read = { db: hby.db, store: rgy.store };
  const members = groupSigningMembers(hby, op.hab.pre!);
  const keys = members.flatMap((member) => hby.db.getKever(member, { refresh: true })?.verfers ?? []);
  const sealedTo = keys.map(({ qb64 }) => qb64).join();
  const isProposed = part.registryUpdate !== null && part.sealedTo === sealedTo;
  if (!isProposed || isAnchorLost(hby, part.registryUpdate!)) {
    const proposed = yield* proposeRegistryEvent(ops.deps.group!.registry, op.hab, event, undefined, part.anchor);
    part.registryUpdate = registryEventRef(event, proposed.event);
    part.sealedTo = sealedTo;
  }
  // The escrow worker accepts the update; the `registry` fact it sends brings the operation back here.
  return registryEventStatus(read, part.registryUpdate!).state === "accepted";
}

/** Whether another accepted group event has the place of the update's anchor. */
function isAnchorLost(hby: Habery, { anchor }: RegistryEventRef): boolean {
  const accepted = hby.db.kels.getLast(anchor.pre, anchor.sn);
  return accepted !== null && accepted !== anchor.said;
}

// ---------------------------------------------------------------------------------------------------------------------
// Holder group

/** The replies of the round the members signed, in the order their wrappers were dated. */
function repliesOf(step: GroupStep): DhkeContribution[] {
  const replies = [...step.part.contributions.values()].filter(({ body }) => isOfRound(step, body));
  return replies.sort((left, right) => left.stamp < right.stamp ? -1 : 1);
}

/**
 * Holder member: answer the issuer's query for the group if no member did, sign every reply, and send the one the group
 * signed first.
 */
function* answerAsGroup(step: GroupStep): Operation<void> {
  const { op, dh, part } = step, member = dh.member.pre!;
  dh.answerHeld(op.xid);
  if (dh.unsupportedKey(op.xid) !== null) return;
  for (const reply of repliesOf(step)) if (reply.sender !== member) keepSalts(step, reply);
  const query = dh.unansweredQuery(op.xid);
  const isAnswered = query !== null && repliesOf(step).some(({ stamp }) => stamp >= query.stamp!);
  if (query && !isAnswered) dh.proposeReply(op.xid);
  yield* signOwnReply(step);
  yield* signReplies(step);
  for (const { body } of repliesOf(step)) {
    const pooled = pooledMessage(op.hab, part.contributions.values(), body.said!);
    if (pooled !== null) dh.release(op.xid, pooled);
  }
}

/** Keep the salts another member sent with its reply. One that opens here is only a candidate until the update shows it. */
function keepSalts({ ops, op, dh, part }: GroupStep, { said, salts }: DhkeContribution): void {
  if (salts === null || part.opened.has(said)) return;
  part.opened.add(said);
  const opened = openSalts(dh.member, salts);
  if (opened.length > 0) dh.keepSentSalts(op.xid, said, opened);
  else if (!dh.hasCandidates(op.xid)) ops.notice(op, { reason: "saltUnopenable", registry: op.registry });
}

/** Send the members this member's own reply with the salts it derived; again when a later query added salts. */
function* signOwnReply(step: GroupStep): Operation<void> {
  const { ops, op, dh } = step, proposed = dh.proposal(op.xid), round = dh.round(op.xid)!;
  if (!proposed || round.phase !== "confirm") return;
  const { hby } = ops.deps, derived = dh.derivedSalts(op.xid);
  const salts = derived.length ? sealSalts(hby.db, groupSigningMembers(hby, op.hab.pre!), derived) : undefined;
  const key = [proposed.said, round.querySaid].join("|"), signed = () => new TextEncoder().encode(proposed.wire);
  yield* signBody(step, { route: MULTISIG_RPY_ROUTE, key, signed, salts });
}

/** Sign the replies the other members made. A reply commits the group to no registry state, so there is nothing to refuse. */
function* signReplies(step: GroupStep): Operation<void> {
  const { op, dh } = step, own = dh.round(op.xid)!.proposed?.said, makers = new Map<string, string>();
  const replies = repliesOf(step);
  // The member that made a reply sends its salts; the others send only their signature.
  for (const { body, sender, salts } of replies) if (salts) makers.set(body.said!, sender);
  for (const { body, sender } of replies) {
    if (body.said === own) continue;
    const signed = () => dh.cosign(op.xid, makers.get(body.said!) ?? sender, body);
    yield* signBody(step, { route: MULTISIG_RPY_ROUTE, key: body.said!, signed });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The public proof, for a member that cannot read the update itself

/** The Grant a stored `/multisig/ipex-proof` wrapper completes; null when `wrapper` is not one. */
export function provenGrant(wrapper: SerderKERI | null): string | null {
  const attrs = wrapper?.sad?.a as Record<string, unknown> | undefined;
  const isProof = wrapper?.route === MULTISIG_IPEX_PROOF_ROUTE && typeof attrs?.grant === "string";
  return isProof ? attrs.grant as string : null;
}

/** The stored `/multisig/ipex-proof` wrappers for one Grant of `group`, from its members. */
function proofWrappers(hby: Habery, group: string, grant: string, look: WrapperLook): SerderKERI[] {
  const members = groupSigningMembers(hby, group);
  return storedWrappers(hby.db, grant, look).filter((wrapper) => {
    const { gid } = (wrapper.sad?.a ?? {}) as { gid?: unknown };
    return provenGrant(wrapper) === grant && gid === group && members.includes(wrapper.pre!);
  });
}

/** Replay a stored message as the bytes it was accepted with. */
function* storedBytes(exc: Exchanger, said: string): Operation<Uint8Array> {
  const chunks: Uint8Array[] = [];
  yield* call(async () => {
    for await (const chunk of exc.replay(said)) chunks.push(chunk);
  });
  return concatBytes(...chunks);
}

/** Give the members the finished Grant with its opening: one that holds no root yet can then accept it. */
export function* shareProof(ops: IssuanceOperations, op: LiveIssuance): Operation<void> {
  const { deps } = ops, { dh } = op, row = dh.round(op.xid)!;
  const [child] = parseBytes(yield* storedBytes(deps.exc, op.grant));
  const wrapped = yield* wrapForGroup(dh.member, op.hab, {
    route: MULTISIG_IPEX_PROOF_ROUTE,
    child,
    stamp: stampOf(deps),
  });
  yield* deps.reactor.processBytes(wrapped, { local: true });
  broadcast({ ops, op, part: op.group!, dh, row }, concatBytes(yield* ops.supportOf(op), wrapped));
}

/**
 * The exact public proof of a completed group issuance that this member published: the proof support and the
 * `/multisig/ipex-proof` wrapper, read back from the stores for a file hand-off.
 *
 * @throws ValidationError unless this member published the proof of an accepted Grant.
 */
export function* groupIssuanceProof(ops: IssuanceOperations, said: string): Operation<Uint8Array> {
  const { deps, discloser } = ops, retained = deps.exc.retainedInput(said);
  if (!retained?.nests?.length || !deps.exc.complete(said)) {
    throw new ValidationError("Only an accepted group Grant has a public proof");
  }
  const { pre: issuer } = retained.serder, sender = deps.hby.habs.get(issuer!);
  const isIssuer = sender !== undefined && isLocalGroupHab(deps.hby, sender);
  const group = localGroup(deps, isIssuer ? issuer : retained.serder.sad!.ri);
  const member = localGroupMember(deps.hby, group.pre!);
  const own = proofWrappers(deps.hby, group.pre!, said, "stored").find(({ pre }) => pre === member.pre);
  if (!own) throw new ValidationError("This member has not published the proof of this group Grant");
  const nodes = yield* call(() => Promise.all(retained.nests!.map((nest) => collectPayload(framePayload(nest)))));
  const raw = concatBytes(Counter.makeGVC(Vrsn_2_0), ...nodes);
  return concatBytes(discloser.proofSupport(raw, group), yield* storedBytes(deps.exc, own.said!));
}

/**
 * Take a member's public proof that came as bytes. The next pass accepts the Grant with it, as it does with one that came
 * by mailbox.
 *
 * @throws ValidationError when it is not an authenticated proof of the group.
 */
export function* takeGroupIssuanceProof(ops: IssuanceOperations, proof: Uint8Array): Operation<void> {
  const { deps } = ops, wrapper = parseBytes(proof).at(-1)?.body;
  yield* deps.reactor.processBytes(proof);
  const isAccepted = wrapper instanceof SerderKERI && provenGrant(wrapper) !== null
    && deps.exc.verifyAccepted(wrapper.said!, MULTISIG_IPEX_PROOF_ROUTE);
  if (!isAccepted) throw new ValidationError("Group proof wrapper is not authenticated");
}

/**
 * Accept a pending Grant of a group whose local member took no part, once it can read the issuer's update: from a root it
 * was sent, or from a member's public proof. It signs nothing. A proof that does not fit is passed over, so that one
 * member cannot keep another from the proof of a third.
 *
 * @param look Where to look for a proof.
 * @returns Whether the Grant is accepted.
 */
export function* followGroup(
  ops: IssuanceOperations,
  { hab, grant }: GrantParty,
  look: WrapperLook,
): Operation<boolean> {
  const { deps } = ops, input = deps.exc.retainedInput(grant, { pending: true });
  if (!input) return false;
  if (yield* deps.dhkes.dhke(hab).follow(grant)) return true;
  for (const wrapper of proofWrappers(deps.hby, hab.pre!, grant, look)) {
    if (!deps.exc.verifyAccepted(wrapper.said!, MULTISIG_IPEX_PROOF_ROUTE)) continue;
    const proven = yield* provenInput(deps, input, loadNests(deps.hby.db, wrapper.said!)[0]);
    if (!proven) continue;
    yield* deps.exc.acceptPendingGrantProof(proven);
    if (deps.exc.complete(grant)) return true;
  }
  return false;
}

/** The pending Grant with the opening a proof adds to it, or null when the proof is not of this Grant as it was sent. */
function* provenInput(deps: IssuanceDeps, input: ExchangeInput, child: CesrFrame): Operation<ExchangeInput | null> {
  const { serder, tsgs, cigars, nests = [] } = input;
  const [original] = parseBytes(messagize(serder, { tsgs, cigars, gvrsn: Vrsn_2_0 }));
  const isSameGrant = bytesEqual(yield* frameWire({ ...child, nests: [] }), yield* frameWire(original));
  if (!isSameGrant || child.nests?.length !== nests.length) return null;
  const isSameDisclosure = nests.every((old, index) => {
    const next = child.nests![index], added = index === 0 ? 1 : 0;
    const isSameBody = bytesEqual(next.body.raw, old.body.raw) && !next.nests?.length;
    const keepsAll = old.attachments.every(({ raw }, i) =>
      bytesEqual(raw, next.attachments[i]?.raw ?? new Uint8Array())
    );
    return isSameBody && keepsAll && next.attachments.length === old.attachments.length + added;
  });
  if (!isSameDisclosure) return null;
  const [origin] = child.nests!;
  return opensUpdate(deps, origin) ? { ...input, nests: child.nests } : null;
}

/** Whether the last attachment of a credential opens its registry's current update as `issued`. */
function opensUpdate(deps: IssuanceDeps, origin: CesrFrame): boolean {
  const credential = origin.body as SerderACDC;
  const { attachmentGroups, bsqs, bsss } = envelopeFromFrame({ ...origin, attachments: [origin.attachments.at(-1)!] });
  const isOneOpening = attachmentGroups.length === 1 && bsqs.length === 1 && bsss.length === 0;
  const chain = credential.regid ? acceptedRegistryEvidence(deps.rgy.store, credential.regid) : null;
  if (!isOneOpening || !chain?.updates.length) return false;
  const result = vet({ ...chain, db: deps.hby.db, acdc: credential, blinder: bsqs[0] });
  return result.kind === "verified" && result.state.state === "issued";
}
