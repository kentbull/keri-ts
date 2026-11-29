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
 */
import {
  type CesrFrame,
  collectPayload,
  concatBytes,
  Counter,
  framePayload,
  SerderACDC,
  type SerderKERI,
  Vrsn_2_0,
} from "cesr-ts";
import { call, type Operation } from "effection";
import { ValidationError } from "../../core/errors.ts";
import { loadNests } from "../../db/exchange/exchange-nests.ts";
import type { Exchanger } from "../exchanges/exchanging.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import type { IpexDiscloser } from "./ipex-discloser.ts";
import { IPEX_APPLY_ROUTE, isIpexRoute } from "./ipexing.ts";

/** Which side of a disclosure the group is on. */
export type DisclosureRole = "issuer" | "holder";

/** One accepted v2 Grant of a credential and the accepted Admit that answered it. */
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
 * Resolve `grant` to a completed disclosure, or null. Complete means: the Grant is an accepted v2 `/ipex/grant`
 * disclosing exactly one origin that its stored nests carry; `erpy.` names its response; that response is an
 * accepted v2 `/ipex/admit` whose prior is the Grant, sent by the Grant's recipient back to the Grant's sender.
 * "Accepted" is the Exchanger's own record (`exns.`): it is written only once the sender's signing threshold is met,
 * so a group's Admit counts when it holds enough weight overall, whatever weight the local member carries, and a
 * proposal or partially signed Admit still in escrow does not count. A spurn, or no response, is not complete.
 */
function completed(hby: Habery, exc: Exchanger, grant: string): CompletedDisclosure | null {
  const db = hby.db, body = db.exns.get([grant]);
  if (!body || body.said !== grant || body.route !== "/ipex/grant" || body.pvrsn.major !== 2 || !exc.complete(grant)) {
    return null;
  }
  const said = db.erpy.get([grant])?.qb64, admit = said ? db.exns.get([said]) : null;
  if (
    !admit || admit.said !== said || admit.route !== "/ipex/admit" || admit.pvrsn.major !== 2 || !exc.complete(said)
    || admit.sad!.p !== grant || admit.pre !== body.sad!.ri || admit.sad!.ri !== body.pre
  ) return null;
  const origins = (body.sad!.a as { o?: unknown } | undefined)?.o;
  if (!Array.isArray(origins) || origins.length !== 1 || typeof origins[0] !== "string") return null;
  const origin = loadNests(db, grant).find((node) => node.body instanceof SerderACDC && node.body.said === origins[0])
    ?.body as SerderACDC | undefined;
  return origin ? { grant: body, admit, origin } : null;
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
    const disclosure = completed(hby, exc, String(keys[0]));
    if (!disclosure) continue;
    const { grant, admit, origin } = disclosure;
    const role: DisclosureRole | null = grant.sad!.ri === group
      ? "holder"
      : grant.pre === group && origin.issuer === group
      ? "issuer"
      : null;
    if (!role) continue;
    found.push({ grant: grant.said!, admit: admit.said!, credential: origin.said!, registry: origin.regid, role });
  }
  return found;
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
 * own discloser, `runtime.operations.issuance.discloser`.
 *
 * The exchanges keep their original timestamps, so once their KRAM windows have passed, ordinary network intake
 * with KRAM enabled refuses them as replays; accepting them on import is the importer's concern, not this read's.
 */
