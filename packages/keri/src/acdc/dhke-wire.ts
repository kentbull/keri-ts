/**
 * What a local group's DH owner (`dhking.ts`) and an individual's (`dhke-individual.ts`) share: the messages and their
 * checks, the derivation, and which Grant a round may run under.
 *
 * cesr-ts owns the derivations as salt suites; this module validates the wire material and derives with the HKDF suite
 * `S1`, which is a local profile and not a KERI standard. Nothing here keeps state or writes a store.
 */
import {
  bytesEqual,
  DhkeKeyPair,
  type DhkeTranscript,
  Matter,
  MtrDex,
  ParserError,
  Prefixer,
  Saider,
  SALT_SUITE_S1,
  Salter,
  type SerderKERI,
  x25519PublicKey,
} from "cesr-ts";
import type { ExchangeInput, Exchanger } from "../app/exchanges/exchanging.ts";
import type { Hab } from "../app/identity/habbing.ts";
import type { KeriDispatchEnvelope } from "../core/dispatch.ts";
import { ValidationError } from "../core/errors.ts";
import { verifyKramSignatures } from "../core/mailbox/kram-signatures.ts";
import { QUERY_ANSWER_LIMIT_MS, type QueryRequest } from "../core/requests.ts";
import type { Baser } from "../db/basing.ts";
import { grantTransactionId } from "./dhke-rounds.ts";
import type { RegistryStore } from "./registering.ts";

/** The route of a DH query and of its reply. */
export const DHKE_ROUTE = "/ipex/dhke";

/** Exact context bound by the HKDF suite, and which side of it the local key is on. */
export interface DhkeContext extends DhkeTranscript {
  role: "issuer" | "issuee";
}

/** Parse exactly one qualified primitive; decoder failures are caller-input refusals here. */
function canonical<T extends Matter>(value: unknown, ctor: new(args: { qb64: string }) => T): T {
  if (typeof value !== "string" || !value) throw new ValidationError("Expected canonical CESR material");
  try {
    const material = new ctor({ qb64: value });
    if (new Matter({ raw: material.raw, code: material.code }).qb64 !== value) {
      throw new ValidationError("Noncanonical or trailing CESR material");
    }
    return material;
  } catch (error) {
    if (error instanceof ParserError) throw new ValidationError("Invalid CESR material", { cause: error });
    throw error;
  }
}

/** Decode canonical CESR C public material; the agreement primitive checks contribution. */
export function decodePublicKey(value: unknown): Uint8Array {
  const key = canonical(value, Matter);
  if (key.code !== MtrDex.X25519 || key.raw.length !== 32) throw new ValidationError("Expected X25519 public key");
  return key.raw;
}

/** Generate a fresh agreement scalar, independent of every signing key. */
export function generateKeyPair(): { privateKey: Uint8Array; publicKey: string } {
  const privateKey = crypto.getRandomValues(new Uint8Array(32));
  return { privateKey, publicKey: publicKeyOf(privateKey) };
}

/** The qualified public key of an agreement scalar. */
export function publicKeyOf(privateKey: Uint8Array): string {
  return new Matter({ raw: x25519PublicKey(privateKey), code: MtrDex.X25519 }).qb64;
}

/** Derive one Salt128; malformed context, wrong local keys and low-order peers refuse. */
export function deriveRoot(privateKey: Uint8Array, context: DhkeContext): Salter {
  const { role, xid, grant, registry, issuer, issuee, issuerPublicKey, issueePublicKey } = context;
  if (!(privateKey instanceof Uint8Array) || privateKey.length !== 32 || !["issuer", "issuee"].includes(role)) {
    throw new ValidationError("Expected role and 32-byte ephemeral private key");
  }
  for (const value of [xid, grant, registry]) canonical(value, Saider);
  for (const value of [issuer, issuee]) canonical(value, Prefixer);
  const issuerKey = decodePublicKey(issuerPublicKey), issueeKey = decodePublicKey(issueePublicKey);
  const own = role === "issuer" ? issuerKey : issueeKey, peer = role === "issuer" ? issueeKey : issuerKey;
  const pair = new DhkeKeyPair(privateKey);
  if (!bytesEqual(pair.publicKey, own)) throw new ValidationError("Local ephemeral key mismatch");
  const secret = SALT_SUITE_S1.agree(pair, peer, context);
  if (secret === null) throw new ValidationError("Noncontributory X25519 public key");
  return new Salter({ raw: secret, code: MtrDex.Salt_128 });
}

/** The Grant `hab` takes part in, with its parties, transaction and registry scope. */
export interface GrantScope {
  input: ExchangeInput;
  issuer: string;
  issuee: string;
  xid: string;
  registries: readonly string[];
}

/** The parties and transaction a Grant names. */
export type GrantParties = Pick<GrantScope, "issuer" | "issuee" | "xid">;

/** The parties and transaction of a Grant `hab` takes part in, or null when it is not a DH party of it. */
export function grantParties(hab: Hab, input: ExchangeInput): GrantParties | null {
  const message = input.serder, issuer = message.pre!, issuee = message.sad!.ri;
  const xid = grantTransactionId(message);
  return typeof xid === "string" && typeof issuee === "string" && issuer !== issuee
      && [issuer, issuee].includes(hab.pre!)
    ? { issuer, issuee, xid }
    : null;
}

