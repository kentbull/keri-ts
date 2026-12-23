/** Finite introduction/authentication composition shared by environment creation and inception. */
import { ensure, type Operation, scoped, spawn } from "effection";
import { Deck } from "../../core/deck.ts";
import type { Fact } from "../../core/packets.ts";
import type { Baser } from "../../db/basing.ts";
import type { Habery } from "../identity/habbing.ts";
import { createProtocolProcessor } from "../protocol/protocol-processing.ts";
import { packetOrDue } from "../runtime/doing.ts";
import { connectFacts, disconnectFacts, factRouterDo, type FactWiring } from "../runtime/fact-router.ts";
import { systemClock } from "../runtime/runtime-clock.ts";
import type { HttpClient } from "../transport/http-client.ts";
import { Authenticator, hasWellKnownAuth } from "./authenticating.ts";
import { Oobiery, oobiTerminalState } from "./oobiery.ts";

/** Expected remote outcomes; infrastructure and cleanup failures still propagate. */
export type BootstrapResult =
  | { kind: "complete" }
  | { kind: "failed"; failures: { url: string; state: string }[] }
  | { kind: "timeout"; pending: string[] };

/** In-memory selection mirrors the two durable work families, including overlapping URLs. */
interface BootstrapWork {
  oobis: Set<string>;
  woobi: Set<string>;
}

/**
 * Resolve this command's pending introductions and well-known authentication.
 *
 * The command is the sole OOBI/authentication worker owner for its borrowed Habery.
 * Select existing oobis/coobi/moobi and woobi/mfa rows, then include children and
 * introductions queued by processing them. Old terminal rows alone select no work.
 * Surviving coobi/mfa/moobi rows resume through their ordinary component owners.
 * A queued attempt takes precedence over any older terminal/authorization row.
 * The actual table family selects its terminal evidence: a well-known URL may
 * be an ordinary introduction, a separate authentication, or both.
 *
 * Like KERIpy init, compose Oobiery and Authenticator directly. Resolution means
 * that Oobiery processed the response, not that all its protocol evidence was
 * accepted. KEL/reply escrow processing lets evidence arriving in separate
 * responses unlock introductions and authentication's required controller state.
 * Escrow contents never determine bootstrap completion. Later operations must
 * check the accepted evidence they actually require.
 *
 * @param hby Borrowed identities/configuration/Baser; kept open through cleanup.
 * @param http Borrowed request implementation used by OOBIs and authentication.
 * @param options Finite positive elapsed deadline, default 30 seconds.
 * @returns Selected terminal success, refusal or deadline after all children/I/O join.
 * @throws Invariant, parser, storage, transport and cleanup failures propagate unchanged.
 */
export function resolveBootstrap(
  hby: Habery,
  http: HttpClient,
  { timeoutMs = 30_000 }: { timeoutMs?: number } = {},
): Operation<BootstrapResult> {
  return scoped(function* bootstrapScope() {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError("Bootstrap timeout must be finite and positive");
    }
    const selected: BootstrapWork = { oobis: new Set(), woobi: new Set() };
    collectPendingUrls(hby.db, selected);
    if (selected.oobis.size === 0 && selected.woobi.size === 0) return { kind: "complete" };

    const protocol = createProtocolProcessor(hby);
    const oobiery = new Oobiery(hby, protocol, protocol.rvy, http, systemClock);
    oobiery.registerReplyRoutes();
    const authenticator = new Authenticator(hby, http, systemClock);
    const escrows = protocol.work, oobis = oobiery.work, auth = authenticator.work;
    /** This operation's own input: jobs that were queued or ended. */
    const progress = new Deck<Fact>();
    // Both waits, on the controller's key state and on evidence arriving in separate responses, are packets.
    const wiring: FactWiring = {
      kel: [escrows, oobis, auth],
      receipt: [escrows],
      location: [oobis],
      endRole: [oobis],
      escrowed: [escrows],
      // progress: a URL was queued, which adds to the work, or an authentication ended.
      oobi: [oobis, auth, progress],
      habitat: [escrows, oobis],
      signerHeld: [escrows, oobis],
      oobiEnded: [progress],
      // No worker of a bootstrap depends on the rest.
      anchored: [],
      credential: [],
      delegationAdvanced: [],
      delegationEnded: [],
      exn: [],
      groupEvent: [],
      groupIpex: [],
      issuance: [],
      kelPublication: [],
      keyStateNotice: [],
      roundEnded: [],
      kramStaged: [],
      mailStored: [],
      mailTaken: [],
      presentation: [],
      registry: [],
      registryRoot: [],
      schema: [],
      telPublished: [],
      unblinding: [],
    };
    const ports = [hby.db.facts, hby.mgr.facts];
    const facts = new Deck<Fact>();
    connectFacts(ports, facts);
    yield* ensure(() => disconnectFacts(ports));
    for (const input of [escrows, oobis, auth]) input.append({ kind: "started" });
    yield* spawn(() => factRouterDo(facts, wiring));
    yield* spawn(() => oobiery.oobiDo());
    yield* spawn(() => authenticator.authDo());
    yield* spawn(() => protocol.kelReplyEscrowDo());
    const deadline = systemClock.now() + timeoutMs;
    while (true) {
      progress.clear();
      collectPendingUrls(hby.db, selected);
      const result = inspectBootstrap(hby.db, selected);
      if (result) return result;
      if (systemClock.now() >= deadline) return { kind: "timeout", pending: pendingUrls(hby.db, selected) };
      yield* packetOrDue(systemClock, [progress], deadline);
    }
  });
}

/** The selected URLs that have not succeeded, each once. */
function pendingUrls(db: Baser, selected: BootstrapWork): string[] {
  const pending = new Set<string>();
  for (const kind of ["oobis", "woobi"] as const) {
    for (const url of selected[kind]) if (!bootstrapUrlComplete(db, url, kind)) pending.add(url);
  }
  return [...pending];
}

/** Select actual queued/in-flight records; Oobiery owns multi-OOBI child completion. */
function collectPendingUrls(db: Baser, selected: BootstrapWork): void {
  for (const store of [db.oobis, db.coobi, db.moobi]) {
    for (const [keys] of store.getTopItemIter()) if (keys[0]) selected.oobis.add(keys[0]);
  }
  for (const store of [db.woobi, db.mfa]) {
    for (const [keys] of store.getTopItemIter()) if (keys[0]) selected.woobi.add(keys[0]);
  }
}

/** Require current terminal evidence; a saved authorization cannot mask a queued retry. */
function bootstrapUrlComplete(db: Baser, url: string, kind: "oobis" | "woobi"): boolean {
  if (oobiTerminalState(db, url, kind).status !== "resolved") return false;
  return kind === "oobis" || hasWellKnownAuth(db, url);
}

/** Decide only from selected URLs; absence of queue rows alone never establishes success. */
function inspectBootstrap(db: Baser, selected: BootstrapWork): BootstrapResult | null {
  const failures: { url: string; state: string }[] = [];
  let pending = false;
  for (const kind of ["oobis", "woobi"] as const) {
    for (const url of selected[kind]) {
      const terminal = oobiTerminalState(db, url, kind);
      if (terminal.status === "failed") failures.push({ url, state: terminal.record?.state ?? "failed" });
      else if (!bootstrapUrlComplete(db, url, kind)) pending = true;
    }
  }
  if (failures.length) return { kind: "failed", failures };
  return pending ? null : { kind: "complete" };
}
