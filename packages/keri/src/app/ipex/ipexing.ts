/**
 * IPEX exchange route family for registry-backed ACDC workflows.
 *
 * KERIpy correspondence:
 * - mirrors `keri.vc.protocoling` route registration, previous-route
 *   validation, duplicate-response prevention, builders, and notifier payloads
 *
 * Boundary:
 * - this module owns IPEX `exn` shape and route behavior only
 * - credential/TEL artifact ingestion remains VDR/runtime work
 */
import type { Kind, SerderKERI, Versionage } from "cesr-ts";
import type { AcdcWalkPolicy } from "../../acdc/chaining.ts";
import type { RegistryStore } from "../../acdc/registering.ts";
import { ValidationError } from "../../core/errors.ts";
import { exchange, type IpexVerb, isIpexVerb } from "../../core/exchange/protocol-exchanging.ts";
import type { Baser } from "../../db/basing.ts";
import type { Exchanger, ExchangeRouteHandler } from "../exchanges/exchanging.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import type { Notifier } from "../notifications/notifying.ts";
import { IpexV2Handler } from "./ipex-v2.ts";

/** KERIpy IPEX route constants. */
export const IPEX_APPLY_ROUTE = "/ipex/apply";
export const IPEX_OFFER_ROUTE = "/ipex/offer";
export const IPEX_AGREE_ROUTE = "/ipex/agree";
export const IPEX_GRANT_ROUTE = "/ipex/grant";
export const IPEX_ADMIT_ROUTE = "/ipex/admit";
export const IPEX_SPURN_ROUTE = "/ipex/spurn";

/** Ordered route list used for registration and tests. */
export const IPEX_ROUTES = [
  IPEX_APPLY_ROUTE,
  IPEX_OFFER_ROUTE,
  IPEX_AGREE_ROUTE,
  IPEX_GRANT_ROUTE,
  IPEX_ADMIT_ROUTE,
  IPEX_SPURN_ROUTE,
] as const;

export type IpexRoute = typeof IPEX_ROUTES[number];

const IPEX_ROUTE_SET: ReadonlySet<string> = new Set(IPEX_ROUTES);

/** Whether `route` is one of the six IPEX routes. */
export function isIpexRoute(route: string | null | undefined): route is IpexRoute {
  return route !== null && route !== undefined && IPEX_ROUTE_SET.has(route);
}
export type { IpexVerb } from "../../core/exchange/protocol-exchanging.ts";

/** Previous-route policy from KERIpy `PreviousRoutes`. */
export const PREVIOUS_IPEX_ROUTES: ReadonlyMap<IpexVerb, readonly IpexVerb[]> = new Map([
  ["offer", ["apply"]],
  ["agree", ["offer"]],
  ["grant", ["agree"]],
  ["admit", ["grant"]],
  ["spurn", ["apply", "offer", "agree", "grant"]],
]);

const STARTABLE_WITHOUT_PRIOR = new Set<IpexVerb>(["apply", "offer", "grant"]);

interface RawMessage {
  readonly raw: Uint8Array;
}

export interface IpexHandlerOptions {
  notifier?: Notifier | null;
  /** Optional accepted v2 observer evidence, owned by the caller/runtime. */
  registry?: RegistryStore | null;
  /** v2 Grant treatment of undisclosed far nodes; defaults to `DEFAULT_GRANT_WALK` (`"open"`). */
  grantWalk?: AcdcWalkPolicy;
}

export interface IpexBuilderOptions {
  stamp?: string;
  date?: string;
  version?: Versionage;
  pvrsn?: Versionage;
  gvrsn?: Versionage | null;
  kind?: Kind;
}

export type IpexMessage = readonly [serder: SerderKERI, attachments: Uint8Array];

export interface IpexGrantOptions extends IpexBuilderOptions {
  iss?: Uint8Array | RawMessage | null;
  anc?: Uint8Array | RawMessage | null;
  agree?: SerderKERI | null;
}

/**
 * Accepted IPEX route handler.
 *
 * The handler verifies route-local conversation rules before `Exchanger` logs
 * accepted state, so the existing `erpy` prior-response index can enforce
 * KERIpy's one-response-per-prior invariant.
 */
export class IpexHandler implements ExchangeRouteHandler {
  readonly resource: IpexRoute;
  private readonly hby: Habery;
  private readonly notifier: Notifier | null;

  constructor(resource: IpexRoute, hby: Habery, notifier?: Notifier | null) {
    this.resource = resource;
    this.hby = hby;
    this.notifier = notifier ?? null;
  }

