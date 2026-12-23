/** Exact signature attachment expected on an auxiliary query (`/ipex/dhke`, `/ipex/unblind`). */
import { type CesrFrame } from "cesr-ts";
import { assertEquals } from "jsr:@std/assert";
import type { Hab } from "../../../src/app/identity/habbing.ts";
import { envelopeFromFrame } from "../../../src/app/protocol/parsering.ts";

/** Counter texts for one and two Ed25519 signatures: `-X` counts the whole group, `-K` its signatures. */
const COUNTERS: Record<number, [group: string, signatures: string]> = { 1: ["-XAu", "-KAW"], 2: ["-XBE", "-KAs"] };

/**
 * Assert the query carries one `TransIdxSigGroups` group naming the signers' inception, and no other signature.
 * The text is spelled out rather than built with the serializer under test; `-CAv-XAu` is the head upstream
 * KERIpy was observed to accept, where it refused the last-establishment `-CAj-YAi`.
 */
export function assertEstablishmentSignatures(frame: CesrFrame, signers: readonly Hab[]): void {
  const [pre, establishment] = [signers[0].pre, signers[0].kever!.lastEst];
  assertEquals(establishment.s, 0, "the literal ordinal below names the inception");
  const signatures = signers.flatMap((hab) => hab.sign(frame.body.raw, true)).map((siger) => siger.qb64);
  const [group, counted] = COUNTERS[signatures.length];
  assertEquals(
    envelopeFromFrame(frame).attachmentGroups.map(({ raw }) => new TextDecoder().decode(raw)),
    [`${group}${pre}MAAA${establishment.d}${counted}${signatures.join("")}`],
  );
}
