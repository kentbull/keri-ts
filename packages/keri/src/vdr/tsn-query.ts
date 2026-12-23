import type { QueryEnvelope } from "../core/kel/eventing.ts";
import type { AnswerRequest, StatePart } from "../core/requests.ts";
import type { Tever } from "./eventing.ts";

/** Internal TSN production outcome; missing credentials retain the registry response. */
export type TsnQueryResult =
  | { kind: "reply"; answer: AnswerRequest }
  | { kind: "unavailable" }
  | { kind: "drop"; reason: "unsupportedRoute" | "missingAuthentication" | "invalidQuery" };

/** Prepare one answer of at most two legacy TSN replies, the registry's before the credential's, without sending it.
 * Requester material selects the destination, as in 714; it does not verify the query.
 * Receiving these records still requires independent BADA, trust and accepted TEL checks.
 * Storage/invariant failures propagate. State helpers retain their existing read limits.
 */
export function prepareTsnQuery(
  { serder, source, cigars }: QueryEnvelope,
  tevers: ReadonlyMap<string, Tever>,
): TsnQueryResult {
  if (serder.route !== "tsn") return { kind: "drop", reason: "unsupportedRoute" };
  const dest = source?.qb64 ?? cigars?.[0]?.verfer?.qb64;
  if (!dest) return { kind: "drop", reason: "missingAuthentication" };
  const query = serder.ked?.q;
  if (
    !serder.said || !query || typeof query !== "object" || Array.isArray(query)
    || !("ri" in query) || typeof query.ri !== "string" || !query.ri
    || !("i" in query) || typeof query.i !== "string"
  ) {
    return { kind: "drop", reason: "invalidQuery" };
  }
  const tever = tevers.get(query.ri);
  if (!tever) return { kind: "unavailable" };
  // 714 processQuery passes nonexistent vcpre=; use the actual vcState(vci) helper.
  const credential = query.i ? tever.vcState(query.i) : null;
  const parts: StatePart[] = [{ form: "state", route: "/tsn/registry", data: tever.state() }];
  if (credential) parts.push({ form: "state", route: "/tsn/credential", data: credential });
  const src = "src" in query && typeof query.src === "string" ? query.src : null;
  return { kind: "reply", answer: { kind: "answer", query: serder.said, src, dest, topic: "/reply", parts } };
}