export function* exportDisclosureStream(discloser: IpexDiscloser, hab: Hab, grant: string): Operation<Uint8Array> {
  const disclosure = completed(discloser.hby, discloser.exc, grant);
  if (!disclosure) throw new ValidationError(`Grant ${grant} is not an accepted Grant with an accepted Admit.`);
  const { admit } = disclosure;
  return yield* exchangeStream(discloser, [hab.pre, disclosure.grant.pre!, admit.pre!], [grant, admit.said!]);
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
  /** SAID of the accepted v2 `/ipex/apply` addressed to the presenter; also the thread's exchange id. */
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
 * The stored body of `said` when it is an accepted v2 IPEX exchange, or null. The body must be stored under its own
 * SAID, and an exchange still in escrow does not count.
 */
function acceptedIpexExchange(hby: Habery, exc: Exchanger, said: string): SerderKERI | null {
  const body = hby.db.exns.get([said]);
  if (!body) return null;
  const storedUnderItsSaid = body.said === said;
  const isVersion2 = body.pvrsn.major === 2;
  const isIpex = isIpexRoute(body.route);
  const isAccepted = exc.complete(said);
  return storedUnderItsSaid && isVersion2 && isIpex && isAccepted ? body : null;
}

/** The accepted v2 `/ipex/apply` stored under `said`, when it names its recipient (`ri`); otherwise null. */
function acceptedApply(hby: Habery, exc: Exchanger, said: string): SerderKERI | null {
  const body = acceptedIpexExchange(hby, exc, said);
  if (!body) return null;
  const isApply = body.route === IPEX_APPLY_ROUTE;
  const namesRecipient = typeof body.sad!.ri === "string";
  return isApply && namesRecipient ? body : null;
}

/**
 * The accepted IPEX exchange that answers `prior`, or null when it has none. `erpy.` records at most one answer per
 * prior; the answer must also name `prior` as its own prior (`p`).
 */
function acceptedAnswer(hby: Habery, exc: Exchanger, prior: string): SerderKERI | null {
  const answerSaid = hby.db.erpy.get([prior])?.qb64;
  if (!answerSaid) return null;
  const answer = acceptedIpexExchange(hby, exc, answerSaid);
  if (!answer) return null;
  const answersPrior = answer.sad!.p === prior;
  return answersPrior ? answer : null;
}

/** The thread row for one accepted exchange. */
function threadExchange(body: SerderKERI): ThreadExchange {
  return { said: body.said!, route: body.route!, sender: body.pre! };
}

/**
 * Resolve `apply` to its thread, or null. The thread starts at an accepted v2 Apply (see `acceptedApply`) and follows
 * each accepted answer in turn (see `acceptedAnswer`). The chain cannot cycle: each answer's SAID covers the prior
 * it names. A thread counts once the Apply's recipient answered it (an Offer, or a Spurn of the Apply) and needs no
 * Admit, so a presentation the verifier never admitted, a revoked credential's for example, ends at its Grant.
 */
function applyThread(hby: Habery, exc: Exchanger, apply: string): ApplyThread | null {
  const head = acceptedApply(hby, exc, apply);
  if (!head) return null;
  const firstAnswer = acceptedAnswer(hby, exc, apply);
  if (!firstAnswer) return null;
  const recipientAnswered = firstAnswer.pre === head.sad!.ri;
  if (!recipientAnswered) return null;
  const exchanges = [threadExchange(head)];
  let answer: SerderKERI | null = firstAnswer;
  while (answer) {
    exchanges.push(threadExchange(answer));
    answer = acceptedAnswer(hby, exc, answer.said!);
  }
  return { apply, verifier: head.pre!, exchanges };
}

/**
 * The Apply threads of `aid`, in `exns.` key order (by Apply SAID): every accepted v2 `/ipex/apply` addressed to
 * `aid` that `aid` answered, with the exchanges that followed (see `applyThread`). `aid` may be a single-signature
 * AID or a group; for a group, any member lists the same rows whatever its weight, once it has accepted the
 * messages. A plain read over `exns.` and `erpy.`: no writes, no network, no signing.
 *
 * Not listed: an unanswered Apply (`pendingApplies` lists it), a presentation `aid` opened itself with no Apply,
 * and anything in {@link listGroupDisclosures}.
 */
export function listApplyThreads(hby: Habery, exc: Exchanger, aid: string): ApplyThread[] {
  const found: ApplyThread[] = [];
  for (const [[said], body] of hby.db.exns.getTopItemIter()) {
    const addressedToAid = body.sad?.ri === aid;
    if (!addressedToAid) continue;
    const thread = applyThread(hby, exc, said);
    if (thread) found.push(thread);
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
export function* exportApplyThread(discloser: IpexDiscloser, hab: Hab, apply: string): Operation<Uint8Array> {
  const thread = applyThread(discloser.hby, discloser.exc, apply);
  if (!thread) throw new ValidationError(`Apply ${apply} is not an accepted Apply that its recipient answered.`);
  const senders = new Set(thread.exchanges.map((exchange) => exchange.sender));
  const parties = [hab.pre, ...senders];
  const saids = thread.exchanges.map((exchange) => exchange.said);
  return yield* exchangeStream(discloser, parties, saids);
}

/**
 * KEL and TEL support for the nests of `saids`, then each exchange replayed in the order given. Everything is
 * re-encoded from stored, accepted evidence: `Exchanger.replay` revalidates each exchange's retained proofs.
 */
function* exchangeStream(
  discloser: IpexDiscloser,
  parties: readonly string[],
  saids: readonly string[],
): Operation<Uint8Array> {
  const nests = saids.flatMap((said) => loadNests(discloser.hby.db, said));
  const nestStream = yield* nestedNodes(nests);
  const support = discloser.proofSupportFor(nestStream, parties);
  const exchanges = yield* call(() => replayed(discloser.exc, saids));
  return concatBytes(support, ...exchanges);
}

/**
 * The nested ACDC nodes as one v2 CESR stream, for proof-support selection. An exchange set with no nest at all (an
 * Apply answered with a Spurn) yields an empty stream: a lone genus-version counter does not parse.
 */
function* nestedNodes(nests: readonly CesrFrame[]): Operation<Uint8Array> {
  if (nests.length === 0) return new Uint8Array();
  const frames = yield* call(() => Promise.all(nests.map((nest) => collectPayload(framePayload(nest)))));
  return concatBytes(Counter.makeGVC(Vrsn_2_0), ...frames);
}

/** Each exchange in `saids`, in order, re-encoded from its accepted record by `Exchanger.replay`. */
async function replayed(exc: Exchanger, saids: readonly string[]): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  for (const said of saids) {
    for await (const chunk of exc.replay(said)) chunks.push(chunk);
  }
  return chunks;
}
