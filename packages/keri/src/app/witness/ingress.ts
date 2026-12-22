/** Compose witness intake, local receipt production and cue publication within the host-owned lifetime. */
import { type CesrFrame, parse } from "cesr-ts";
import { call, ensure, type Operation } from "npm:effection@^3.6.0";
import type { AgentCue } from "../../core/cues.ts";
import { type Deck } from "../../core/deck.ts";
import { type Hab } from "../identity/habbing.ts";
import type { ProtocolDispatchResult } from "../protocol/protocol-processing.ts";
import { rethrowCleanupFailure } from "../runtime/abortable.ts";
import type { AgentRuntime } from "../runtime/agent-runtime.ts";
import { promptForEndRole } from "../runtime/cue-runtime.ts";
import { chunkBytes } from "../transport/byte-source.ts";

/** Return the active wire-message habitat or `null` when selection is ambiguous. */
function cueHab(runtime: AgentRuntime, serviceHab?: Hab): Hab | null {
  if (serviceHab) {
    return serviceHab;
  }
  const habitats = runtime.hby.habs.values();
  const first = habitats.next();
  return first.done || !habitats.next().done ? null : first.value;
}

/** Whether producing what a witness cue asks for signs something with the witness habitat. */
function needsSignature(cue: AgentCue): boolean {
  return cue.kin === "receipt" || cue.kin === "witness" || cue.kin === "reply";
}

/** Whether the witness habitat answers this cue; every other cue belongs to the cue router. */
function isWitnessWork(cue: AgentCue): boolean {
  return needsSignature(cue) || cue.kin === "replay" || cue.kin === "query" || cue.kin === "stream";
}

/** Whether the cue asks for the receipt of the event `said`. */
function isReceiptOf(cue: AgentCue, said: string | null): boolean {
  return (cue.kin === "receipt" || cue.kin === "witness") && said !== null && cue.serder.said === said;
}

/** How one witness cue drain treats the cues it finds. */
export interface WitnessDrainOptions {
  /** SAID of the event whose receipt the caller returns itself: that receipt is signed and stored, but not sent. */
  answered?: string | null;
}

/**
 * Route the witness cues present now with the hosted witness habitat.
 *
 * - the Deck is shared, so it may hold cues of other inputs, such as the replay an escrowed query was waiting for;
 *   they are sent like any other
 * - a cue the witness does not answer (a saved key state, a KRAM refusal, the router's own packet) stays on the Deck
 *   for the cue router; removing it here would lose it
 * - an accepted mailbox end role prompts the KEL publisher and poller, as the cue router does
 * - this only admits work: Poster and the query sender own network delivery
 *
 * @param runtime Borrowed composed runtime; caller owns its worker and store lifetime.
 * @param serviceHab Optional hosted witness signer; absent selection must be unambiguous.
 * @param cues Exact runtime application Deck; foreign Decks are rejected.
 */
export function* drainWitnessCues(
  runtime: AgentRuntime,
  serviceHab: Hab | undefined,
  cues: Deck<AgentCue>,
  { answered = null }: WitnessDrainOptions = {},
): Operation<void> {
  if (cues !== runtime.cues) throw new RangeError("Witness cue drain requires the runtime source deck");
  const hab = cueHab(runtime, serviceHab);
  if (!hab) return;
  // `count` keeps this drain from meeting a cue it left on the Deck again.
  const count = cues.length;
  for (let index = 0; index < count; index++) {
    const cue = cues.peekHead();
    if (!cue) break;
    if (cue.kin === "endRoleSaved") {
      cues.pull();
      promptForEndRole(runtime, cue);
      continue;
    }
    const unsignable = needsSignature(cue) && !hab.canSign();
    if (unsignable) runtime.parkedCues.remember(cue, hab);
    if (unsignable || !isWitnessWork(cue)) {
      cues.pull();
      cues.append(cue);
      continue;
    }
    if (cue.kin === "query") {
      runtime.querying.enqueueCue(cue, hab);
    } else if (cue.kin === "stream") {
      runtime.mailboxDirector.retainQueryCue(cue);
    } else {
      // Signing also stores the receipt, so it runs for an answered event too.
      const msgs = [...hab.processCuesIter([cue])];
      if (!isReceiptOf(cue, answered)) runtime.respondant.enqueueMsgs(hab, cue, msgs);
    }
    cues.pull();
  }
}

