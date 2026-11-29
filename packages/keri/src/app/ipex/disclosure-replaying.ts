/**
 * Read a group's completed credential disclosures, and any AID's Apply threads, back out of the runtime's stores,
 * as CESR a fresh store can take.
 *
 * A host that serves a group member (for example a custodian holding a weight-0 co-member) answers a wiped
 * co-member's request for the group's credentials and presentation history with these reads, inside its own
 * request handler, the way KERIA serves its REST API from the existing databases. All are plain reads over the
 * Habery's exchange tables, its KEL tables and the registry store: no network I/O, no writes, no new store or
 * index, no signing, and no dependence on the wallet package.
 *
 * KERIpy's late-joiner refill sends KELs, schemas, the registry TEL and then the credential. Here the credential
 * travels inside its Grant, so a disclosure is replayed as KELs, TELs, the Grant and its Admit; workflow wrappers
 * (`/multisig/*`) stay out, as in KERIpy. An Apply thread is the same kind of replay: the accepted exchanges of one
 * conversation, behind the KELs and TELs their nests name.
 *
 * The public functions here are version-neutral. Each reads the head exchange's protocol version (`pvrsn.major`) and
 * leaves what differs to `disclosure-replaying-v1.ts` and `disclosure-replaying-v2.ts`: the credential a Grant
 * discloses and the support framing. The recipient read, the accepted-exchange check, the `erpy.` answer walk and the
 * exchange replay are shared. A v1 stream carries the credential artifacts KERIpy `sendCredential` sends, since a v1
 * Grant and Admit do not restore the credential by themselves; a v2 Grant carries it in its nests.
 */
import { concatBytes, type SerderACDC, type SerderKERI } from "cesr-ts";
import { call, type Operation } from "effection";
import { ValidationError } from "../../core/errors.ts";
import type { Baser } from "../../db/basing.ts";
import type { Reger } from "../../db/reger.ts";
import type { Exchanger } from "../exchanges/exchanging.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import type { AgentRuntime } from "../runtime/agent-runtime.ts";
import { grantOriginV1, supportStreamV1 } from "./disclosure-replaying-v1.ts";
import { grantOriginV2, supportStreamV2 } from "./disclosure-replaying-v2.ts";
import type { IpexDiscloser } from "./ipex-discloser.ts";
import { IPEX_ADMIT_ROUTE, IPEX_APPLY_ROUTE, IPEX_GRANT_ROUTE, ipexRecipient, isIpexRoute } from "./ipexing.ts";

/**
 * The two candidate sources of an export. The conversation's protocol version is known only after the head exchange
 * is read, so the caller supplies both and each export hands its version implementation just the one it uses: v2
 * reads the discloser (stores, registry and proof support), v1 reads the credential store (`Reger`) that its
 * credential TEL and ACDC come from. `reger` is null for a runtime composed without one (a read-only Habery), which
 * can still export v2. Both are owned by the runtime; neither is written.
 */
export interface ReplaySources {
  discloser: IpexDiscloser;
  reger: Reger | null;
}

/** The export sources of `runtime`; a runtime composed without IPEX operations has nothing to replay from. */
export function replaySources(runtime: AgentRuntime): ReplaySources {
  const operations = runtime.operations;
  if (!operations) throw new ValidationError("Replay needs a runtime composed with IPEX operations.");
  return { discloser: operations.issuance.discloser, reger: runtime.vdr?.reger ?? null };
}

/** The credential store a v1 export reads, or a `ValidationError` naming the missing registry store. */
function requireReger(sources: ReplaySources): Reger {
  if (sources.reger) return sources.reger;
  throw new ValidationError("A v1 export needs the registry store (Reger); this runtime has none.");
}

/** Which side of a disclosure the group is on. */
export type DisclosureRole = "issuer" | "holder";

/** One accepted Grant of a credential and the accepted Admit that answered it. */
export interface GroupDisclosure {
  /** SAID of the accepted `/ipex/grant`. */
  grant: string;
  /** SAID of the accepted `/ipex/admit` whose prior is the Grant. */
  admit: string;
  /** SAID of the Grant's single disclosed origin credential. */
  credential: string;
  /** Registry the origin credential names, or null for a registry-less credential. */
  registry: string | null;
  role: DisclosureRole;
}

