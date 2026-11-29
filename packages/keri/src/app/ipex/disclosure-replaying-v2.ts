/**
 * The ACDC v2 half of disclosure replay (see `disclosure-replaying.ts`): where a v2 Grant's origin credential comes
 * from and how a v2 export frames its KEL and TEL support.
 *
 * A v2 Grant carries its credential graph as nests, so the credential is read from the stored nests, and the
 * support stream is selected from those nests by `IpexDiscloser.proofSupportFor`, which opens with a genus-version
 * counter.
 */
import {
  type CesrFrame,
  collectPayload,
  concatBytes,
  Counter,
  framePayload,
  SerderACDC,
  type SerderKERI,
  Vrsn_2_0,
} from "cesr-ts";
import { call, type Operation } from "effection";
import type { Baser } from "../../db/basing.ts";
import { loadNests } from "../../db/exchange/exchange-nests.ts";
import type { IpexDiscloser } from "./ipex-discloser.ts";

/**
 * The one origin credential a v2 `grant` discloses (`a.o`), read from its stored nests, or null when the Grant does
 * not name exactly one origin or its nests do not carry it.
 */
export function grantOriginV2(db: Baser, grant: SerderKERI): SerderACDC | null {
  const origins = (grant.sad!.a as { o?: unknown } | undefined)?.o;
  const namesOneOrigin = Array.isArray(origins) && origins.length === 1 && typeof origins[0] === "string";
  if (!namesOneOrigin) return null;
  const originSaid = origins[0];
  const carried = loadNests(db, grant.said!).find((node) =>
    node.body instanceof SerderACDC && node.body.said === originSaid
  );
  return carried ? (carried.body as SerderACDC) : null;
}

/**
 * KEL and TEL support for the nests of `saids`: the KELs of `parties` and of every identifier the nested ACDC nodes
 * name, then the accepted TEL of every registry those nodes name, framed as one v2 stream.
 */
export function* supportStreamV2(
  discloser: IpexDiscloser,
  parties: readonly string[],
  saids: readonly string[],
): Operation<Uint8Array> {
  const nests = saids.flatMap((said) => loadNests(discloser.hby.db, said));
  const nestStream = yield* nestedNodes(nests);
  return discloser.proofSupportFor(nestStream, parties);
}

/**
 * The nested ACDC nodes as one v2 CESR stream, for proof-support selection. An exchange set with no nest at all (an
 * Apply answered with a Spurn) yields an empty stream: a lone genus-version counter does not parse.
 */
function* nestedNodes(nests: readonly CesrFrame[]): Operation<Uint8Array> {
  if (nests.length === 0) return new Uint8Array();
  const frames = yield* call(() => Promise.all(nests.map((nest) => collectPayload(framePayload(nest)))));
  return concatBytes(Counter.makeGVC(Vrsn_2_0), ...frames);
}
