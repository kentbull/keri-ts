/** Reading back what protocol processors decided somebody must do. */
import type { SerderKERI } from "../../../cesr/mod.ts";
import type { ResponseRequest } from "../../src/app/delivery/respondant.ts";
import type { Habery } from "../../src/app/identity/habbing.ts";
import type { RequestOutlets } from "../../src/app/protocol/protocol-processing.ts";
import type { AgentRuntime } from "../../src/app/runtime/agent-runtime.ts";
import { HostReporter } from "../../src/app/runtime/host-reporter.ts";
import { MemoryChangeSink } from "../../src/app/runtime/workflow-contract.ts";
import { Deck } from "../../src/core/deck.ts";
import type { AnswerRequest, AskRequest, ProtocolOutput, QueryRequest } from "../../src/core/requests.ts";

/** A processor's output that nobody but the test reads. */
export function outputDeck(): Deck<ProtocolOutput> {
  return new Deck<ProtocolOutput>();
}

/** Empty `deck` and return what was on it, in order. */
export function takeAll<T>(deck: Deck<T>): T[] {
  const taken = deck.toArray();
  deck.clear();
  return taken;
}

/** The kinds on `output`, which is left as it is. */
export function kindsOf(output: Iterable<ProtocolOutput>): string[] {
  return [...output].map(({ kind }) => kind);
}

/** The request that asks `request`, as processors publish it. */
export function ask(request: QueryRequest): AskRequest {
  return { kind: "ask", query: request };
}

/** Take the output up to its first answer, and return that; undefined when there is none. */
export function takeAnswer(output: Deck<ProtocolOutput>): AnswerRequest | undefined {
  for (let packet = output.pull(); packet; packet = output.pull()) if (packet.kind === "answer") return packet;
}

/** The finished messages of a replay. */
export function replayIn(answer: AnswerRequest | undefined): Uint8Array[] {
  const [part] = answer?.parts ?? [];
  if (part?.form !== "messages") throw new Error("Expected a replay.");
  return [...part.msgs];
}

/** The reply body an answer asks the attester to sign. */
export function replyIn(answer: AnswerRequest | undefined): SerderKERI {
  const [part] = answer?.parts ?? [];
  if (part?.form !== "reply") throw new Error("Expected a reply to sign.");
  return part.serder;
}

/** An answer that replays `msgs` to `dest`. */
export function replayOf(
  msgs: Iterable<Uint8Array>,
  { query = "query", src = null, dest = "asker" }: { query?: string; src?: string | null; dest?: string } = {},
): AnswerRequest {
  return { kind: "answer", query, src, dest, topic: "/replay", parts: [{ form: "messages", msgs }] };
}

/** An answer whose one part `serder` `src` signs for `dest`. */
export function replyOf(
  serder: SerderKERI,
  { query = "query", src = null, dest = "asker" }: { query?: string; src?: string | null; dest?: string } = {},
): AnswerRequest {
  return { kind: "answer", query, src, dest, topic: "/reply", parts: [{ form: "reply", serder }] };
}

/** Outlets that hold what a processor hands out, for a composition without a runtime. */
export interface HeldOutlets extends RequestOutlets {
  readonly responses: Deck<ResponseRequest>;
  readonly queries: Deck<AskRequest>;
  readonly changes: MemoryChangeSink;
}

export function heldOutlets(hby: Habery): HeldOutlets {
  const changes = new MemoryChangeSink();
  return {
    responses: new Deck<ResponseRequest>(),
    queries: new Deck<AskRequest>(),
    reports: new HostReporter({ hby, notifier: null, changes }),
    changes,
  };
}

/** The receipts and answers that wait on the responder's input of a runtime whose workers do not run. */
export function owedBy(runtime: AgentRuntime): ResponseRequest[] {
  const isRequest = (packet: { kind: string }): packet is ResponseRequest =>
    packet.kind === "acknowledge" || packet.kind === "answer";
  return runtime.respondant.work.toArray().filter(isRequest);
}

/**
 * What the processors of `runtime` have put on their output and nobody has handed out yet: work decided by a direct call to
 * a processor, outside a dispatch or an escrow pass.
 */
export function undelivered(runtime: AgentRuntime): Deck<ProtocolOutput> {
  const { requests } = runtime.protocol.rvy;
  if (!(requests instanceof Deck)) throw new Error("A runtime's processors write to a Deck.");
  return requests;
}

/** Take the receipts and answers {@link owedBy} lists; the responder's input is empty afterwards. */
export function takeOwed(runtime: AgentRuntime): ResponseRequest[] {
  const owed = owedBy(runtime);
  runtime.respondant.work.clear();
  return owed;
}

/** Take the queries that wait to be sent by a runtime whose workers do not run. */
export function takeQueries(runtime: AgentRuntime): QueryRequest[] {
  const asked = [...runtime.querying.pending];
  runtime.querying.work.clear();
  return asked;
}

/** Count the queries put on the query sender's input from now on. */
export function countAsks(runtime: AgentRuntime): () => number {
  const { work } = runtime.querying, append = work.append.bind(work);
  let asks = 0;
  work.append = (packet) => {
    if (packet.kind === "ask") asks++;
    return append(packet);
  };
  return () => asks;
}