/** The accepted Grant, its accepted Admit and the origin credential the Grant carries. */
interface CompletedDisclosure {
  grant: SerderKERI;
  admit: SerderKERI;
  origin: SerderACDC;
}

/**
 * The one origin credential `grant` discloses, by the Grant's own protocol version, or null when it carries none a
 * reader can resolve.
 */
function grantOrigin(db: Baser, grant: SerderKERI): SerderACDC | null {
  switch (grant.pvrsn.major) {
    case 1:
      return grantOriginV1(grant);
    case 2:
      return grantOriginV2(db, grant);
    default:
      return null;
  }
}

/**
 * Who `body` is addressed to: a v2 exchange names its recipient as `ri`; a v1 one as `rp` or `a.i`, or, for a v1
 * reply with neither (Agree, Admit, Spurn), the sender of `prior`. Null when none is named. Unread by any caller that
 * has not first checked the exchange is accepted IPEX.
 */
function exchangeRecipient(body: SerderKERI, prior?: SerderKERI): string | null {
  if (body.pvrsn.major === 1) return ipexRecipient(body, prior);
  const recipient = body.sad!.ri;
  return typeof recipient === "string" ? recipient : null;
}

/**
 * Resolve `grant` to a completed disclosure, or null. Complete means: the Grant is an accepted `/ipex/grant`
 * disclosing exactly one origin credential (see `grantOrigin`); `erpy.` names its response; that response is an
 * accepted `/ipex/admit` of the same protocol version whose prior is the Grant, sent by the Grant's recipient back to
 * the Grant's sender. "Accepted" is the Exchanger's own record (`exns.`): it is written only once the sender's
 * signing threshold is met, so a group's Admit counts when it holds enough weight overall, whatever weight the local
 * member carries, and a proposal or partially signed Admit still in escrow does not count. A spurn, or no response,
 * is not complete.
 */
function completedDisclosure(hby: Habery, exc: Exchanger, grant: string): CompletedDisclosure | null {
  const grantBody = acceptedIpexExchange(hby, exc, grant);
  if (!grantBody) return null;
  const isGrant = grantBody.route === IPEX_GRANT_ROUTE;
  if (!isGrant) return null;
  const admit = acceptedAnswer(hby, exc, grantBody);
  if (!admit) return null;
  const isAdmit = admit.route === IPEX_ADMIT_ROUTE;
  if (!isAdmit) return null;
  const sentByGrantRecipient = admit.pre === exchangeRecipient(grantBody);
  const sentToGrantSender = exchangeRecipient(admit, grantBody) === grantBody.pre;
  if (!sentByGrantRecipient || !sentToGrantSender) return null;
  const origin = grantOrigin(hby.db, grantBody);
  return origin ? { grant: grantBody, admit, origin } : null;
}

/**
 * The group's completed credential disclosures, in `erpy.` key order (by Grant SAID). Scans `erpy.` (one row per
 * accepted exchange that answered a prior) and reads the named Grant, Admit and Grant nests; nothing else.
 *
 * - `holder`: the group is the Grant's recipient and its Admit is accepted, whoever sent the Grant. This is what a
 *   wallet records as admitted.
 * - `issuer`: the group sent the Grant and is the origin credential's issuer, and the recipient's Admit is accepted.
 *   A Grant in which the group re-presents a credential it holds is not listed; that credential is listed as held.
 *
 * Neither role needs the local member to sign or to carry weight, so a weight-0 member lists the same rows as its
 * co-members once it has accepted the Admit. Listing does not reauthenticate stored proofs;
 * {@link exportDisclosureStream} does. Each Grant carries its whole credential graph, so the rows are independent
 * and need no order between them.
 */
