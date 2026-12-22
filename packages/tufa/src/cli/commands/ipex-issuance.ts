/** Finite individual issuance through the selected runtime's issuance owner; wallet owns issuance and Admit stays separate. */
import { type IssuanceGrantOptions, RegistryCustody, type Wallet } from "@keri-ts/wallet";
import { bytesEqual, parseBytes, SerderACDC, type SerderKERI } from "cesr-ts";
import { call, type Operation, scoped } from "effection";
import {
  parseBooleanOption,
  parseGvrsn,
  parseIntegerOption,
  parseNumberOption,
  parseStringOption,
  type RootCopyLine,
  withRuntimeWorkers,
} from "keri-ts/cli";
import {
  abandonIssuance,
  type AgentRuntime,
  approveIssuanceExchange,
  beginIssuance,
  createAgentRuntime,
  groupIssuanceElection,
  type Hab,
  isLocalGroupHab,
  type IssuanceOperations,
  type IssuanceStatus,
  type KramConfig,
  Organizer,
  prepareIssuanceGrant,
  systemClock,
  ValidationError,
  waitForIssuance,
  type WitnessAuthMap,
} from "keri-ts/runtime";
import { NodeHttpClient } from "keri-ts/runtime/node";
import { withExistingHab } from "../support/context.ts";
import { writeJsonLine } from "../support/rendering.ts";
import { openWallet, walletStoreArgs } from "../support/wallet.ts";
import { authoringWitnessAuths } from "../support/witness-auth.ts";
import {
  acceptGroupDerivedProof,
  prepareGroupDerivedIssuance,
  runGroupDerivedIssuance,
} from "./ipex-group-issuance.ts";

/** Explicit consent to one retained Grant, not a selector for other pending exchanges. */
export interface DerivedIssuanceRequest {
  /** The local identifier that consents. */
  hab: Hab;
  role: "issuer" | "recipient";
  grant: string;
}
/** Local acceptance facts; successful delivery does not claim remote acceptance or admission. */
export interface DerivedIssuanceResult {
  grant: string;
  xid: string;
  registry: string;
  registryIssued: true;
  admitted: false;
}

/** Check actual composition before any approval, signing or root access. */
function issuanceOwner(runtime: AgentRuntime, wallet: Wallet, hab: Hab): IssuanceOperations {
  if (
    !runtime.acdc || !runtime.operations || wallet.hby !== runtime.hby || wallet.registry !== runtime.acdc.store
    || wallet.exc !== runtime.exc
  ) {
    throw new ValidationError("Derived issuance requires the wallet's DH runtime and registry");
  }
  if (isLocalGroupHab(runtime.hby, hab)) {
    throw new ValidationError(
      "This finite issuance workflow requires an individual habitat; group issuance needs explicit member coordination",
    );
  }
  return runtime.operations.issuance;
}

/** Prepare and locally authenticate a fresh pending Grant without generating a root or issuing a BUP. */
export function* prepareDerivedIssuance(
  runtime: AgentRuntime,
  wallet: Wallet,
  hab: Hab,
  credential: SerderACDC,
  options: IssuanceGrantOptions,
): Operation<{ grant: string; wire: Uint8Array }> {
  return yield* prepareIssuanceGrant(issuanceOwner(runtime, wallet, hab), { credential, options });
}

/** Options of one finite issuance. */
export interface IssuanceRunOptions {
  timeoutMs: number;
  /** Transient witness codes for the anchor. */
  auths?: WitnessAuthMap;
}

/** The fixed text the CLI always printed when its elapsed limit or the Grant deadline ended the wait. */
const ELAPSED = "Derived issuance reached its elapsed limit or original Grant deadline; no Admit was created";

/**
 * One explicitly selected issuance, either side: begin or consent in the runtime's owner, which its
 * workers advance, and wait observe-only to the elapsed limit. The holder stops where it needs its
 * Admit consent. The wallet inventory is this embedder's reaction to completion; the library never writes it.
 */