/** Witness-local dispatch and existing responder delivery policy for one ingress source. */
export interface WitnessIngressOptions {
  /** Accept with witness-local semantics; default false preserves ordinary ingress policy. */
  local?: boolean;
  /** False when the caller returns the receipt of each input event itself, so it is not also sent; default true. */
  deliver?: boolean;
}

/**
 * Dispatch one frame for a hosted habitat and answer its cues with that habitat, then do the same for what an escrow
 * pass releases.
 *
 * A host uses this instead of `dispatch({ escrows: true })`, which suspends in the escrow pass with the frame's cues
 * still on the Deck the cue worker reads, so that worker would answer them with a habitat of its own choosing.
 *
 * @param runtime Borrowed composed runtime; caller owns its worker and store lifetime.
 * @param serviceHab Hosted habitat that signs the replies.
 * @param frame One complete inbound frame.
 * @param options Witness intake and local-production policy, as for processWitnessIngressSource.
 * @returns The dispatch decision for the frame.
 */
export function* settleWitnessFrame(
  runtime: AgentRuntime,
  serviceHab: Hab,
  frame: CesrFrame,
  { local = false, deliver = true }: WitnessIngressOptions = {},
): Operation<ProtocolDispatchResult> {
  const answered = deliver ? null : frame.body.said;
  const drain = () => drainWitnessCues(runtime, serviceHab, runtime.cues, { answered });
  const result = yield* runtime.protocol.dispatch(frame, { local });
  // Before anything can suspend: the cue worker reads the same Deck and would take this input's cues.
  yield* drain();
  // The full pass publishes what KEL escrows release and then suspends, so those are released and answered first.
  runtime.protocol.processKelReplyEscrowsOnce();
  yield* drain();
  yield* runtime.protocol.processEscrowsOnce();
  yield* drain();
  return result;
}

/**
 * Own one witness input and settle each frame before requesting more input.
 * Each complete frame publishes its prepared replies before requesting more input.
 * Source abort and cleanup belong to this input scope.
 *
 * @param runtime Borrowed composed runtime; caller owns its worker and store lifetime.
 * @param serviceHab Hosted witness/controller habitat used for local replies.
 * @param source Creates cancellation-aware wire input owned by this operation.
 * @param options local defaults false; deliver defaults true and governs only the receipts of the input's own events.
 */
export function* processWitnessIngressSource(
  runtime: AgentRuntime,
  serviceHab: Hab,
  source: (signal: AbortSignal) => AsyncIterable<Uint8Array>,
  { local = false, deliver = true }: WitnessIngressOptions = {},
): Operation<void> {
  yield* call(function*() {
    const controller = new AbortController();
    const signal = controller.signal;
    try {
      signal.throwIfAborted();
      const frames = parse(source(signal));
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
        yield* settleWitnessFrame(runtime, serviceHab, result.value, { local, deliver });
      }
    } finally {
      controller.abort();
    }
  });
}

/**
 * Parse and settle one inbound witness-host payload.
 *
 * This is the witness-host counterpart to generic runtime ingress.
 *
 * Responsibilities:
 * - settle one inbound CESR payload with the correct witness-local semantics
 * - immediately drain the resulting cues through the hosted witness habitat
 * - leave request-scoped receipt construction with the endpoint owner
 *
 * `local=true` is the crucial switch for the witness receipt path: accepted
 * events that list the hosted witness emit `witness` cues instead of ordinary
 * `receipt` cues.
 *
 * Durable routing rule:
 * - TCP witness ingress, witness `/receipts`, and ordinary HTTP root ingress
 *   that targets the hosted witness AID should all reach this seam when the
 *   host is acting as that witness
 * - generic runtime ingress should remain separate for mailbox streaming,
 *   `/ksn` replay publication, and other non-witness-root policies
 *
 * @param runtime Borrowed composed runtime; caller owns its worker and store lifetime.
 * @param serviceHab Hosted reply signer.
 * @param bytes Finite signed input bytes adapted to the same source path.
 * @param options Witness intake/local-production policy forwarded to processWitnessIngressSource.
 */
export function* processWitnessIngress(
  runtime: AgentRuntime,
  serviceHab: Hab,
  bytes: Uint8Array,
  options: WitnessIngressOptions = {},
): Operation<void> {
  yield* processWitnessIngressSource(
    runtime,
    serviceHab,
    (signal) => chunkBytes(bytes, { signal }),
    options,
  );
}