export function listGroupDisclosures(hby: Habery, exc: Exchanger, group: string): GroupDisclosure[] {
  const found: GroupDisclosure[] = [];
  for (const [keys] of hby.db.erpy.getTopItemIter()) {
    const disclosure = completedDisclosure(hby, exc, String(keys[0]));
    if (!disclosure) continue;
    const { grant, admit, origin } = disclosure;
    const role = disclosureRole(grant, origin, group);
    if (!role) continue;
    found.push({ grant: grant.said!, admit: admit.said!, credential: origin.said!, registry: origin.regid, role });
  }
  return found;
}

/**
 * The side of `disclosure` that `group` is on, or null when it is on neither. The group is the holder when it
 * received the Grant. It is the issuer when it sent the Grant and issued the origin credential; a Grant in which the
 * group re-presents a credential it holds is neither.
 */
function disclosureRole(grant: SerderKERI, origin: SerderACDC, group: string): DisclosureRole | null {
  const receivedGrant = exchangeRecipient(grant) === group;
  if (receivedGrant) return "holder";
  const sentGrant = grant.pre === group;
  const issuedOrigin = origin.issuer === group;
  if (sentGrant && issuedOrigin) return "issuer";
  return null;
}

/**
 * One dependency-ordered CESR stream for a completed disclosure, which a receiver with an empty store can process
 * front to back:
 *
 * 1. KELs, each after its delegation ancestry, with the stored signatures, witness receipts and first-seen replay
 *    attachments, of `hab`, the Grant's sender, the Admit's sender and every identifier the carried ACDC nodes name
 *    (issuers, issuees, source-seal prefixes);
 * 2. the accepted TEL (`rip`, `bup`, with any retained public opening) of every registry those nodes name;
 * 3. the Grant, as accepted, with its nests: the credential and every disclosed far node of its graph (a chained
 *    credential's dependencies travel inside it, before nothing that cites them);
 * 4. the Admit, as accepted.
 *
 * Not in the stream: schemas (JSON Schema documents are not CESR; the receiver must hold or fetch them), the
 * registry root and any other private registry state (a group root travels only as a `/registry/root` copy), the
 * group's habitat record and its members' KELs beyond those named above, OOBI and end-role replies, KRAM cache
 * rows, `/multisig/*` workflow wrappers and wallet inventory rows.
 *
 * Everything is re-encoded from stored, accepted evidence: `Exchanger.replay` revalidates each exchange's retained
 * proofs, and nothing is signed, so `hab` needs no usable signing key; a weight-0 member, or one whose signer the
 * host does not hold, exports the same stream. `hab` only adds its own KEL. A Grant that is not a completed
 * disclosure (see {@link listGroupDisclosures}) is refused with a `ValidationError`. A host passes the runtime's
 * own sources, `replaySources(runtime)`. A v1 disclosure needs the runtime's credential store; a v2 one does not.
 *
 * The exchanges keep their original timestamps, so once their KRAM windows have passed, ordinary network intake
 * with KRAM enabled refuses them as replays; accepting them on import is the importer's concern, not this read's.
 */
export function* exportDisclosureStream(sources: ReplaySources, hab: Hab, grant: string): Operation<Uint8Array> {
  const { discloser } = sources;
  const disclosure = completedDisclosure(discloser.hby, discloser.exc, grant);
  if (!disclosure) throw new ValidationError(`Grant ${grant} is not an accepted Grant with an accepted Admit.`);
  const { admit } = disclosure;
  const parties = [hab.pre, disclosure.grant.pre!, admit.pre!];
  const saids = [grant, admit.said!];
  const support = yield* supportStream(sources, disclosure.grant.pvrsn.major, parties, saids);
  return yield* withExchanges(discloser.exc, support, saids);
}

/** One accepted exchange of an Apply thread. */
export interface ThreadExchange {
  /** SAID of the accepted exchange. */
  said: string;
  /** Its route, for example `/ipex/offer`. */
  route: string;
  /** The AID that sent it. */
  sender: string;
}

