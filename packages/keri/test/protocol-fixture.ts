/** Explicit protocol composition for tests that select real optional handlers or receiver policy. */
import { RegistryObserver } from "../src/acdc/observing.ts";
import type { Regery } from "../src/acdc/registraring.ts";
import type { Verifier } from "../src/app/credentials/verifying.ts";
import { Exchanger } from "../src/app/exchanges/exchanging.ts";
import type { Habery } from "../src/app/identity/habbing.ts";
import type { AuxiliaryQueryProcessor } from "../src/app/protocol/parsering.ts";
import { ProtocolProcessor, type RequestOutlets } from "../src/app/protocol/protocol-processing.ts";
import { QueryReplies } from "../src/app/queries/query-replies.ts";
import { Deck } from "../src/core/deck.ts";
import { Kevery, type MessagePolicy } from "../src/core/kel/eventing.ts";
import { type KramConfig, Kramer } from "../src/core/mailbox/kraming.ts";
import type { ProtocolOutput } from "../src/core/requests.ts";
import { Revery } from "../src/core/routing.ts";
import type { Tevery } from "../src/vdr/eventing.ts";

/** Build actual processors; this fixture owns no stores, network or background workers. */
export function protocolFixture(
  hby: Habery,
  {
    output = new Deck<ProtocolOutput>(),
    outlets = null,
    revery,
    tevery,
    verifier,
    registry,
    messagePolicy,
    kram,
    now = Date.now,
    local = false,
    qvy,
  }: {
    /** What the processors write to; a caller that passes its own Revery passes the Deck it was made with. */
    output?: Deck<ProtocolOutput>;
    /** Who gets what no claim takes; dropped when absent. */
    outlets?: RequestOutlets | null;
    revery?: Revery;
    tevery?: Tevery;
    verifier?: Verifier;
    registry?: Regery;
    messagePolicy?: MessagePolicy;
    kram?: KramConfig;
    now?: () => number;
    local?: boolean;
    qvy?: AuxiliaryQueryProcessor;
  } = {},
): ProtocolProcessor {
  const rvy = revery ?? new Revery(hby.db, { requests: output });
  const kramer = kram ? new Kramer(hby.db, { requests: output, config: kram, now }) : undefined;
  const kvy = new Kevery(hby.db, { requests: output, rvy, messagePolicy, kramer, local });
  const exc = new Exchanger(hby, { requests: output, now });
  return new ProtocolProcessor(
    kvy,
    rvy,
    exc,
    tevery ?? null,
    verifier ?? null,
    registry ? new RegistryObserver(hby.db, registry.store, output) : null,
    output,
    outlets,
    new QueryReplies(),
    qvy,
  );
}
