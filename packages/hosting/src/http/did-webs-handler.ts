/**
 * did:webs artifact and resolver routes as one embeddable handler.
 *
 * The handler borrows an `AgentRuntime` and serves only `GET {didPath}/{aid}/did.json`,
 * `GET {didPath}/{aid}/keri.cesr` for the selected hosted AIDs and
 * `GET /1.0/identifiers/{did}`. Every other request is a 404, so another server can mount it
 * beside its own routes. The designated-alias source follows the runtime's registries, so a
 * runtime with no legacy VDR registry still hosts and resolves.
 */
import type { AgentRuntime, ProtocolHostPolicy } from "keri-ts/runtime";
import { ArtifactFiles } from "./protocol/artifact-files.ts";
import { buildProtocolRequestContext } from "./protocol/context.ts";
import { classifyDidResolutionRoute, handleDidResolutionRoute } from "./protocol/endpoints/did-resolution.ts";
import { classifyDwsArtifactRoute, handleDwsArtifactRoute } from "./protocol/endpoints/dws-artifacts.ts";
import type { ProtocolHandler } from "./protocol/types.ts";

/** Route policy of a did:webs host. */
export interface DidWebsRoutesOptions {
  /** Local AIDs whose `did.json` and `keri.cesr` are generated on each GET; no other AID is served. */
  readonly hostedPrefixes: readonly string[];
  /** DID path between host and AID, such as `dws` for `did:webs:host:dws:{aid}`; none when absent. */
  readonly didPath?: string;
  /** Fetch artifacts over plain HTTP first when resolving, for a local stack. Production hosts leave it off. */
  readonly insecureHttp?: boolean;
}

/** Translate did:webs route options into the shared protocol host policy. */
export function didWebsHostPolicy(options: DidWebsRoutesOptions): ProtocolHostPolicy {
  return {
    hostedPrefixes: options.hostedPrefixes,
    dwsDynamic: true,
    dwsDidPath: options.didPath,
    dwsInsecureHttp: options.insecureHttp ?? false,
  };
}

/**
 * Build a handler serving only the did:webs artifact and resolver routes.
 *
 * @param runtime Borrowed runtime; the caller owns its workers and close.
 * @param options Hosted AIDs, DID path and resolution transport preference.
 * @returns Handler whose `close` the caller awaits before closing the runtime.
 */
export function createDidWebsHandler(
  runtime: AgentRuntime,
  options: DidWebsRoutesOptions,
): ProtocolHandler {
  const policy = didWebsHostPolicy(options);
  const files = new ArtifactFiles();
  const handle = async (req: Request): Promise<Response> => {
    const context = buildProtocolRequestContext(req, runtime, policy);
    const resolution = classifyDidResolutionRoute(context);
    if (resolution?.kind === "didResolution") {
      return await handleDidResolutionRoute(context, resolution.did);
    }
    const artifact = classifyDwsArtifactRoute(context);
    if (artifact?.kind === "dwsArtifact") {
      return await handleDwsArtifactRoute(context, artifact, files);
    }
    return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain" } });
  };
  return Object.assign(handle, { close: () => files.close() });
}
