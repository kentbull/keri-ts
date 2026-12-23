/** Universal Resolver compatible DID route. */
import { run } from "effection";
import {
  type AgentRuntime,
  beginOobi,
  didResolutionError,
  OOBI_RESOLVE_TIMEOUT_MS,
  parseDidKeriIdentifier,
  resolveDidKeri,
  type ResolveDidKeriResult,
  resolveDidWebs,
  type ResolveDidWebsResult,
  waitForOobi,
} from "keri-ts/runtime";
import type { ProtocolRequestContext, ProtocolRoute } from "../types.ts";

const IDENTIFIERS_PREFIX = "/1.0/identifiers/";

/** Classify `/1.0/identifiers/{did}` requests. */
export function classifyDidResolutionRoute(
  context: ProtocolRequestContext,
): ProtocolRoute | null {
  if (context.method !== "GET" || !context.pathname.startsWith(IDENTIFIERS_PREFIX)) {
    return null;
  }
  const encoded = context.pathname.slice(IDENTIFIERS_PREFIX.length);
  if (encoded.length === 0) {
    return null;
  }
  return { kind: "didResolution", did: decodeDidIdentifierPath(encoded) };
}

/**
 * Wait until each introduction this request queued has ended, all under one deadline. It waits on these URLs' own
 * records, not on unrelated pending runtime work.
 *
 * @throws When the deadline passes first, or when the client goes away.
 */
async function introduced(runtime: AgentRuntime, oobis: readonly string[], signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const task = run(function*() {
    const { hby, clock, results } = runtime, deadline = clock.now() + OOBI_RESOLVE_TIMEOUT_MS;
    for (const url of oobis) {
      const timeoutMs = Math.max(0, deadline - clock.now());
      const { outcome } = yield* waitForOobi(results, { db: hby.db }, url, { timeoutMs });
      if (outcome === "timed-out") {
        throw new Error(`DID introductions did not resolve within ${OOBI_RESOLVE_TIMEOUT_MS}ms.`);
      }
    }
  });
  const stop = () => {
    void task.halt().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    await task;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/**
 * Handle one Universal Resolver request.
 *
 * @param context Request-owned host context with the configured runtime/registry.
 * @param did Requested DID to resolve and verify.
 * @returns HTTP resolution response based on accepted KERI/VDR state.
 */
export async function handleDidResolutionRoute(
  context: ProtocolRequestContext,
  did: string,
): Promise<Response> {
  const meta = wantsResolutionResult(context.req, context.url);
  if (!context.runtime) {
    return jsonResponse(
      didResolutionError("internalError", "DID resolver runtime is not available."),
      500,
    );
  }
  try {
    const oobis = context.url.searchParams.getAll("oobi");
    let result: ResolveDidKeriResult | ResolveDidWebsResult | null = null;
    if (did.startsWith("did:webs:") || did.startsWith("did:web:")) {
      const rgy = context.runtime.vdr;
      if (!rgy) throw new Error("Legacy credential registry is unavailable in this runtime.");
      result = await run(() =>
        resolveDidWebs(rgy, context.runtime!.reactor, context.runtime!.http, context.runtime!.clock, {
          did,
          metadata: meta,
          insecureHttp: context.policy.dwsInsecureHttp ?? false,
        })
      );
    } else if (did.startsWith("did:keri:")) {
      const canonical = parseDidKeriIdentifier(did).canonical;
      const rgy = context.runtime.vdr;
      if (!rgy) throw new Error("Legacy credential registry is unavailable in this runtime.");
      // The host owns workers. This request only queues introductions and observes state.
      for (const oobi of oobis) beginOobi({ oobiery: context.runtime.oobiery }, oobi);
      await introduced(context.runtime, oobis, context.req.signal);
      result = resolveDidKeri(context.runtime.hby, rgy, canonical);
    }
    if (!result) {
      return jsonResponse(
        didResolutionError("methodNotSupported", `Unsupported DID method for ${did}.`),
        meta ? 200 : 400,
      );
    }
    return jsonResponse(
      meta ? result.resolution : result.document,
      200,
      meta ? "application/did-resolution+json" : "application/did+json",
    );
  } catch (error) {
    return jsonResponse(
      didResolutionError(
        "notFound",
        error instanceof Error ? error.message : String(error),
      ),
      meta ? 200 : 404,
    );
  }
}

function wantsResolutionResult(req: Request, url: URL): boolean {
  if (url.searchParams.get("meta") === "true") {
    return true;
  }
  return (req.headers.get("accept") ?? "").toLowerCase().includes("application/did-resolution");
}

function decodeDidIdentifierPath(encoded: string): string {
  if (encoded.startsWith("did:")) {
    return encoded;
  }
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded.startsWith("did:") ? decoded : encoded;
  } catch {
    return encoded;
  }
}

function jsonResponse(
  body: unknown,
  status = 200,
  contentType = "application/did+json",
): Response {
  return new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status,
    headers: { "Content-Type": contentType },
  });
}
