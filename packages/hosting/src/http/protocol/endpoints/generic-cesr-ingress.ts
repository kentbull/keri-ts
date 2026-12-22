/**
 * Generic CESR POST/PUT ingress for the Tufa HTTP edge.
 *
 * Explicit routes are classified before this module runs. This handler owns
 * the remaining raw CESR traffic and decides whether it belongs to local
 * witness ingestion, mailbox SSE query streaming, or normal runtime ingress.
 * Runtime ingress addressed to a hosted endpoint is dispatched once (the
 * agent's own ingest) and then offered once to `keepRawArrival`, which keeps
 * a copy for the identifiers that authorized that endpoint as their agent.
 */
import { Ilks, parse, ParserError, type SerderKERI } from "cesr-ts";
import { call, ensure, type Operation, run } from "effection";
import {
  drainWitnessCues,
  type HostedRouteResolution,
  isCesrContentType,
  isKramLateReason,
  keepRawArrival,
  type KramLateReason,
  requestBytes,
  rethrowCleanupFailure,
  ValidationError,
} from "keri-ts/runtime";
import { jsonNoContentResponse, textResponse } from "../responses.ts";
import { drainRuntimeCues } from "../runtime-bridge.ts";
import type { CesrIngressRoute, ProtocolRequestContext, ProtocolRoute } from "../types.ts";

/** No hosted endpoint matched this generic ingress request. */
const NONE_HOSTED_ROUTE: HostedRouteResolution = {
  kind: "none",
  endpoint: null,
  relativePath: null,
};

/** Classify generic POST/PUT CESR ingress after all explicit HTTP routes. */
export function classifyGenericCesrIngressRoute(
  context: ProtocolRequestContext,
): ProtocolRoute | null {
  if (
    !context.runtime || (context.method !== "POST" && context.method !== "PUT")
  ) {
    return null;
  }
  if (context.genericIngress?.kind === "ambiguous") {
    return {
      kind: "ambiguousHostedPath",
      message: "Ambiguous hosted endpoint path",
    };
  }
  return {
    kind: "genericCesrIngress",
    hosted: context.genericIngress ?? NONE_HOSTED_ROUTE,
  };
}

/**
 * Decide how one inspected CESR request should be ingested.
 *
 * This is the explicit replacement for the old inline witness-root boolean.
 */
export function classifyCesrIngressRoute(
  context: ProtocolRequestContext,
  hosted: HostedRouteResolution,
  serder: Pick<SerderKERI, "ilk" | "route" | "ked">,
): CesrIngressRoute {
  const mailboxAid = hosted.kind === "one"
    ? hosted.endpoint?.eid ?? null
    : null;
  const witnessHab = context.policy.witnessHab;

  if (
    witnessHab
    && hosted.kind === "one"
    && hosted.endpoint?.eid === witnessHab.pre
    && serder.ilk !== Ilks.qry
    && serder.ilk !== Ilks.exn
  ) {
    // Witness-hosted events are accepted locally by the witness processor, but
    // witness `qry` and peer `exn` traffic still belongs to runtime routing.
    return { kind: "witnessLocalIngress", witnessHab };
  }

  if (serder.ilk === Ilks.qry && serder.route === "mbx") {
    const query = serder.ked?.q as Record<string, unknown> | undefined;
    const pre = typeof query?.i === "string" ? query.i : null;
    return {
      kind: "mailboxQueryStream",
      mailboxAid,
      pre,
      topics: query?.topics,
    };
  }

  return { kind: "runtimeIngress", mailboxAid };
}

/** Return the mailbox stream correlated with this already-authorized query. */
function querySseResponse(
  context: ProtocolRequestContext,
  said: string | null,
): Response {
  if (!said) {
    return textResponse("Query is missing said", 400);
  }
  return new Response(
    context.runtime!.mailboxDirector.streamQueryResponse(said),
    {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "close",
      },
    },
  );
}
/** Run one request in a single owned Effection task and join it on disconnect. */
export async function handleGenericCesrIngress(
  context: ProtocolRequestContext,
  hosted: HostedRouteResolution,
): Promise<Response> {
  if (!isCesrContentType(context.req.headers.get("content-type"))) {
    await context.req.body?.cancel();
    return textResponse("Unacceptable content type.", 406);
  }
  let response: Response | undefined, operationFailure: { error: unknown } | undefined;
  const task = run(function*() {
    try {
      response = yield* call(() => ingest(context, hosted, (value) => response = value));
      return response;
    } catch (error) {
      operationFailure = { error };
      throw error;
    }
  });
  let stopping: Promise<void> | undefined;
  /** Own one halt and join its cleanup; notification observes but never consumes its failure. */
  const stop = () => {
    stopping ??= Promise.resolve(task.halt());
    void stopping.catch(() => {});
  };
  context.req.signal.addEventListener("abort", stop, { once: true });
  if (context.req.signal.aborted) stop();
  let primary: { error: unknown } | undefined;
  const cleanup: unknown[] = [];
  const note = (error: unknown) => {
    if (!cleanup.includes(error)) cleanup.push(error);
  };
  let haltedCleanly = false;
  try {
    await task;
  } catch (error) {
    primary = { error };
  } finally {
    context.req.signal.removeEventListener("abort", stop);
    try {
      await (stopping ?? Promise.resolve(task.halt()));
      haltedCleanly = true;
    } catch (error) {
      note(error);
    }
    // Failure may precede reader acquisition; cancellation failure is still this owner's responsibility.
    if (context.req.body && !context.req.body.locked) {
      try {
        await context.req.body.cancel();
      } catch (error) {
        if (error !== context.req.signal.reason) {
          note(error);
        }
      }
    }
  }
  const ownCancellation = context.req.signal.aborted && stopping && haltedCleanly
    && (!operationFailure || operationFailure.error === context.req.signal.reason);
  if (primary && !ownCancellation) {
    const error = primary.error;
    if (!context.req.signal.aborted && !cleanup.length) {
      if (error instanceof ParserError || error instanceof ValidationError) return textResponse(error.message, 400);
    }
    if (!cleanup.includes(error)) cleanup.unshift(error);
  }
  // Published output is independent of ingress. A late abort must close it outside status/error mapping.
  if (response && (context.req.signal.aborted || cleanup.length)) {
    try {
      await response.body?.cancel();
    } catch (error) {
      note(error);
    }
  }
  if (cleanup.length === 1) throw cleanup[0];
  if (cleanup.length) throw new AggregateError(cleanup, "HTTP ingress cleanup failed");
  return context.req.signal.aborted ? textResponse("Request cancelled", 408) : response!;
}
/**
 * Parse on demand, dispatch each completed child, and retain only the final response query.
 *
 * @param context Request context owning body parsing and response lifetime.
 * @param hosted Selected hosted endpoint/provenance for this request.
 * @param publish Synchronous response-publication callback for the request owner; invoked while response resources remain live.
 * @returns Request-owned response; ordinary queries acknowledge intake and the final authorized mailbox query may stream.
 */
