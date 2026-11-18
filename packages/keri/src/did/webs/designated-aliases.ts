/**
 * Designated-alias ACDC support for `did:webs`.
 *
 * Responsibilities:
 * - pin the public DA schema before issuing or verifying DA credentials
 * - issue replacement DA credentials for one local AID, in the legacy VDR
 *   registry or in a public ACDC v2 registry
 * - expose the `DesignatedAliasSource` seam shared by DID documents, CESR
 *   artifacts and resolution, with legacy, v2 registry and empty sources
 */
import {
  DigDex,
  Diger,
  Ilks,
  Kinds,
  type MapperMap,
  Prefixer,
  Saider,
  type SerderACDC,
  Vrsn_2_0,
} from "cesr-ts";
import type { Operation } from "effection";
import type { RegistryAuthor } from "../../acdc/authoring.ts";
import { registryHeadIsCurrent, vet } from "../../acdc/regeventing.ts";
import type { RegistryStore } from "../../acdc/registering.ts";
import type { Regery as AcdcRegery, Registry as AcdcRegistry } from "../../acdc/registraring.ts";
import { validateSchema as validateAcdcSchema } from "../../acdc/scheming.ts";
import type { Hab, Habery } from "../../app/identity/habbing.ts";
import type { WitnessAuthMap } from "../../app/witness/receipting.ts";
import { ValidationError } from "../../core/errors.ts";
import { messagize } from "../../core/protocol-serialization.ts";
import { Schemer } from "../../core/scheming.ts";
import type { Baser } from "../../db/basing.ts";
import { makeNowIso8601 } from "../../time/mod.ts";
import {
  Credentialer,
  CredentialWallet,
  Regery,
  Registry,
  serializeCredential,
} from "../../vdr/credentialing.ts";
import DESIGNATED_ALIASES_SCHEMA_RESOURCE from "./designated-aliases-public-schema.json" with { type: "json" };
import REGISTRY_DESIGNATED_ALIASES_SCHEMA_RESOURCE from "./designated-aliases-v2-schema.json" with { type: "json" };
import { isDidString, parseDid } from "./dids.ts";

export const DESIGNATED_ALIASES_SCHEMA_SAID = "EN6Oh5XSD5_q2Hgu-aqpdfbVepdpYpFlgz6zvJL5b_r5";

/**
 * Provisional ACDC v2 designated-aliases schema (`designated-aliases-v2-schema.json`).
 *
 * The pinned v1 schema requires `ri` and forbids other properties, so a v2 ACDC (which carries
 * `rd`) cannot satisfy it. This SAID is minted by keri-ts and is not yet adopted by the did:webs
 * specification; it changes if the specification settles a different v2 schema.
 */
export const REGISTRY_DESIGNATED_ALIASES_SCHEMA_SAID = "EMeekrcwXpb0ZnXJlr0Zg_-ghpTSvGE_qZDIF5o-wOZM";

export const DEFAULT_DESIGNATED_ALIASES_REGISTRY_NAME = "dws-designated-aliases";

/** Transaction state of a v2 DA registry whose current ACDC designates aliases. */
export const DESIGNATED_ALIASES_ISSUED = "issued";
/** Transaction state of a v2 DA registry whose current ACDC no longer designates aliases. */
export const DESIGNATED_ALIASES_REVOKED = "revoked";

/** One accepted, active DA credential and the aliases it designates. */
export interface ActiveDesignatedAliasCredential {
  readonly creder: SerderACDC;
  readonly aliases: readonly string[];
}

/**
 * The one seam between `did:webs` projection and the registry that holds DA
 * credentials.
 *
 * Document projection reads `active`; `keri.cesr` generation appends `messages`
 * after the controller KEL and endpoint replies. A source reads accepted state
 * only: it never starts intake, schedules work or writes. An identifier with no
 * DA credentials yields an empty list from both, so its document carries no
 * `alsoKnownAs` and still resolves.
 */
export interface DesignatedAliasSource {
  /** Active DA credentials issued by `aid`, in SAID order. */
  active(aid: string): ActiveDesignatedAliasCredential[];
  /** Registry and credential replay a clean resolver needs to rebuild `active(aid)`. */
  messages(aid: string): Uint8Array[];
}