function* runIssuance(
  runtime: AgentRuntime,
  wallet: Wallet,
  request: DerivedIssuanceRequest,
  { timeoutMs, auths }: IssuanceRunOptions,
): Operation<DerivedIssuanceResult> {
  const { hab } = request, ops = issuanceOwner(runtime, wallet, hab);
  const issuer = request.role === "issuer";
  const { grant, xid } = issuer
    ? yield* beginIssuance(ops, request.grant, auths)
    : approveIssuanceExchange(ops, request.grant);
  const credential = runtime.exc.retainedInput(grant, { pending: true })!.nests![0].body as SerderACDC;
  const until = (status: IssuanceStatus) => status.state !== "active" || status.needs === "admit";
  const outcome = yield* withRuntimeWorkers(
    runtime,
    { hab, pollMailbox: true },
    () => waitForIssuance(ops, grant, { timeoutMs, until }),
  );
  const { status } = outcome;
  const registry = credential.regid!;
  if (status.state === "done" || (status.state === "active" && status.needs === "admit")) {
    if (issuer) {
      const head = wallet.registry.headEvent(registry)!;
      const custody = new RegistryCustody({ hby: runtime.hby, hab, registry: wallet.registry, db: wallet.db });
      // The runtime keeps the derivation coordinates with its registry store; a later derived disclosure reads the wallet's.
      const derivation = ops.deps.derived.get(head.said!);
      if (derivation) custody.options.store.pin(head.said!, derivation);
      wallet.recordIssued(credential, head.said!, { blinder: custody.derivedOpening(head) });
    }
    return { grant, xid, registry, registryIssued: true, admitted: false };
  }
  if (status.state === "active") abandonIssuance(ops, grant, ELAPSED);
  throw new ValidationError(status.state === "active" || status.state === "expired" ? ELAPSED : status.reason);
}

/**
 * Run one explicitly selected individual issuance under an elapsed timeout and the original Grant deadline.
 * Borrowed runtime and wallet lifetimes belong to the caller. This never prepares or records Admit.
 */
export function* runDerivedIssuance(
  runtime: AgentRuntime,
  wallet: Wallet,
  request: DerivedIssuanceRequest,
  options: IssuanceRunOptions,
): Operation<DerivedIssuanceResult> {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new ValidationError("Issuance timeout must be finite and positive");
  }
  return yield* runIssuance(runtime, wallet, request, options);
}

