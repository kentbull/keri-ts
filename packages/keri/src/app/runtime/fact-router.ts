/**
 * The one component that reads the fact Decks and copies each packet to the workers that depend on it.
 *
 * The wiring table given by composition is the whole list of who depends on what; adding a worker is adding its
 * input to the kinds it needs.
 */
import { type Operation, race } from "npm:effection@^3.6.0";
import type { Deck } from "../../core/deck.ts";
import type { Fact, PacketPort, RoutedPacket, SignerHeld } from "../../core/packets.ts";

/** For each kind of routed packet, the worker inputs that receive it; a kind left out has no dependent worker. */
export type FactWiring = Partial<Record<RoutedPacket["kind"], readonly PacketPort<RoutedPacket>[]>>;

/**
 * Copy every fact and held-signer packet to its receivers until halted. Sleeps while both are empty.
 *
 * @param facts The store's fact output; this is its only reader.
 * @param signers The Manager's held-signer output; this is its only reader.
 * @param wiring Receivers of each packet kind.
 */
export function* factRouterDo(facts: Deck<Fact>, signers: Deck<SignerHeld>, wiring: FactWiring): Operation<never> {
  while (true) {
    yield* race([facts.nonEmpty(), signers.nonEmpty()]);
    deliver(facts, wiring);
    deliver(signers, wiring);
  }
}

/** Empty one output into the inputs its packets' kinds are wired to. */
function deliver(output: Deck<Fact> | Deck<SignerHeld>, wiring: FactWiring): void {
  for (let packet = output.pull(); packet !== undefined; packet = output.pull()) {
    for (const input of wiring[packet.kind] ?? []) input.append(packet);
  }
}