/** Registry owners a composition root may offer when selecting a DA source. */
export interface DesignatedAliasStores {
  /** Legacy (KERI 1.x VDR) registry owner; null when the runtime composes none. */
  readonly vdr: Regery | null;
  /** ACDC v2 registry services; null when the runtime composes none. */
  readonly acdc: AcdcRegery | null;
}

/** Source for a runtime that holds no DA registry: no aliases, no replay. */
export const EMPTY_DESIGNATED_ALIAS_SOURCE: DesignatedAliasSource = Object.freeze({
  active: (): ActiveDesignatedAliasCredential[] => [],
  messages: (): Uint8Array[] => [],
});

/**
 * DA credentials held in the legacy VDR registry (`vcp`/`iss`/`rev` TEL).
 *
 * Borrows the Regery; selection is by the wallet issuer/schema indexes and
 * active state is the TEL `iss`/`bis` state, as before the seam existed.
 */
export class LegacyDesignatedAliasSource implements DesignatedAliasSource {
  readonly regery: Regery;

  constructor(regery: Regery) {
    this.regery = regery;
  }

  active(aid: string): ActiveDesignatedAliasCredential[] {
    return listActiveDesignatedAliasCredentials(this.regery, aid);
  }

  /** Per credential: registry TEL, credential TEL, then the credential with its source seal. */
  messages(aid: string): Uint8Array[] {
    const reger = this.regery.reger;
    const messages: Uint8Array[] = [];
    for (const item of this.active(aid)) {
      const creder = item.creder;
      if (!creder.regid || !creder.said) {
        continue;
      }
      messages.push(...reger.clonePreIter(creder.regid));
      messages.push(...reger.clonePreIter(creder.said));
      const [clone, prefixer, number, diger] = reger.cloneCred(creder.said);
      messages.push(serializeCredential(
        clone,
        prefixer as Prefixer,
        number,
        diger as Diger,
      ));
    }
    return messages;
  }
}

/** One v2 registry that holds DA state: its key, and the active credential when every check passes. */
interface DesignatedAliasRegistry {
  readonly regk: string;
  readonly active: ActiveDesignatedAliasCredential | null;
}

/**
 * DA credentials held in public ACDC v2 registries ("Public Unblinded Blindable" mode).
 *
 * A registry holds DA state when its accepted head is a `bup` with a retained public opening
 * whose `td` names a retained ACDC of the v2 DA schema. Its credential is active only when every
 * resolver check passes, in order, failing closed to "no aliases":
 * 1. the KEL replays and anchors are witnessed, and 2. `rip.i` is the AID and the `rip` is
 * anchored, and 3. the `bup` chain is contiguous and anchored (all by `vet`);
 * 4. no KEL seal names a later ordinal of the registry than the head (`registryHeadIsCurrent`),
 * so a withheld revocation is detected; 5. the head opening vets against `bup.b`;
 * 6. `td` is the ACDC SAID and `ts` is `issued`; 7. the binding is mutual (`acdc.i`, `acdc.rd`);
 * 8. the ACDC validates against the pinned v2 DA schema.
 *
 * `messages` publishes, per DA registry, the `rip`, every `bup` with its opening (revoked ones
 * too, so a resolver can see the revocation), then the bare ACDC only while it is active. A
 * registry without public openings is never published, so other registries leak nothing.
 */
export class RegistryDesignatedAliasSource implements DesignatedAliasSource {
  readonly store: RegistryStore;
  readonly db: Baser;

  /**
   * @param store Borrowed v2 registry store holding TELs, openings and ACDC bodies.
   * @param db Borrowed accepted KEL state, with the v2 DA schema pinned.
   */
  constructor(store: RegistryStore, db: Baser) {
    this.store = store;
    this.db = db;
  }

  active(aid: string): ActiveDesignatedAliasCredential[] {
    return this.registries(aid)
      .flatMap((registry) => registry.active ? [registry.active] : [])
      .sort((left, right) => compareText(credentialSaid(left.creder), credentialSaid(right.creder)));
  }

  messages(aid: string): Uint8Array[] {
    const messages: Uint8Array[] = [];
    for (const registry of this.registries(aid)) {
      messages.push(...this.store.cloneTelIter(registry.regk));
      if (registry.active) {
        messages.push(messagize(registry.active.creder, new Uint8Array(), { gvrsn: Vrsn_2_0 }));
      }
    }
    return messages;
  }