/** A verifier's request an AID answered, with every accepted exchange that followed. */
export interface ApplyThread {
  /** SAID of the accepted `/ipex/apply` addressed to the presenter; also the thread's exchange id. */
  apply: string;
  /** The AID that sent the Apply. */
  verifier: string;
  /**
   * The thread's accepted exchanges in conversation order, the Apply first; each later one answers the one before
   * it. At least two: the Apply and the presenter's answer.
   */
  exchanges: ThreadExchange[];
}

/**
 * The stored body of `said` when it is an accepted IPEX exchange of protocol version 1 or 2, or null. The body must
 * be stored under its own SAID, and an exchange still in escrow does not count.
 */
function acceptedIpexExchange(hby: Habery, exc: Exchanger, said: string): SerderKERI | null {
  const body = hby.db.exns.get([said]);
  if (!body) return null;
  const storedUnderItsSaid = body.said === said;
  const isSupportedVersion = body.pvrsn.major === 1 || body.pvrsn.major === 2;
  const isIpex = isIpexRoute(body.route);
  const isAccepted = exc.complete(said);
  return storedUnderItsSaid && isSupportedVersion && isIpex && isAccepted ? body : null;
}

/** The accepted `/ipex/apply` stored under `said`, when it names its recipient; otherwise null. */
function acceptedApply(hby: Habery, exc: Exchanger, said: string): SerderKERI | null {
  const body = acceptedIpexExchange(hby, exc, said);
  if (!body) return null;
  const isApply = body.route === IPEX_APPLY_ROUTE;
  const namesRecipient = exchangeRecipient(body) !== null;
  return isApply && namesRecipient ? body : null;
}

/**
 * The accepted IPEX exchange that answers `prior`, or null when it has none. `erpy.` records at most one answer per
 * prior; the answer must also name `prior` as its own prior (`p`), and must be of the same protocol version, so a
 * conversation never changes version midway.
 */
function acceptedAnswer(hby: Habery, exc: Exchanger, prior: SerderKERI): SerderKERI | null {
  const answerSaid = hby.db.erpy.get([prior.said!])?.qb64;
  if (!answerSaid) return null;
  const answer = acceptedIpexExchange(hby, exc, answerSaid);
  if (!answer) return null;
  const answersPrior = answer.sad!.p === prior.said;
  const sameVersion = answer.pvrsn.major === prior.pvrsn.major;
  return answersPrior && sameVersion ? answer : null;
}

/** An Apply thread with the accepted Apply that opens it, whose protocol version the export dispatches on. */
interface ResolvedApplyThread {
  head: SerderKERI;
  thread: ApplyThread;
}

/** The thread row for one accepted exchange. */
function threadExchange(body: SerderKERI): ThreadExchange {
  return { said: body.said!, route: body.route!, sender: body.pre! };
}

/**
 * Resolve `apply` to its thread, or null. The thread starts at an accepted Apply (see `acceptedApply`) and follows
 * each accepted answer in turn (see `acceptedAnswer`). The chain cannot cycle: each answer's SAID covers the prior
 * it names. A thread counts once the Apply's recipient answered it (an Offer, or a Spurn of the Apply) and needs no
 * Admit, so a presentation the verifier never admitted, a revoked credential's for example, ends at its Grant.
 */
function resolveApplyThread(hby: Habery, exc: Exchanger, apply: string): ResolvedApplyThread | null {
  const head = acceptedApply(hby, exc, apply);
  if (!head) return null;
  const firstAnswer = acceptedAnswer(hby, exc, head);
  if (!firstAnswer) return null;
  const recipientAnswered = firstAnswer.pre === exchangeRecipient(head);
  if (!recipientAnswered) return null;
  const exchanges = [threadExchange(head)];
  let answer: SerderKERI | null = firstAnswer;
  while (answer) {
    exchanges.push(threadExchange(answer));
    answer = acceptedAnswer(hby, exc, answer);
  }
  const thread = { apply, verifier: head.pre!, exchanges };
  return { head, thread };
}

