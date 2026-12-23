/**
 * The `/multisig/qry` and `/multisig/rpy` wrappers by which a group's members sign its one DH query or reply.
 *
 * A wrapper carries the message body with the signature of the member that sent it. The signatures are pooled from the
 * stored wrappers whenever someone asks, never by KRAM: a member that restarts reads the same wrappers and finds the
 * same threshold. A reply's wrapper may bring `salts`, the salts its proposer derived, sealed to every signing member.
 *
 * Intake checks only what every such wrapper has and indexes it. Whether a member signs is decided by the round it
 * consented to (`app/ipex/group-issuance.ts`), so a wrapper that arrives before the consent is found afterwards.
 */
import {
  type CesrFrame,
  collectPayload,
  Diger,
  framePayload,
  parseBytes,
  Prefixer,
  Saider,
  SerderKERI,
  type Siger,
  Vrsn_2_0,
} from "cesr-ts";
import { call, type Operation } from "npm:effection@^3.6.0";
import { DHKE_ROUTE, transactionOf } from "../../acdc/dhke-wire.ts";
import { saltCiphers, SALTS_FIELD } from "../../acdc/salt-sealing.ts";
import { TransIdxSigGroup } from "../../core/dispatch.ts";
import { Kever } from "../../core/kel/kever.ts";
import { messagize } from "../../core/protocol-serialization.ts";
import { loadNests } from "../../db/exchange/exchange-nests.ts";
import type { ExchangeRouteHandler } from "../exchanges/exchanging.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { envelopeFromFrame } from "../protocol/parsering.ts";
import { groupSigningMembers, isLocalGroupHab } from "./group-members.ts";
import { MULTISIG_QRY_ROUTE, MULTISIG_RPY_ROUTE, type MultisigChildRoute, multisigExnBody } from "./grouping.ts";

/** The wrapper routes of a group's DH messages. */
export type DhkeWrapperRoute = typeof MULTISIG_QRY_ROUTE | typeof MULTISIG_RPY_ROUTE;

export const DHKE_WRAPPER_ROUTES: readonly DhkeWrapperRoute[] = [MULTISIG_QRY_ROUTE, MULTISIG_RPY_ROUTE];

/** One member's signature on a group's DH message, as its wrapper brought it. */
export interface DhkeContribution {
  /** SAID of the wrapper. */
  said: string;
  /** The member that signed the wrapper. */
  sender: string;
  /** The wrapper's date. */
  stamp: string;
  route: DhkeWrapperRoute;
  group: string;
  /** The transaction the message names. */
  xid: string;
  /** The message with the signatures the wrapper carries. */
  child: CesrFrame;
  body: SerderKERI;
  /** The sealed salts of a reply; null when the wrapper brings none. */
  salts: string[] | null;
}

/** The child's field in its wrapper's attributes. */
function childField(route: DhkeWrapperRoute): "qry" | "rpy" {
  return route === MULTISIG_QRY_ROUTE ? "qry" : "rpy";
}

/** What a wrapper contributes to a group's DH message, or null when it is no well-formed wrapper of a local group. */
export function dhkeContribution(
  hby: Habery,
  wrapper: SerderKERI,
  nests: readonly CesrFrame[],
): DhkeContribution | null {
  const route = DHKE_WRAPPER_ROUTES.find((known) => known === wrapper.route), [child] = nests, body = child?.body;
  const isSingleChild = nests.length === 1 && body instanceof SerderKERI && !child.nests?.length;
  if (!route || !isSingleChild || !isVersionTwo(wrapper) || !isVersionTwo(body)) return null;
  const field = childField(route), group = body.pre, sender = wrapper.pre, xid = transactionOf(body);
  const hab = group ? hby.habs.get(group) : undefined;
  const isOfLocalGroup = hab !== undefined && isLocalGroupHab(hby, hab);
  if (!isOfLocalGroup || !sender || !wrapper.stamp || typeof xid !== "string") return null;
  const isFromMember = groupSigningMembers(hby, hab.pre!).includes(sender);
  const isDhkeMessage = body.ilk === field && body.route === DHKE_ROUTE && body.verify();
  if (!isFromMember || !isDhkeMessage) return null;
  const attrs = wrapper.sad!.a as Record<string, unknown>, sealed = attrs[SALTS_FIELD];
  const salts = saltCiphers(sealed), hasSalts = sealed !== undefined;
  const isUnreadable = hasSalts && (field === "qry" || salts === null);
  const names = Object.keys(attrs).filter((name) => name !== SALTS_FIELD).sort().join();
  const isCommitted = names === ["gid", field].join() && attrs.gid === group && attrs[field] === body.said;
  if (isUnreadable || !isCommitted) return null;
  return { said: wrapper.said!, sender, stamp: wrapper.stamp!, route, group: hab.pre!, xid, child, body, salts };
}

