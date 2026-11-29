import { Organizer } from "../identity/organizing.ts";
/** Construct signed exchanges in their producer and run standalone queued sends. */
import { concatBytes, type SerderKERI, type Versionage, Vrsn_1_0 } from "cesr-ts";
import { call, type Operation, resource, spawn } from "npm:effection@^3.6.0";
import { ValidationError } from "../../core/errors.ts";
import { exchange } from "../../core/exchange/protocol-exchanging.ts";
import { deliverExchange, Poster } from "../delivery/forwarding.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { mailboxTopicForRoute } from "../mailbox/topic-routing.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import type { HttpClient } from "../transport/http-client.ts";

/** Resolved recipient and business fields used to construct one signed exchange. */
export interface ExchangeMessageArgs {
  /**
   * Resolved final recipient AID; standalone sending may resolve a user alias first.
   */
  dest: string;
  /**
   * EXN route interpreted by the receiving application.
   */
  route: string;
  /**
   * Route-defined signed business attributes; this is wire schema data, not a dependency bag.
   */
  payload: Record<string, unknown>;
  /** Omit the business recipient for KERIpy delegation-request exchanges. */
  exchangeRecipient?: string | null;
  /**
   * Optional route-defined signed query modifiers.
   */
  modifiers?: Record<string, unknown>;
  /**
   * Optional protocol timestamp; omission uses exchange construction defaults.
   */
  date?: string;
  /**
   * Optional prior exchange SAID for conversation correlation.
   */
  dig?: string;
  /**
   * Named independently signed/framed CESR messages to embed.
   */
  embeds?: Record<string, Uint8Array>;
  /**
   * Explicit exchange body version for legacy v1 conversations; omission follows the
   * habitat's KEL version, or v1 when pathed embeds are present.
   */
  pvrsn?: Versionage;
}

/**
 * Sign the producer's exchange once, including any independently framed embedded material.
 *
 * @param hab Local signing habitat; its state/store lifetime remains with the caller.
 * @param args Resolved recipient, route and business fields; optional embeds carry independently framed wire.
 * @returns Signed EXN body plus complete message bytes; this performs no delivery.
 */
export function createExchangeMessage(
  hab: Hab,
  args: ExchangeMessageArgs,
): { serder: SerderKERI; msg: Uint8Array } {
  const embeds = args.embeds ?? {};
  const embedded = Object.keys(embeds).length > 0;
  const [serder, attachments] = exchange(args.route, args.payload, {
    // Like KERIpy Hab.exchange, plain exchanges follow the habitat's KEL version;
    // pathed embeds exist only in the legacy v1 exchange body.
    pvrsn: args.pvrsn ?? (embedded ? Vrsn_1_0 : hab.kelVersion),
    sender: hab.pre,
    recipient: args.exchangeRecipient === null ? undefined : args.exchangeRecipient ?? args.dest,
    modifiers: args.modifiers,
    stamp: args.date,
    dig: args.dig,
    embeds: embedded ? embeds : undefined,
  });
  return { serder, msg: concatBytes(hab.endorse(serder, { pipelined: false }), attachments) };
}

/**
 * Run a standalone command's Poster and await actual delivery before closing its worker.
 *
 * @param hby Borrowed local identities and accepted-state stores.
 * @param hab Local signing habitat; its state/store lifetime remains with the caller.
 * @param http Borrowed HTTP implementation selected by composition.
 * @param clock Borrowed clock with epoch-millisecond now and millisecond timer delays.
 * @param args Exchange fields plus optional mailbox topic; recipient aliases are resolved before signing.
 * @returns Signed EXN and successfully delivered target URLs after the worker/Poster scope joins.
 * @throws A failed terminal outcome is thrown; admission alone never returns success.
 */
export function sendExchangeMessage(
  hby: Habery,
  hab: Hab,
  http: HttpClient,
  clock: RuntimeClock,
  args: ExchangeMessageArgs & { topic?: string },
): Operation<{ serder: SerderKERI; deliveries: string[] }> {
  return call(function*() {
    const postman = new Poster(hby, null, null, http, clock, null);
    yield* resource<void>(function*(provide) {
      try {
        yield* provide();
      } finally {
        yield* postman.close();
      }
    });
    const dest = new Organizer(hby.db, hby.signator).resolveRecipient(args.dest);
    const topic = args.topic ?? mailboxTopicForRoute(args.route);
    if (!topic) throw new ValidationError(`Unable to derive mailbox topic from route ${args.route}.`);
    const { serder, msg } = createExchangeMessage(hab, { ...args, dest });
    yield* spawn(() => postman.deliverDo());
    const genus = serder.gvrsn ?? serder.pvrsn;
    const deliveries = yield* deliverExchange(postman, {
      src: hab.pre,
      dest,
      topic,
      sender: hab.pre,
      genus,
      msgs: [msg],
    });
    return { serder, deliveries };
  });
}