  /** DA registries incepted by `aid`, in registry-key order. */
  private registries(aid: string): DesignatedAliasRegistry[] {
    const found: DesignatedAliasRegistry[] = [];
    for (const regk of this.store.registries(aid)) {
      const [rip, ...updates] = this.store.acceptedTel(regk);
      const head = updates.at(-1);
      const opening = head ? this.store.publicOpening(head.said!) : null;
      const creder = opening ? this.store.credential(opening.td.nonce) : null;
      if (!rip || !opening || !creder || creder.schema !== REGISTRY_DESIGNATED_ALIASES_SCHEMA_SAID) continue;
      const verified = vet({ rip, updates, db: this.db, acdc: creder, blinder: opening });
      const active = verified.kind === "verified"
          && verified.state.binding === "mutual"
          && registryHeadIsCurrent(this.db, verified.state)
          && verified.state.acdc === creder.said
          && verified.state.state === DESIGNATED_ALIASES_ISSUED
          && validateAcdcSchema(creder, this.db).kind === "valid"
        ? { creder, aliases: extractDesignatedAliases(creder) }
        : null;
      found.push({ regk, active });
    }
    return found;
  }
}

/** Serve several sources as one: `active` merged in SAID order, `messages` in source order. */
export class CombinedDesignatedAliasSource implements DesignatedAliasSource {
  readonly sources: readonly DesignatedAliasSource[];

  constructor(sources: readonly DesignatedAliasSource[]) {
    this.sources = sources;
  }

  active(aid: string): ActiveDesignatedAliasCredential[] {
    return this.sources.flatMap((source) => source.active(aid))
      .sort((left, right) => compareText(credentialSaid(left.creder), credentialSaid(right.creder)));
  }

  messages(aid: string): Uint8Array[] {
    return this.sources.flatMap((source) => source.messages(aid));
  }
}

/**
 * Select the DA source for the registry owners a composition actually has.
 *
 * @param stores Registry owners composed by the caller, usually an `AgentRuntime`.
 * @returns The legacy and/or v2 registry source, combined when both exist, otherwise the empty source.
 */
export function designatedAliasSource(stores: DesignatedAliasStores): DesignatedAliasSource {
  const sources: DesignatedAliasSource[] = [];
  if (stores.vdr) sources.push(new LegacyDesignatedAliasSource(stores.vdr));
  if (stores.acdc) sources.push(new RegistryDesignatedAliasSource(stores.acdc.store, stores.acdc.hby.db));
  if (sources.length === 0) return EMPTY_DESIGNATED_ALIAS_SOURCE;
  return sources.length === 1 ? sources[0]! : new CombinedDesignatedAliasSource(sources);
}

/** Options of {@link bindRegistryDesignatedAliases}. */
export interface BindRegistryDesignatedAliasesOptions {
  readonly alias: string;
  readonly dids: readonly string[];
  /** Local v2 registry alias; incepted on first use. */
  readonly registryName?: string;
  readonly allowExternalDid?: boolean;
  /** Transient witness codes for the anchoring KEL events. */
  readonly auths?: WitnessAuthMap;
}

/** Options of {@link revokeRegistryDesignatedAliases}. */
export interface RevokeRegistryDesignatedAliasesOptions {
  readonly alias: string;
  readonly registryName?: string;
  readonly auths?: WitnessAuthMap;
}

/** Outcome of one v2 DA registry update. */
export interface RegistryDesignatedAliasesResult {
  readonly aid: string;
  readonly registry: string;
  readonly registryName: string;
  /** SAID of the ACDC the new head names. */
  readonly credential: string;
  /** SAID of the accepted `bup`. */
  readonly event: string;
  readonly state: string;
  /** ACDC an issue replaced in the same `bup`; null on first issue and on revoke. */
  readonly replaced: string | null;
  readonly aliases: readonly string[];
}

