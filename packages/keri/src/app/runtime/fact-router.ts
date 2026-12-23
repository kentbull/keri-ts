/**
 * The one component that reads the fact ports and copies each fact to the workers that depend on it.
 *
 * The wiring table given by composition is the whole list of who depends on what; adding a worker is adding its
 * input to the kinds it needs.
 */
import type { Operation } from "npm:effection@^3.6.0";
import type { Deck } from "../../core/deck.ts";
import type { Fact, FactKind, FactPort, Outlet } from "../../core/packets.ts";

/** The worker inputs that receive one kind of fact. */
export type FactReaders = readonly Outlet<Fact>[];

/** The readers of every kind of fact; a kind no worker depends on is listed with none, so a new kind cannot be missed. */
export type FactWiring = Record<FactKind, FactReaders>;

/** Connect every port to the router's input. Composition does this before it sends `started`. */
export function connectFacts(ports: readonly FactPort[], facts: Deck<Fact>): void {
  for (const port of ports) port.connect(facts);
}

/** Disconnect what {@link connectFacts} connected, after the workers have halted. */
export function disconnectFacts(ports: readonly FactPort[]): void {
  for (const port of ports) port.disconnect();
}

/**
 * Copy every fact to its receivers until halted. Sleeps while there is none.
 *
 * @param facts The router's input; this is its only reader.
 * @param wiring Receivers of each kind.
 */
export function* factRouterDo(facts: Deck<Fact>, wiring: FactWiring): Operation<never> {
  while (true) {
    yield* facts.nonEmpty();
    for (let fact = facts.pull(); fact !== undefined; fact = facts.pull()) {
      for (const input of wiring[fact.kind]) input.append(fact);
    }
  }
}