/** A frame as it is sent. */
export function* frameWire(frame: CesrFrame): Operation<Uint8Array> {
  return yield* call(() => collectPayload(framePayload(frame)));
}

/** What {@link wrapForGroup} wraps. */
export interface GroupChild {
  route: MultisigChildRoute;
  child: CesrFrame;
  /** The sealed salts of a DH reply. */
  salts?: readonly string[];
  /** The wrapper's date. */
  stamp: string;
}

/** Wrap a message of `group` for its other members, signed by `member`. The wrapper proves who sent the child, no more. */
export function* wrapForGroup(
  member: Hab,
  group: Hab,
  { route, child, salts, stamp }: GroupChild,
): Operation<Uint8Array> {
  const attrs = { gid: group.pre!, ...(salts && { [SALTS_FIELD]: [...salts] }) };
  const body = multisigExnBody(member.pre!, { route, attrs }, child.body as SerderKERI, { version: Vrsn_2_0, stamp });
  const [frame] = parseBytes(member.endorse(body, { gvrsn: Vrsn_2_0 }));
  frame.nests = [child];
  return yield* frameWire(frame);
}

/** The contribution of a stored wrapper, or null. */
export function storedDhkeContribution(hby: Habery, wrapper: SerderKERI): DhkeContribution | null {
  const isCandidate = DHKE_WRAPPER_ROUTES.some((route) => route === wrapper.route);
  return isCandidate ? dhkeContribution(hby, wrapper, loadNests(hby.db, wrapper.said!)) : null;
}

function isVersionTwo({ pvrsn }: SerderKERI): boolean {
  return pvrsn.major === 2 && pvrsn.minor === 0;
}

/**
 * The signatures on the group's message that verify under the latest establishment event it names, by key index. One of
 * an older event is no use: no peer takes it.
 */
function currentSignatures(group: Hab, { body, child }: DhkeContribution): Map<number, Siger> {
  const kever = group.kever!, found = new Map<number, Siger>();
  for (const { pre, said, sigers } of envelopeFromFrame(child).tsgs) {
    const isCurrent = pre === group.pre && said === kever.lastEst.d;
    if (!isCurrent) continue;
    for (const siger of Kever.verifyIndexedSignatures(body.raw, sigers, kever.verfers).sigers) {
      found.set(siger.index, siger);
    }
  }
  return found;
}

/** Whether a member's contribution has a signature that counts under the group's present keys. */
export function isSignedNow(group: Hab, contribution: DhkeContribution): boolean {
  return currentSignatures(group, contribution).size > 0;
}

/**
 * The group's message with the body `said`, signed by its members, or null while they are below the threshold.
 *
 * All signatures are in one group that names the group's latest establishment event. A peer counts one such group and
 * no other.
 */
export function pooledMessage(
  group: Hab,
  contributions: Iterable<DhkeContribution>,
  said: string,
): Uint8Array | null {
  const kever = group.kever!, signed = new Map<number, Siger>();
  let body: SerderKERI | null = null;
  for (const contribution of contributions) {
    if (contribution.body.said !== said) continue;
    body = contribution.body;
    for (const [index, siger] of currentSignatures(group, contribution)) signed.set(index, siger);
  }
  const indices = [...signed.keys()].sort((left, right) => left - right);
  if (!body || !kever.tholder?.satisfy(indices)) return null;
  const { lastEst } = kever, establishment = group.db.getEvtSerder(group.pre, lastEst.d)!;
  const signatures = new TransIdxSigGroup(
    new Prefixer({ qb64: group.pre }),
    establishment.sner!,
    new Diger({ qb64: lastEst.d }),
    indices.map((index) => signed.get(index)!),
  );
  return messagize(body, { tsgs: [signatures], gvrsn: Vrsn_2_0 });
}

/** Takes the DH wrappers of local groups in: it checks their form and indexes them, and signs and sends nothing. */
export class DhkeWrapperHandler implements ExchangeRouteHandler {
  readonly acceptsNests = true;

  constructor(private readonly hby: Habery, readonly resource: DhkeWrapperRoute) {}

  verify({ serder, nests = [] }: Parameters<NonNullable<ExchangeRouteHandler["verify"]>>[0]): boolean {
    return dhkeContribution(this.hby, serder, nests) !== null;
  }

  handle({ serder, nests = [] }: Parameters<ExchangeRouteHandler["handle"]>[0]): void {
    const { db } = this.hby, said = nests[0].body.said!;
    db.transaction(() => {
      db.meids.add([said], new Saider({ qb64: serder.said! }));
      db.maids.add([said], new Prefixer({ qb64: serder.pre! }));
    });
  }
}