/** Pin the provisional v2 DA schema into its concrete Baser schema cache. */
export function pinRegistryDesignatedAliasesSchema(db: Baser): Schemer {
  const schemer = new Schemer({ sed: cloneJsonObject(REGISTRY_DESIGNATED_ALIASES_SCHEMA_RESOURCE) });
  if (schemer.said !== REGISTRY_DESIGNATED_ALIASES_SCHEMA_SAID) {
    throw new ValidationError(
      `Embedded v2 designated-alias schema SAID ${schemer.said} does not match ${REGISTRY_DESIGNATED_ALIASES_SCHEMA_SAID}.`,
    );
  }
  db.schema.pin(schemer.said, schemer);
  return schemer;
}

/**
 * Designate aliases in the AID's public v2 DA registry: issue, or replace the current ACDC.
 *
 * One `bup(td = ACDC, ts = issued)` with a public opening does both: a replacement needs no
 * revocation first, because the head names exactly one ACDC. The registry is incepted on first
 * use with no custody. The ACDC is untargeted, with `rd` set to the registry. Group AIDs are
 * refused by `RegistryAuthor`.
 *
 * @param author Borrowed v2 registry author over the runtime's registry and receipt owners.
 * @param options Local alias, DIDs to designate and registry selection.
 */
export function* bindRegistryDesignatedAliases(
  author: RegistryAuthor,
  options: BindRegistryDesignatedAliasesOptions,
): Operation<RegistryDesignatedAliasesResult> {
  const hab = requireHab(author.rgy.hby, options.alias);
  const aliases = normalizeAliasList(options.dids);
  if (aliases.length === 0) {
    throw new ValidationError("At least one --did value is required.");
  }
  for (const did of aliases) {
    validateAliasDidForAid(did, hab.pre, options.allowExternalDid ?? false);
  }
  pinRegistryDesignatedAliasesSchema(author.rgy.hby.db);
  const registryName = options.registryName ?? DEFAULT_DESIGNATED_ALIASES_REGISTRY_NAME;
  yield* author.incept(registryName, hab.pre, options.auths);
  const reg = author.registry(registryName, hab.pre);
  const current = currentRegistryCredential(reg);
  const acdc = author.create(reg, {
    schema: REGISTRY_DESIGNATED_ALIASES_SCHEMA_SAID,
    attribute: Saider.saidify({ d: "", dt: makeNowIso8601(), ids: aliases }, {
      label: "d",
      code: DigDex.Blake3_256,
      kind: Kinds.json,
    }).sad as MapperMap,
    rule: designatedAliasRules() as MapperMap,
  });
  const event = yield* author.update(reg, acdc, DESIGNATED_ALIASES_ISSUED, { public: true, auths: options.auths });
  reg.store.putCredential(acdc);
  return {
    aid: hab.pre,
    registry: reg.regk!,
    registryName,
    credential: credentialSaid(acdc),
    event: event.said!,
    state: DESIGNATED_ALIASES_ISSUED,
    replaced: current?.state === DESIGNATED_ALIASES_ISSUED ? current.creder.said! : null,
    aliases,
  };
}

/**
 * Revoke the AID's current v2 designated aliases with `bup(td, ts = revoked)` and a public opening.
 *
 * @param author Borrowed v2 registry author over the runtime's registry and receipt owners.
 * @param options Local alias and registry selection.
 */
export function* revokeRegistryDesignatedAliases(
  author: RegistryAuthor,
  options: RevokeRegistryDesignatedAliasesOptions,
): Operation<RegistryDesignatedAliasesResult> {
  const hab = requireHab(author.rgy.hby, options.alias);
  pinRegistryDesignatedAliasesSchema(author.rgy.hby.db);
  const registryName = options.registryName ?? DEFAULT_DESIGNATED_ALIASES_REGISTRY_NAME;
  const reg = author.registry(registryName, hab.pre);
  const current = currentRegistryCredential(reg);
  if (current?.state !== DESIGNATED_ALIASES_ISSUED) {
    throw new ValidationError(`Registry ${registryName} has no issued designated aliases to revoke.`);
  }
  const event = yield* author.update(reg, current.creder, DESIGNATED_ALIASES_REVOKED, {
    public: true,
    auths: options.auths,
  });
  return {
    aid: hab.pre,
    registry: reg.regk!,
    registryName,
    credential: credentialSaid(current.creder),
    event: event.said!,
    state: DESIGNATED_ALIASES_REVOKED,
    replaced: null,
    aliases: [],
  };
}

