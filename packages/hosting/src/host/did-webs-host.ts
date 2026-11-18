/**
 * A listening did:webs host over one borrowed runtime.
 *
 * This is the composition a resolver deployment needs: dynamic `did.json` and `keri.cesr`
 * for the selected AIDs and the Universal Resolver route `/1.0/identifiers/{did}`. It
 * neither creates nor runs the runtime; the embedding server owns both, so the host can sit
 * beside an agent or mailbox service that already composed one.
 */
import { call, type Operation } from "effection";
import { type AgentRuntime, consoleLogger, type Logger } from "keri-ts/runtime";
import { createDidWebsHandler, type DidWebsRoutesOptions } from "../http/did-webs-handler.ts";
import { startServer } from "./http-server.ts";

/** Listener and route options of {@link runDidWebsHost}. */
export interface DidWebsHostOptions extends DidWebsRoutesOptions {
  /** Port to bind; 0 picks a free one and `onListen` reports it. */
  readonly port: number;
  /** Interface to bind; loopback when absent. */
  readonly hostname?: string;
  /** Explicit PEM identity for HTTPS; plain HTTP when absent. */
  readonly tls?: { key: string; cert: string };
  readonly logger?: Logger;
  readonly onListen?: (address: { port: number; hostname: string }) => void;
}

/**
 * Serve the did:webs artifact and resolver routes until halted.
 *
 * @param runtime Borrowed runtime holding the hosted AIDs' accepted state; never closed here.
 * @param options Listener, hosted AIDs, DID path and resolution transport preference.
 */
export function* runDidWebsHost(
  runtime: AgentRuntime,
  options: DidWebsHostOptions,
): Operation<void> {
  const handler = createDidWebsHandler(runtime, options);
  try {
    yield* startServer(options.port, options.logger ?? consoleLogger, runtime, {
      hostname: options.hostname,
      tls: options.tls,
      onListen: options.onListen,
      protocolHandler: handler,
    });
  } finally {
    // An injected handler stays caller-owned in startServer; this host created it.
    yield* call(() => handler.close!());
  }
}