/** CLI resource boundary shared only by these two finite issuance actions. */
function* issuanceCommand(args: Record<string, unknown>, role: "issuer" | "recipient"): Operation<void> {
  const listen = parseIntegerOption(args.listen, "listen");
  if (listen !== undefined && (listen < 1 || listen > 65535)) {
    throw new ValidationError("--listen must be a port between 1 and 65535");
  }
  const alias = parseStringOption(args.alias, "alias");
  const timeout = parseNumberOption(args.timeout, "timeout") ?? 60;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new ValidationError("--timeout must be finite and positive");
  for (
    const field of [
      "anchor",
      "derive",
      "opening",
      "fromGrant",
      "view",
      "refresh",
      "disclose",
      "presentationRegistry",
      "presenterAuthorized",
    ]
  ) {
    if (args[field]) throw new ValidationError(`--${field} is outside fresh derived issuance`);
  }
  if (args.gvrsn && parseGvrsn(args.gvrsn).major !== 2) throw new ValidationError("Derived issuance requires genus 2");
  const completed = yield* withExistingHab(
    walletStoreArgs(args),
    alias,
    { skipConfig: false },
    function*({ hby, hab }) {
      const auths = role === "issuer" ? authoringWitnessAuths(hab, args) : undefined;
      const group = isLocalGroupHab(hby, hab);
      if (listen !== undefined && (!group || args.out || args.proof)) {
        throw new ValidationError("--listen requires a live group issuance phase, without --out or --proof");
      }
      const coordinator = parseStringOption(args.coordinator, "coordinator"),
        custodian = parseStringOption(args.custodian, "custodian");
      if (
        !group
        && [args.coordinator, args.custodian, args.proposal, args.proposalOutput, args.proof, args.proofOutput].some(
          Boolean,
        )
      ) {
        throw new ValidationError("Group selection/proof options require a group habitat");
      }
      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock, {
        kram: hby.cf?.get<{ kram?: KramConfig }>().kram,
        witnessGvrsn: parseGvrsn(args.witnessGvrsn ?? "1"),
      });
      try {
        return yield* scoped(function*() {
          const wallet = yield* openWallet(hby, runtime.acdc!.store, runtime.exc);
          // The runtime derives the custodian from the coordinator; --custodian only asserts what was expected.
          const election = group
            ? groupIssuanceElection(runtime.operations!.issuance, hab.pre!, coordinator)
            : undefined;
          if (custodian && election && custodian !== election.custodian) {
            throw new ValidationError("--custodian differs from the custodian the coordinator elects");
          }
          const input = parseStringOption(args.input, "input");
          if (input) {
            yield* runtime.reactor.processBytes(yield* call(() => Deno.readFile(input)));
            yield* runtime.protocol.processEscrowsOnce();
          }
          const proofFile = parseStringOption(args.proof, "proof");
          const setupGrant = role === "recipient" ? parseStringOption(args.said, "said") : undefined;
          // An issuer member's setup of its own group's Grant is the post-BUP proof phase.
          const issuerProof = group && !!setupGrant
            && runtime.exc.retainedInput(setupGrant, { pending: true })?.serder.pre === hab.pre;
          if (proofFile || issuerProof) {
            const grant = parseStringOption(args.said, "said");
            if (!group || !grant) throw new ValidationError("Final group proof requires --said and a group habitat");
            // Mailbox delivery on `multisig` is the default; --proof FILE is the fallback.
            const verified = yield* acceptGroupDerivedProof(
              runtime,
              hab,
              grant,
              { coordinator, proof: proofFile ? yield* call(() => Deno.readFile(proofFile)) : undefined },
              timeout * 1000,
            );
            if (!verified) throw new ValidationError("Final group proof requires its accepted current issued BUP");
            return { grant, registryIssued: true, admitted: false };
          }
          const proofOutput = parseStringOption(args.proofOutput, "proof-output");
          const proposalFile = parseStringOption(args.proposal, "proposal");
          let proposal: Uint8Array | undefined = proposalFile
            ? yield* call(() => Deno.readFile(proposalFile))
            : undefined;
          let selected = parseStringOption(
            role === "issuer" ? args.resume : args.said,
            role === "issuer" ? "resume" : "said",
          );
          if (role === "issuer" && !selected) {
            const filename = parseStringOption(args.credential, "credential");
            const recipient = parseStringOption(args.recipient, "recipient");
            if (!filename || !recipient || args.said) {
              throw new ValidationError("--issue requires --credential and --recipient, without --said");
            }
            const bytes = yield* call(() => Deno.readFile(filename)), credential = new SerderACDC({ raw: bytes });
            if (!bytesEqual(credential.raw, bytes)) {
              throw new ValidationError("Credential file must contain exactly one ACDC body");
            }
            const planText = parseStringOption(args.plan, "plan");
            const artifacts = Array.isArray(args.artifact) ? args.artifact : [];
            if (artifacts.some(path => typeof path !== "string")) {
              throw new ValidationError("Artifact paths must be strings");
            }
            const options: IssuanceGrantOptions = {
              recipient: new Organizer(hby.db, hby.signator).resolveRecipient(recipient),
              message: parseStringOption(args.message, "message") ?? "",
              priorSaid: parseStringOption(args.prior ?? args.agree, "prior"),
              plan: planText
                ? JSON.parse(planText.startsWith("@") ? Deno.readTextFileSync(planText.slice(1)) : planText)
                : undefined,
              artifacts: yield* call(() => Promise.all(artifacts.map(path => Deno.readFile(path)))),
            };
            const prepared = group
              ? yield* prepareGroupDerivedIssuance(runtime, credential, options, coordinator)
              : yield* prepareDerivedIssuance(runtime, wallet, hab, credential, options);
            if ("proposal" in prepared) proposal = prepared.proposal;
            selected = prepared.grant;
            const out = parseStringOption(args.out, "out");
            if (out) {
              yield* call(() =>
                Deno.writeFile(out, "wire" in prepared ? prepared.wire : prepared.proposal, {
                  createNew: true,
                  mode: 0o600,
                })
              );
              return { grant: selected, prepared: true, registryIssued: false, admitted: false, output: out };
            }
          } else if (
            role === "issuer"
            && (args.credential || args.out || args.plan || args.artifact || args.prior || args.agree || args.message
              || args.said)
          ) {
            throw new ValidationError(
              "--resume selects retained Grant bytes without new credential, plan, artifacts, prior or output",
            );
          }
          if (!selected) throw new ValidationError("Recipient setup requires the exact pending Grant --said");
          if (group && role === "issuer") {
            if (!proposal) {
              throw new ValidationError("Group issuer members must select --proposal FILE with --resume GRANT");
            }
            const output = parseStringOption(args.proposalOutput, "proposal-output");
            if (output) yield* call(() => Deno.writeFile(output, proposal!, { createNew: true, mode: 0o600 }));
            if (election!.lead && !proposalFile && !output) {
              throw new ValidationError(
                "New group issuance requires --proposal-output for the other members' exact selection",
              );
            }
          }
          if (role === "issuer" && args.recipient) {
            const recipient = new Organizer(hby.db, hby.signator).resolveRecipient(
              parseStringOption(args.recipient, "recipient")!,
            );
            const selectedRecipient = group && proposal
              ? (parseBytes(proposal)[0].nests?.[0].body as SerderKERI | undefined)?.sad?.ri
              : runtime.exc.retainedInput(selected, { pending: true })?.serder.sad?.ri;
            if (selectedRecipient !== recipient) {
              throw new ValidationError("Recipient differs from the selected pending Grant");
            }
          }
          writeJsonLine({ grant: selected, role, phase: "selected", registryIssued: false, admitted: false });
          if (group) {
            const completed = yield* runGroupDerivedIssuance(runtime, wallet, {
              hab,
              role,
              grant: selected,
              proposal,
              coordinator,
            }, { timeoutMs: timeout * 1000, auths, listen });
            const { proof, ...facts } = completed;
            if (proof && proofOutput) {
              yield* call(() => Deno.writeFile(proofOutput, proof, { createNew: true, mode: 0o600 }));
            }
            return { ...facts, ...(proof && proofOutput ? { proofOutput } : {}) };
          }
          return yield* runDerivedIssuance(runtime, wallet, { hab, role, grant: selected }, {
            timeoutMs: timeout * 1000,
            auths,
          });
        });
      } finally {
        yield* runtime.close();
      }
    },
  );
  // Root copies follow the issuance result they cannot change, one `root_copy` line each.
  const { rootCopies = [], ...result } = completed as typeof completed & { rootCopies?: RootCopyLine[] };
  writeJsonLine(result);
  for (const report of rootCopies) writeJsonLine(report);
}

/** Explicit issuer action: fresh Grant and DH followed by a genuinely anchored issued BUP. */
export function* ipexIssueCommand(args: Record<string, unknown>): Operation<void> {
  if (!(parseBooleanOption(args.issue, "issue") ?? false)) throw new ValidationError("Fresh issuance requires --issue");
  yield* issuanceCommand(args, "issuer");
}

/** Explicit recipient DH approval; accepted issuance does not create a wallet admission. */
export function* ipexSetupCommand(args: Record<string, unknown>): Operation<void> {
  yield* issuanceCommand(args, "recipient");
}