/** Resolve the pending Grant `hab` may start DH for, or the reason it cannot. Reads only; creates no approval. */
export function freshScope(hab: Hab, exc: Exchanger, grant: string): GrantScope | string {
  const input = exc.retainedInput(grant, { pending: true });
  if (!input) return "DH requires an authenticated pending Grant";
  const parties = grantParties(hab, input);
  if (!parties) return "Local habitat is not a DH party";
  const context = exc.pendingGrant(grant, { ...parties, sender: parties.issuer, recipient: parties.issuee });
  if (!context) return "DH requires authenticated fresh registry scope";
  return { input, ...parties, registries: [...context.registries] };
}

/**
 * Whether `registry` has no committed state: its head is still the inception and no update is escrowed.
 * A staged update waits in the missing-anchor or out-of-order escrow under its registry until the issuer's
 * anchor is accepted, and an accepted one moves the head, so two keyed reads bounded by this registry
 * decide it. Only then can a retained root be unused, because every derivation from a root, and every copy
 * of it to another member (which `RegistryRoot` authorizes only for an accepted, issuer-anchored update),
 * starts from a staged or accepted update. A remote update escrowed for this registry also counts, which
 * is the conservative side.
 */
export function registryUncommitted(registryStore: RegistryStore, registry: string): boolean {
  if (registryStore.headEvent(registry)?.ilk !== "rip") return false;
  for (const table of [registryStore.baser.maes, registryStore.baser.ooes]) {
    for (const _ of table.getTopItemIter(registry)) return false;
  }
  return true;
}

/** The fields of a DH query's `q` or reply's `a`; key material is checked separately. */
export interface DhkeParameters {
  x: string;
  pk: Record<string, unknown>;
}

/** Where a message carries its DH parameters: a query's `q`, or a reply's `a`. */
export type DhkeField = "q" | "a";

/** Delivery of signed wire; sign asks members to review/contribute, never authorizes them. */
export interface DhkeOutgoing {
  kin: "query" | "reply" | "sign";
  dest: string;
  msg: Uint8Array;
}

/** The unvalidated transaction id a DH query or reply names. */
export function transactionOf({ ilk, sad }: SerderKERI): unknown {
  const data = (ilk === "rpy" ? sad?.a : sad?.q) as { x?: unknown } | undefined;
  return data?.x;
}

/**
 * The parameters of a DH query (`q`) or reply (`a`), in any body kind a KERI message may have. Only the exact message
 * contract is decoded here; the round decides whether the message is wanted.
 */
export function dhkeParameters(serder: SerderKERI, field: DhkeField): DhkeParameters {
  const data = serder.sad?.[field];
  if (
    !serder.verify() || serder.pvrsn.major !== 2 || serder.pvrsn.minor !== 0 || serder.route !== DHKE_ROUTE
    || !data || typeof data !== "object" || Array.isArray(data)
    || Object.keys(data).sort().join() !== "pk,x" || !("x" in data) || typeof data.x !== "string"
    || !("pk" in data) || !data.pk || typeof data.pk !== "object" || Array.isArray(data.pk)
  ) {
    throw new ValidationError("Invalid DH message shape");
  }
  return data as DhkeParameters;
}

/** The sender's public key for each registry, when the message names exactly `registries`. */
export function peerKeys(data: DhkeParameters, registries: readonly string[]): Record<string, string> {
  const entries = Object.entries(data.pk);
  const isWholeScope = entries.length === registries.length && entries.every(([regid]) => registries.includes(regid));
  if (!isWholeScope) throw new ValidationError("DH registry scope differs from the selected Grant");
  const keys: Record<string, string> = {};
  for (const [registry, key] of entries) {
    decodePublicKey(key);
    keys[registry] = key as string;
  }
  return keys;
}

/** The query for the key state a sender signed under and this store lacks, or null when it has all it needs. */
export function missingKeyState(db: Baser, { serder, tsgs }: KeriDispatchEnvelope): QueryRequest | null {
  const kever = db.getKever(serder.pre!, { refresh: true });
  if (!kever) return null;
  const known = BigInt(kever.lastEst.s);
  const newer = tsgs.find((group) => group.pre === serder.pre && group.sn > known);
  if (!newer) return null;
  const q = { s: newer.sn.toString(16) };
  return { pre: serder.pre!, route: "logs", q, answerWithinMs: QUERY_ANSWER_LIMIT_MS };
}

/**
 * What KRAM would have passed on of a query it never saw, now that the sender's key state is here: only the current
 * establishment's signatures of the sender. Null when none of them verifies.
 */
export function provenByCurrentKeys(db: Baser, envelope: KeriDispatchEnvelope): KeriDispatchEnvelope | null {
  const kever = db.getKever(envelope.serder.pre!, { refresh: true });
  if (!kever) return null;
  const verified = verifyKramSignatures(db, envelope, kever);
  return verified.kind === "verified" ? verified.envelope : null;
}