function* ingest(
  context: ProtocolRequestContext,
  hosted: HostedRouteResolution,
  publish: (response: Response) => void,
): Operation<Response> {
  const runtime = context.runtime!;
  let seen = false;
  // Only `timeliness`, `lifetime` and `unknownThread` are reported to the sender (as 422), because KRAM decides
  // them solely after a current-key signature or anchored seal verified (kram-staging.ts); the sender is therefore
  // authenticated. Accepted and replayed messages both still answer 204, so the status is not a replay
  // oracle for an unauthenticated prober, and no deadline or clock detail is disclosed. Every other drop or
  // pending decision (`replay`, `authentication`, `missing`, `pending`, `timestamp`) keeps the 204 ack.
  // Divergence: KERIpy `HttpEnd.on_post` (indirecting.py) always answers 204.
  let late: KramLateReason | undefined;
  let query: { serder: SerderKERI; mailbox: boolean; authorized: boolean; transportOnly?: boolean } | undefined;
  // Close and join the request parser before publishing a mailbox response.
  yield* call(function*() {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, context.req.signal]);
    try {
      signal.throwIfAborted();
      const frames = parse(requestBytes(context.req, { signal }));
      let pending: ReturnType<typeof frames.next> | undefined;
      // The earlier resource joins the read after processing children stop.
      yield* ensure(function*() {
        try {
          if (pending) {
            try {
              yield* call(() => pending!);
            } catch (error) {
              rethrowCleanupFailure(error, signal);
            }
          }
        } finally {
          yield* call(() => frames.return());
        }
      });
      while (true) {
        signal.throwIfAborted();
        pending = frames.next();
        let result: Awaited<typeof pending>;
        try {
          result = yield* call(() => pending!);
        } catch (error) {
          pending = undefined;
          throw error;
        }
        pending = undefined;
        signal.throwIfAborted();
        if (result.done) break;
        const frame = result.value;
        yield* call(function*() {
          query = undefined;
          late = undefined;
          seen = true;
          const serder = frame.body as SerderKERI;
          const route = classifyCesrIngressRoute(context, hosted, serder);
          if (serder.ilk === Ilks.qry) {
            query = {
              serder,
              mailbox: route.kind === "mailboxQueryStream",
              authorized: false,
            };
          }
          const { decision, mailboxQueryAuthorized } = yield* runtime.protocol.dispatch(frame, {
            local: route.kind === "witnessLocalIngress",
            mailboxAid: route.kind === "witnessLocalIngress" ? hosted.endpoint?.eid : route.mailboxAid,
          });
          const drain = () =>
            route.kind === "witnessLocalIngress"
              ? drainWitnessCues(runtime, route.witnessHab, runtime.cues)
              : drainRuntimeCues(runtime, context.policy.serviceHab, runtime.cues);
          // Before anything can suspend: the cue worker reads the same Deck and would take this input's cues.
          yield* drain();
          if (decision?.kind === "drop" && isKramLateReason(decision.reason)) late = decision.reason;
          // Each frame of a request body is its own arrival; a `/fwd` child enters through the reactor, never here.
          if (route.kind === "runtimeIngress" && route.mailboxAid) {
            yield* keepRawArrival(runtime.mailboxDirector, { frame, hostAid: route.mailboxAid, decision });
          }
          if (query) {
            // SAIDs exclude attachments: authorize this exact envelope, not an older query cue.
            query.transportOnly = decision?.kind === "drop"
              && (decision.reason === "missingProcessor" || decision.reason === "replay")
              && !["logs", "ksn", "mbx", "tels", "tsn"].includes(query.serder.route ?? "");
            query.authorized = decision?.kind !== "drop" && decision?.kind !== "pending"
              && decision?.kind !== "missing"
              && (!query.mailbox || mailboxQueryAuthorized);
          }
          yield* runtime.protocol.processEscrowsOnce();
          yield* drain();
        });
      }
    } finally {
      controller.abort();
    }
  });
  if (!seen) return textResponse("Invalid CESR request", 400);
  if (!query) return late ? textResponse(`KRAM refused message: ${late}`, 422) : jsonNoContentResponse();
  // Unhandled or cached-replayed custom queries acknowledge transport only; no protocol work is authorized.
  if (query.transportOnly) return jsonNoContentResponse();
  if (!query.authorized) return textResponse("Query requester is not authorized", 403);
  if (query.mailbox) {
    const response = querySseResponse(context, query.serder.said ?? null);
    publish(response);
    return response;
  }
  return jsonNoContentResponse();
}