interface RegistryCredentialState {
  readonly creder: SerderACDC;
  readonly state: string;
}

/** The ACDC and state the local registry head publicly names, or null before the first issue. */
function currentRegistryCredential(reg: AcdcRegistry): RegistryCredentialState | null {
  const head = reg.store.headEvent(reg.regk!);
  const opening = head?.ilk === Ilks.bup ? reg.store.publicOpening(head.said!) : null;
  const creder = opening ? reg.store.credential(opening.td.nonce) : null;
  return opening && creder ? { creder, state: opening.ts.text } : null;
}

export interface BindDesignatedAliasesOptions {
  readonly alias: string;
  readonly dids: readonly string[];
  readonly registryName?: string;
  readonly createRegistry?: boolean;
  readonly allowExternalDid?: boolean;
}

export interface BindDesignatedAliasesResult {
  readonly aid: string;
  readonly registry: string;
  readonly registryName: string;
  readonly issued: string;
  readonly revoked: readonly string[];
  readonly aliases: readonly string[];
}

/** Pin the checked public DA schema into its concrete Baser schema cache. */
export function pinDesignatedAliasesSchema(db: Baser): Schemer {
  const schemer = new Schemer({
    sed: cloneJsonObject(DESIGNATED_ALIASES_SCHEMA_RESOURCE),
  });
  if (schemer.said !== DESIGNATED_ALIASES_SCHEMA_SAID) {
    throw new ValidationError(
      `Embedded designated-alias schema SAID ${schemer.said} does not match ${DESIGNATED_ALIASES_SCHEMA_SAID}.`,
    );
  }
  db.schema.pin(schemer.said, schemer);
  return schemer;
}

/**
 * Issue a replacement DA credential for one local AID.
 *
 * Existing active DA credentials from the same issuer/schema are revoked before
 * the replacement credential is issued.
 */
export function bindDesignatedAliases(
  rgy: Regery,
  options: BindDesignatedAliasesOptions,
): BindDesignatedAliasesResult {
  const hab = requireHab(rgy.hby, options.alias);
  const aid = hab.pre;
  const aliases = normalizeAliasList(options.dids);
  if (aliases.length === 0) {
    throw new ValidationError("At least one --did value is required.");
  }
  for (const did of aliases) {
    validateAliasDidForAid(did, aid, options.allowExternalDid ?? false);
  }

  pinDesignatedAliasesSchema(rgy.hby.db);
  const reger = rgy.reger;
  const registryName = options.registryName ?? DEFAULT_DESIGNATED_ALIASES_REGISTRY_NAME;
  const registry = designatedAliasRegistry(
    rgy,
    registryName,
    hab,
    options.createRegistry ?? true,
  );

  const active = listActiveDesignatedAliasCredentials(rgy, aid);
  const revoked: string[] = [];
  for (const item of active) {
    const said = credentialSaid(item.creder);
    registryForCredential(rgy, item.creder).revoke(said);
    revoked.push(said);
  }

  const credentialer = new Credentialer(rgy.hby, {
    reger,
    vry: rgy.vry,
  });
  const creder = credentialer.create({
    registry,
    schema: DESIGNATED_ALIASES_SCHEMA_SAID,
    data: { ids: aliases },
    rules: designatedAliasRules(),
  });
  const issued = credentialer.issue(registry, creder);
  if (issued.verifierDecision.kind !== "accept") {
    throw new ValidationError(
      `Designated-alias credential was not saved: ${issued.verifierDecision.kind}.`,
    );
  }
  return {
    aid,
    registry: registry.regk ?? "",
    registryName,
    issued: credentialSaid(creder),
    revoked,
    aliases,
  };
}

/** List active, unrevoked DA credentials issued by one AID in the legacy registry. */
export function listActiveDesignatedAliasCredentials(
  regery: Regery,
  aid: string,
): ActiveDesignatedAliasCredential[] {
  const { reger, tvy } = regery;
  const wallet = new CredentialWallet(reger);
  const active: ActiveDesignatedAliasCredential[] = [];
  for (
    const said of wallet.list({
      issued: true,
      aid,
      schema: DESIGNATED_ALIASES_SCHEMA_SAID,
    }).sort()
  ) {
    const [creder] = reger.cloneCred(said);
    const state = creder.regid ? tvy.tevers.get(creder.regid)?.vcState(said) : null;
    if (!state || !isActiveCredentialState(state.et)) {
      continue;
    }
    active.push({
      creder,
      aliases: extractDesignatedAliases(creder),
    });
  }
  return active;
}