  /**
   * A legacy answer is valid only against an accepted legacy prior: v1 reads
   * `rp`/`a.i` and cannot see the v2 `ri`/`x` bindings, so a v2 prior is refused.
   */
  verify(args: { serder: SerderKERI }): boolean {
    if (!isLegacyIpex(args.serder)) return false;
    const route = args.serder.route ?? "";
    if (route !== this.resource) {
      return false;
    }

    const verb = ipexVerbForRoute(route);
    if (!verb) {
      return false;
    }

    const prior = priorSaid(args.serder);
    if (!prior) {
      return STARTABLE_WITHOUT_PRIOR.has(verb);
    }
    if (verb === "apply") {
      return false;
    }

    const previous = this.hby.db.exns.get([prior]);
    if (!previous || !isLegacyIpex(previous)) {
      return false;
    }
    const previousVerb = ipexVerbForRoute(previous.route ?? "");
    if (!previousVerb) {
      return false;
    }

    const allowed = PREVIOUS_IPEX_ROUTES.get(verb) ?? [];
    const followsPrior = allowed.includes(previousVerb);
    const answeredByAnother = this.answeredByAnother(prior, args.serder.said!);
    return followsPrior && !answeredByAnother;
  }

  handle(args: { serder: SerderKERI }): void {
    if (!this.notifier) {
      return;
    }

    const route = args.serder.route;
    const said = args.serder.said;
    const attrs = args.serder.ked?.a;
    const message = isRecord(attrs) && typeof attrs["m"] === "string" ? attrs["m"] : null;
    if (!route || !said || message === null) {
      return;
    }

    this.notifier.add({
      r: `/exn${route}`,
      d: said,
      m: message,
    });
  }

  /**
   * Whether `prior` already has an accepted answer other than `said`. The accepted answer itself, replayed or
   * re-imported, is not a competing answer, as the v2 handler treats it.
   */
  private answeredByAnother(prior: string, said: string): boolean {
    const answer = this.hby.db.erpy.get([prior]);
    if (!answer) return false;
    return answer.qb64 !== said;
  }
}

/** Register all KERIpy IPEX routes with one exchanger. */
export function loadIpexHandlers(
  hby: Habery,
  exchanger: Exchanger,
  options: IpexHandlerOptions = {},
): void {
  for (const route of IPEX_ROUTES) {
    exchanger.addHandler(new IpexHandler(route, hby, options.notifier ?? null));
    exchanger.addHandler(
      new IpexV2Handler(route, hby, options.notifier ?? null, options.registry ?? null, options.grantWalk),
    );
  }
}

/** Apply for an ACDC. */
export function ipexApplyExn(
  hab: Hab,
  recp: string,
  message: string,
  schema: unknown,
  attrs: unknown,
  options: IpexBuilderOptions = {},
): IpexMessage {
  return exchange(
    IPEX_APPLY_ROUTE,
    {
      m: message,
      s: schema,
      a: attrs,
      i: recp,
    },
    exchangeOptions(hab, options),
  );
}

/** Offer a metadata ACDC, optionally as a response to an apply. */
export function ipexOfferExn(
  hab: Hab,
  message: string,
  acdc: Uint8Array | RawMessage,
  apply?: SerderKERI | null,
  options: IpexBuilderOptions = {},
): IpexMessage {
  return exchange(
    IPEX_OFFER_ROUTE,
    { m: message },
    {
      ...exchangeOptions(hab, options),
      dig: apply?.said ?? "",
      embeds: { acdc: rawMessage(acdc) },
    },
  );
}

/** Agree to an offer. */
export function ipexAgreeExn(
  hab: Hab,
  message: string,
  offer: SerderKERI,
  options: IpexBuilderOptions = {},
): IpexMessage {
  return exchange(
    IPEX_AGREE_ROUTE,
    { m: message },
    {
      ...exchangeOptions(hab, options),
      dig: requiredSaid(offer, "offer"),
    },
  );
}

/** Disclose an ACDC, optionally as a response to an agree. */
export function ipexGrantExn(
  hab: Hab,
  recp: string,
  message: string,
  acdc: Uint8Array | RawMessage,
  options: IpexGrantOptions = {},
): IpexMessage {
  const embeds: Record<string, Uint8Array> = {
    acdc: rawMessage(acdc),
  };
  if (options.iss) {
    embeds.iss = rawMessage(options.iss);
  }
  if (options.anc) {
    embeds.anc = rawMessage(options.anc);
  }

  return exchange(
    IPEX_GRANT_ROUTE,
    {
      m: message,
      i: recp,
    },
    {
      ...exchangeOptions(hab, options),
      dig: options.agree?.said ?? "",
      embeds,
    },
  );
}

/** Admit a disclosure. */
export function ipexAdmitExn(
  hab: Hab,
  message: string,
  grant: SerderKERI,
  options: IpexBuilderOptions = {},
): IpexMessage {
  return exchange(
    IPEX_ADMIT_ROUTE,
    { m: message },
    {
      ...exchangeOptions(hab, options),
      dig: requiredSaid(grant, "grant"),
    },
  );
}