/**
 * The Apply threads of `aid`, in `exns.` key order (by Apply SAID): every accepted `/ipex/apply` addressed to
 * `aid` that `aid` answered, with the exchanges that followed (see `resolveApplyThread`). `aid` may be a single-signature
 * AID or a group; for a group, any member lists the same rows whatever its weight, once it has accepted the
 * messages. A plain read over `exns.` and `erpy.`: no writes, no network, no signing.
 *
 * Not listed: an unanswered Apply (`pendingApplies` lists it), a presentation `aid` opened itself with no Apply,
 * and anything in {@link listGroupDisclosures}.
 */
export function listApplyThreads(hby: Habery, exc: Exchanger, aid: string): ApplyThread[] {
  const found: ApplyThread[] = [];
  for (const [[said], body] of hby.db.exns.getTopItemIter()) {
    const addressedToAid = exchangeRecipient(body) === aid;
    if (!addressedToAid) continue;
    const resolved = resolveApplyThread(hby, exc, said);
    if (resolved) found.push(resolved.thread);
  }
  return found;
}

/**
 * One dependency-ordered CESR stream for the Apply thread opened by `apply`, which a receiver with an empty store
 * can process front to back: (1) the KELs of `hab`, the verifier, the presenter and every identifier the
 * carried ACDC nodes name, each after its delegation ancestry; (2) the accepted TEL of every registry those nodes
 * name; (3) each exchange of the thread in order, as accepted, with its nests.
 *
 * It has the same exclusions as {@link exportDisclosureStream} (schemas, private registry state, `/multisig/*`
 * wrappers, KRAM rows, wallet rows), and nothing is signed, so a weight-0 member exports the same stream. An `apply`
 * that is not a thread is refused with a `ValidationError`.
 *
 * The exchanges keep their original stamps: only a retained import (`importCredentialStream`) takes them past their
 * KRAM windows. Two limits: a Grant re-presenting a credential that names a presentation registry does not import
 * (keri-ts#1061), and the importer verifies each exchange against its own stores, so a Grant of a credential the
 * issuer has since revoked is accepted only if its proofs still match an accepted registry update there.
 */
export function* exportApplyThread(sources: ReplaySources, hab: Hab, apply: string): Operation<Uint8Array> {
  const { discloser } = sources;
  const resolved = resolveApplyThread(discloser.hby, discloser.exc, apply);
  if (!resolved) throw new ValidationError(`Apply ${apply} is not an accepted Apply that its recipient answered.`);
  const { head, thread } = resolved;
  const senders = new Set(thread.exchanges.map((exchange) => exchange.sender));
  const parties = [hab.pre, ...senders];
  const saids = thread.exchanges.map((exchange) => exchange.said);
  const support = yield* supportStream(sources, head.pvrsn.major, parties, saids);
  return yield* withExchanges(discloser.exc, support, saids);
}

/**
 * The KEL, TEL and credential support for the exchanges `saids` of protocol version `major`, from the one source
 * that version reads: v1 from the credential store (`Reger`), v2 from the discloser. Any other version is refused.
 */
function* supportStream(
  sources: ReplaySources,
  major: number,
  parties: readonly string[],
  saids: readonly string[],
): Operation<Uint8Array> {
  switch (major) {
    case 1:
      return supportStreamV1(sources.discloser.hby, requireReger(sources), parties, saids);
    case 2:
      return yield* supportStreamV2(sources.discloser, parties, saids);
    default:
      throw new ValidationError(`Unsupported IPEX protocol version ${major}.`);
  }
}

/**
 * `support` followed by each exchange in `saids` replayed in the order given. Everything is re-encoded from stored,
 * accepted evidence: `Exchanger.replay` revalidates each exchange's retained proofs.
 */
function* withExchanges(exc: Exchanger, support: Uint8Array, saids: readonly string[]): Operation<Uint8Array> {
  const exchanges = yield* call(() => replayed(exc, saids));
  return concatBytes(support, ...exchanges);
}

/** Each exchange in `saids`, in order, re-encoded from its accepted record by `Exchanger.replay`. */
async function replayed(exc: Exchanger, saids: readonly string[]): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  for (const said of saids) {
    for await (const chunk of exc.replay(said)) chunks.push(chunk);
  }
  return chunks;
}