/** Extract `a.ids` from one DA credential body. */
export function extractDesignatedAliases(creder: SerderACDC): string[] {
  const attrib = creder.attrib;
  if (!isRecord(attrib)) {
    return [];
  }
  const ids = attrib.ids;
  return Array.isArray(ids)
    ? ids.filter((item): item is string => typeof item === "string")
    : [];
}

function isActiveCredentialState(et: unknown): boolean {
  return et === Ilks.iss || et === Ilks.bis;
}

function designatedAliasRules(): Record<string, unknown> {
  const rules = {
    d: "",
    aliasDesignation: {
      l: "The issuer of this ACDC designates the identifiers in the ids field as the only allowed namespaced aliases of the issuer's AID.",
    },
    usageDisclaimer: {
      l: "This attestation only asserts designated aliases of the controller of the AID, that the AID controlled namespaced alias has been designated by the controller. It does not assert that the controller of this AID has control over the infrastructure or anything else related to the namespace other than the included AID.",
    },
    issuanceDisclaimer: {
      l: "All information in a valid and non-revoked alias designation assertion is accurate as of the date specified.",
    },
    termsOfUse: {
      l: "Designated aliases of the AID must only be used in a manner consistent with the expressed intent of the AID controller.",
    },
  };
  return Saider.saidify(rules, {
    label: "d",
    code: DigDex.Blake3_256,
    kind: Kinds.json,
  }).sad;
}

function validateAliasDidForAid(
  did: string,
  aid: string,
  allowExternalDid: boolean,
): void {
  if (!isDidString(did)) {
    throw new ValidationError(`Alias ${did} is not a DID.`);
  }
  let parsed;
  try {
    parsed = parseDid(did);
  } catch {
    if (allowExternalDid) {
      return;
    }
    throw new ValidationError(
      `Unsupported DID alias ${did}; pass --allow-external-did to self-attest opaque DID methods.`,
    );
  }
  if (parsed.aid !== aid) {
    throw new ValidationError(
      `Alias ${did} embeds AID ${parsed.aid}, expected ${aid}.`,
    );
  }
}

function normalizeAliasList(dids: readonly string[]): string[] {
  return [...new Set(dids.map((did) => did.trim()).filter((did) => did.length > 0))].sort();
}

function registryForCredential(
  rgy: Regery,
  creder: SerderACDC,
): Registry {
  const regid = creder.regid;
  for (const registry of rgy.registries.values()) {
    if (registry.regk === regid) {
      return registry;
    }
  }
  throw new ValidationError(`Registry ${regid ?? "<missing>"} not found for DA credential ${credentialSaid(creder)}.`);
}

function designatedAliasRegistry(
  rgy: Regery,
  registryName: string,
  hab: Hab,
  createRegistry: boolean,
): Registry {
  let registry = rgy.registryByName(registryName);
  if (registry) {
    if (registry.hab.pre !== hab.pre) {
      throw new ValidationError(
        `Registry ${registryName} belongs to ${registry.hab.pre}, not ${hab.pre}.`,
      );
    }
    return registry;
  }

  rgy.loadRegistries();
  registry = rgy.registryByName(registryName);
  if (registry) {
    if (registry.hab.pre !== hab.pre) {
      throw new ValidationError(
        `Registry ${registryName} belongs to ${registry.hab.pre}, not ${hab.pre}.`,
      );
    }
    return registry;
  }

  if (!createRegistry) {
    throw new ValidationError(`Registry ${registryName} not found.`);
  }
  return rgy.makeRegistry(registryName, hab);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function credentialSaid(creder: SerderACDC): string {
  if (!creder.said) {
    throw new ValidationError("Credential is missing SAID.");
  }
  return creder.said;
}

function requireHab(hby: Habery, alias: string): Hab {
  const hab = hby.habByName(alias);
  if (!hab?.pre) {
    throw new ValidationError(`No local AID found for alias ${alias}.`);
  }
  return hab;
}

function cloneJsonObject(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