/** Reject an application, offer, agreement, or grant. */
export function ipexSpurnExn(
  hab: Hab,
  message: string,
  spurned: SerderKERI,
  options: IpexBuilderOptions = {},
): IpexMessage {
  return exchange(
    IPEX_SPURN_ROUTE,
    { m: message },
    {
      ...exchangeOptions(hab, options),
      dig: requiredSaid(spurned, "spurned"),
    },
  );
}

function exchangeOptions(hab: Hab, options: IpexBuilderOptions) {
  return {
    sender: hab.pre,
    stamp: options.stamp,
    date: options.date,
    version: options.version,
    pvrsn: options.pvrsn,
    gvrsn: options.gvrsn,
    kind: options.kind,
  };
}

function requiredSaid(serder: SerderKERI, label: string): string {
  if (!serder.said) {
    throw new Error(`IPEX ${label} message is missing a SAID.`);
  }
  return serder.said;
}

function rawMessage(message: Uint8Array | RawMessage): Uint8Array {
  return message instanceof Uint8Array ? message : message.raw;
}

/** Validate known signed response parties and the existing legacy predecessor graph. */
export function validateIpexReply(prior: SerderKERI, verb: IpexVerb, sender: string, recipient: string): void {
  if (!isLegacyIpex(prior)) {
    throw new ValidationError(
      "Prior IPEX exchange is a KERI v2 exchange, which a v1 answer cannot answer; "
        + "answer it through the v2 presentation flow (present).",
    );
  }
  if (!(PREVIOUS_IPEX_ROUTES.get(verb) ?? []).some(route => prior.route === `/ipex/${route}`)) {
    throw new ValidationError("Prior IPEX exchange is missing or has the wrong route.");
  }
  const intended = ipexRecipient(prior);
  if (prior.pre !== recipient || (intended && intended !== sender)) {
    throw new ValidationError("IPEX response parties do not match the accepted prior exchange.");
  }
}

/**
 * Preflight a proposed legacy conversation before a member adds a signature.
 * Missing accepted predecessors stay pending; malformed routes, changed parties
 * and replacement responses fail. This does not admit an EXN or change its indexes.
 */
export function ipexConversationReady(db: Baser, exn: SerderKERI): boolean {
  const verb = ipexVerbForRoute(exn.route ?? "");
  if (!verb || !exn.pre || !isLegacyIpex(exn)) throw new ValidationError("Unsupported IPEX conversation profile.");
  const said = priorSaid(exn);
  if (!said) {
    if (!STARTABLE_WITHOUT_PRIOR.has(verb)) throw new ValidationError("IPEX response requires its predecessor.");
    if (!ipexRecipient(exn)) throw new ValidationError("IPEX proposal is missing its recipient.");
    return true;
  }
  const prior = db.exns.get([said]);
  if (!prior) return false;
  const recipient = ipexRecipient(exn, prior);
  if (!recipient) throw new ValidationError("IPEX proposal is missing its recipient.");
  validateIpexReply(prior, verb, exn.pre, recipient);
  const response = db.erpy.get([said]);
  if (response && response.qb64 !== exn.said) {
    throw new ValidationError("Prior IPEX exchange already has another accepted response.");
  }
  return true;
}

/**
 * Resolve signed recipient data, or the sender of an accepted linked predecessor.
 * Legacy admit/agree/spurn builders omit an explicit recipient. Callers loading
 * a predecessor must supply it from accepted storage; this helper does not admit it.
 */
export function ipexRecipient(exn: SerderKERI, prior?: SerderKERI): string | null {
  const rp = exn.ked?.rp;
  if (typeof rp === "string" && rp.length > 0) return rp;
  const attrs = exn.ked?.a;
  if (isRecord(attrs) && typeof attrs.i === "string" && attrs.i.length > 0) return attrs.i;
  if (prior?.said && priorSaid(exn) === prior.said) return prior.pre || null;
  return null;
}

/** The legacy route family serves only KERI v1 exchanges, answers and priors alike. */
function isLegacyIpex(serder: SerderKERI): boolean {
  return serder.pvrsn.major === 1;
}

function priorSaid(serder: SerderKERI): string {
  const prior = serder.ked?.p;
  return typeof prior === "string" ? prior : "";
}

function ipexVerbForRoute(route: string): IpexVerb | null {
  const parts = route.split("/");
  if (parts.length !== 3 || parts[0] !== "" || parts[1] !== "ipex") {
    return null;
  }
  const verb = parts[2];
  return isIpexVerb(verb) ? verb : null;
}

/** Whether the accepted or retained exchange `said` is `origin` itself or answers it. */
export function concernsExchange(db: Baser, said: string, origin: string): boolean {
  return said === origin || db.exns.get([said])?.sad?.p === origin;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
