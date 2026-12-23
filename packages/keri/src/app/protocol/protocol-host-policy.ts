import type { Hab } from "../identity/habbing.ts";

/**
 * Route-facing policy for one hosted protocol surface.
 *
 * This contract is intentionally smaller than any concrete listener config:
 * transport details such as hostname, bound port, and listen callbacks belong
 * to the host edge, while protocol composition only needs to know which local
 * identities and witness semantics are exposed through that edge.
 */
export interface ProtocolHostPolicy {
  /** Service habitat: the default subject of blind OOBIs and the mailbox administrator. */
  serviceHab?: Hab;
  /** Optional subset of locally hosted prefixes visible through one host. */
  hostedPrefixes?: readonly string[];
  /** Optional hosted witness habitat enabling witness-specific HTTP routes. */
  witnessHab?: Hab;
  /**
   * Refuse every POST and PUT, for a host that only answers reads. A host that runs no workers sets it: it would accept
   * CESR whose receipts, replies and queries nothing ever sends.
   */
  readOnly?: boolean;
  /** Static did:webs artifact root used by `tufa dws resolver --static-files-dir`. */
  dwsStaticFilesDir?: string;
  /** DID path prefix used by static and dynamic did:webs artifact routes. */
  dwsDidPath?: string;
  /** Whether dynamic did:webs artifact generation is enabled for hosted AIDs. */
  dwsDynamic?: boolean;
  /** Use http:// when this host resolves did:webs artifacts, for local workflows. */
  dwsInsecureHttp?: boolean;
}
