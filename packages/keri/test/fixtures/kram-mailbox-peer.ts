/** Real Tufa mailbox provider in its own process; commands only seed payloads or inspect state. */
import { createProtocolHandler } from "@keri-ts/hosting";
import { call, ensure, run } from "effection";
import { createHabery } from "../../src/app/identity/lmdb-habery.ts";
import { createAgentRuntime } from "../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../src/app/runtime/runtime-clock.ts";
import { FetchHttpClient } from "../../src/app/transport/http-client.ts";

/** Closed commands for this test process, separate from protocol ingress. */
type Command = { action: "store"; pre: string } | { action: "inspect"; pre: string; saids: string[] };

await run(function*() {
  const root = Deno.args[1];
  if (!root) throw new Error("A test-owned provider directory is required");
  const hby = yield* createHabery({
    name: "provider",
    temp: false,
    headDirPath: root,
    skipConfig: true,
  });
  yield* ensure(() => hby.close());
  const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, {
    enableMailboxStore: true,
    kram: { enabled: true, denials: [], caches: { "~": [1000, 60000, 120000, 300000, 60000, 120000, 300000] } },
  });
  yield* ensure(() => runtime.close());
  const streams: string[] = [], { requests } = runtime.protocol.kvy, append = requests.append.bind(requests);
  requests.append = (output) => {
    if (output.kind === "stream") streams.push(output.query);
    return append(output);
  };
  const hab = hby.habByName("relay") ?? hby.makeHab("relay", undefined, { transferable: false });
  const handler = createProtocolHandler(runtime, { serviceHab: hab });
  yield* ensure(() => call(() => handler.close?.()));
  const server = Deno.serve({ hostname: "127.0.0.1", port: Number(Deno.args[0]), onListen() {} }, async (request) => {
    if (new URL(request.url).pathname !== "/_fixture") return await handler(request);
    try {
      // This checked-in fixture's closed command format is not peer protocol input.
      const command = await request.json() as Command;
      if (command.action === "store") {
        runtime.mailboxer!.storeMsg(`${command.pre}/reply`, new TextEncoder().encode("authenticated-mailbox-payload"));
        return Response.json({ stored: true });
      }
      if (command.action === "inspect") {
        const sender = hby.db.getKever(command.pre);
        return Response.json({
          pid: Deno.pid,
          provider: hab.pre,
          sender: sender
            ? {
              event: sender.serder.said,
              witnesses: sender.wits,
              threshold: Number(sender.toader.num),
              receipts: hby.db.wigs.get([command.pre, sender.serder.said!]).map((sig) => sig.index).sort(),
            }
            : null,
          rows: command.saids.map((said) => {
            const cache = hby.db.msgc.get([command.pre, said]);
            return {
              said,
              cached: !!cache,
              pending: !!hby.db.pmkm.get([command.pre, said]),
              stamp: cache?.mdt ?? null,
              proofs: hby.db.pmks.get([command.pre, said]).map((signature) => signature.index),
            };
          }),
          streams,
        });
      }
      throw new Error("Unknown fixture command");
    } catch (error) {
      return new Response(String(error), { status: 500 });
    }
  });
  yield* ensure(() => call(() => server.shutdown()));
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => stop = resolve);
  Deno.addSignalListener("SIGTERM", stop);
  yield* ensure(function*() {
    Deno.removeSignalListener("SIGTERM", stop);
  });
  yield* call(() => stopped);
});
