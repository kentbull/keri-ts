/**
 * Verified `did:webs` resolution.
 *
 * Resolution succeeds only when hosted `did.json` matches the DID document
 * regenerated from the fetched `keri.cesr` KERI/VDR stream.
 */
import type { HttpStreamResponse } from "../../app/transport/http-client.ts";
import { TransportError } from "../../app/transport/transport-error.ts";

import { call, type Operation } from "effection";
import type { Reactor } from "../../app/protocol/reactor.ts";
import { abortable } from "../../app/runtime/abortable.ts";
import type { RuntimeClock } from "../../app/runtime/runtime-clock.ts";
import { withinAttempt } from "../../app/transport/attempt.ts";
import { collectBytes } from "../../app/transport/byte-source.ts";
import { type HttpClient } from "../../app/transport/http-client.ts";
import { ValidationError } from "../../core/errors.ts";
import type { Regery } from "../../vdr/credentialing.ts";
import { pinDesignatedAliasesSchema } from "./designated-aliases.ts";
import { didWebsArtifactUrls, normalizeHostedDidDocument, parseDidWebs } from "./dids.ts";
import {
  type DidDocument,
  type DidResolutionResult,
  didResolutionResult,
  generateBareDidDocument,
} from "./documenting.ts";

export interface ResolveDidWebsOptions {
  readonly did: string;
  readonly metadata?: boolean;
  readonly insecureHttp?: boolean;
}

export interface ResolveDidWebsResult {
  readonly did: string;
  readonly document: DidDocument;
  readonly resolution: DidResolutionResult;
}

/**
 * Resolve one `did:webs` by fetching and verifying hosted artifacts.
 *
 * @param rgy Borrowed registry owner used to regenerate DID state.
 * @param reactor Borrowed ingress owner for fetched KERI/VDR artifacts.
 * @param http Borrowed HTTP implementation selected by composition.
 * @param clock Borrowed runtime clock that limits each artifact fetch.
 * @param options DID, resolution metadata and HTTP preference choices.
 * @returns DID document verified against accepted artifact-derived state, plus resolution metadata.
 */
export function resolveDidWebs(
  rgy: Regery,
  reactor: Reactor,
  http: HttpClient,
  clock: RuntimeClock,
  options: ResolveDidWebsOptions,
): Operation<ResolveDidWebsResult> {
  return call(() => resolveArtifacts(rgy, reactor, http, clock, options));
}

/**
 * Keep finite JSON ownership local even when a long-lived caller resolves multiple DIDs.
 *
 * @param rgy Borrowed registry owner used to regenerate DID state.
 * @param reactor Borrowed ingress owner for fetched KERI/VDR artifacts.
 * @param http Borrowed HTTP implementation selected by composition.
 * @param clock Borrowed runtime clock that limits each artifact fetch.
 * @param options DID, resolution metadata and HTTP preference choices.
 * @returns DID document verified against accepted artifact-derived state, plus resolution metadata.
 */
function* resolveArtifacts(
  rgy: Regery,
  reactor: Reactor,
  http: HttpClient,
  clock: RuntimeClock,
  options: ResolveDidWebsOptions,
): Operation<ResolveDidWebsResult> {
  const parsed = parseDidWebs(options.did);
  const urls = didWebsArtifactUrls(parsed, { scheme: "https" });
  const fallbackUrls = didWebsArtifactUrls(parsed, { scheme: "http" });
  pinDesignatedAliasesSchema(rgy.hby.db);
  const preferHttp = options.insecureHttp ?? false;
  const ordered = (httpsUrl: string, httpUrl: string) => preferHttp ? [httpUrl, httpsUrl] : [httpsUrl, httpUrl];
  yield* fetchArtifact(
    http,
    clock,
    ordered(urls.keriCesr, fallbackUrls.keriCesr),
    (response) => reactor.process((signal) => response.body(signal), { local: false }),
  );
  // EOF and parser cleanup precede convergence and any claim of a complete DID.
  yield* reactor.protocol.processEscrowsOnce();
  // Preserve the second convergence turn previously run after settleRuntimeIngress's own pass.
  yield* reactor.protocol.processEscrowsOnce();
  const expected = generateBareDidDocument(rgy.hby, rgy, parsed.canonical);
  const bytes = yield* fetchArtifact(
    http,
    clock,
    ordered(urls.didJson, fallbackUrls.didJson),
    (response) => abortable((signal) => collectBytes(response.body(signal))),
  );
  let hosted: unknown;
  try {
    hosted = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ValidationError(`Unable to parse DID JSON: ${error.message}`);
  }
  const hostedDocument = hostedDidDocument(hosted);
  const normalized = normalizeHostedDidDocument(hostedDocument, parsed.canonical);
  assertSameDocument(expected, normalized);
  const resolution = didResolutionResult(expected);
  return {
    did: parsed.canonical,
    document: expected,
    resolution,
  };
}

/** Reads one artifact's body while its response is open. */
type ArtifactReader<T> = (response: HttpStreamResponse) => Operation<T>;

/**
 * Fetch one artifact, trying its URLs in order, each within the limit of one network attempt.
 *
 * Another URL is tried only while no answer has started: a body that fails or stalls never starts another attempt.
 *
 * @param http Borrowed HTTP implementation selected by composition.
 * @param clock Borrowed runtime clock that limits each attempt.
 * @param urls Artifact URLs in order of preference.
 * @param read Consumes the body of the first successful response.
 * @returns What `read` returned.
 * @throws The last opening TransportError or refused status when no URL answers; body, parser and cleanup failures.
 */
function* fetchArtifact<T>(
  http: HttpClient,
  clock: RuntimeClock,
  urls: readonly string[],
  read: ArtifactReader<T>,
): Operation<T> {
  let lastError: unknown;
  for (const url of urls) {
    let answered = false;
    // Each unsuccessful attempt finishes cleanup before another URL is tried.
    try {
      return yield* withinAttempt(clock, http, function*(limited) {
        const response = yield* limited.open(url);
        if (!response.ok) throw new ArtifactRefusal(`Unable to fetch ${url}: HTTP ${response.status}.`);
        answered = true;
        return yield* read(response);
      });
    } catch (error) {
      const tryNext = !answered && (error instanceof TransportError || error instanceof ArtifactRefusal);
      if (!tryNext) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

/** An artifact host answered with a status other than success. */
class ArtifactRefusal extends ValidationError {}

function hostedDidDocument(value: unknown): DidDocument {
  if (!isRecord(value)) {
    throw new ValidationError("Hosted did.json must be a JSON object.");
  }
  const maybeDocument = isRecord(value.didDocument) ? value.didDocument : value;
  if (typeof maybeDocument.id !== "string") {
    throw new ValidationError("Hosted DID document is missing id.");
  }
  return maybeDocument as DidDocument;
}

function assertSameDocument(
  expected: DidDocument,
  actual: DidDocument,
): void {
  const expectedJson = canonicalJson(expected);
  const actualJson = canonicalJson(actual);
  if (expectedJson !== actualJson) {
    throw new ValidationError(
      `Hosted did.json does not match KERI/VDR state. Expected ${expectedJson}; got ${actualJson}.`,
    );
  }
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, sortJson(item)]),
    );
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
