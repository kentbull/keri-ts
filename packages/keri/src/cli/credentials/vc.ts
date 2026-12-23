import { concatBytes } from "cesr-ts";
import type { Operation } from "npm:effection@^3.6.0";
import { importCredentialStream } from "../../app/credentials/credential-importing.ts";
import {
  type CredentialRevokeResult,
  deliverCredentialRevocation,
  revocationRecipients,
  revokeCredential,
} from "../../app/credentials/credential-revoking.ts";
import {
  createCredential,
  credentialRegistryRecords,
  credentialRegistryStatus,
  credentialStreamBytes,
  exportCredentialStream,
  inceptCredentialRegistry,
  type IssueResult,
  listCredentials,
  pinSchemaBytes,
  type RegistryResult,
} from "../../app/credentials/credential-workflows.ts";
import { waitForIssuedCredential, waitForTelEvent } from "../../app/credentials/tel-completion.ts";
import type { Hab, Habery } from "../../app/identity/habbing.ts";
import { isLocalGroupHab, localGroupMember } from "../../app/multisig/group-members.ts";
import {
  type CredentialProposeDeps,
  proposeCredentialIssue,
  proposeCredentialRegistry,
  proposeCredentialRevocation,
} from "../../app/multisig/proposing.ts";
import type { AgentRuntime } from "../../app/runtime/agent-runtime.ts";
import { ValidationError } from "../../core/errors.ts";
import { Reger } from "../../db/reger.ts";
import type { Regery } from "../../vdr/credentialing.ts";
import { withAgentRuntime, withExistingHabery } from "../common/context.ts";
import { parseBooleanOption, parseNumberOption, parseStringListOption, parseStringOption } from "../common/parsing.ts";
import { withRuntimeWorkers } from "../common/runtime-workers.ts";

interface VcBaseArgs {
  name?: string;
  base?: string;
  headDirPath?: string;
  passcode?: string;
  compat?: boolean;
}

interface VcRegistryArgs extends VcBaseArgs {
  alias?: string;
  registryName?: string;
  estOnly?: boolean;
  usage?: string;
}

interface VcCreateArgs extends VcBaseArgs {
  alias?: string;
  registryName?: string;
  schema?: string;
  schemaFile?: string;
  recipient?: string;
  data?: string;
  edges?: string;
  rules?: string;
  out?: string;
}

interface VcSaidArgs extends VcBaseArgs {
  alias?: string;
  registryName?: string;
  said?: string;
  recipient?: string;
  out?: string;
  send?: string[];
}

interface VcListArgs extends VcBaseArgs {
  alias?: string;
  aid?: string;
  schema?: string;
  issued?: boolean;
}

interface VcImportArgs extends VcBaseArgs {
  /** Finite CESR file; absence selects stdin, read after command validation. */
  inPath?: string;
  /** Positive finite post-EOF settlement window in milliseconds; the importer floors with a one-millisecond minimum. */
  settlementTimeoutMs: number;
}

interface VcSchemaImportArgs extends VcBaseArgs {
  schema?: string[];
}

/** Implement `tufa vc schema import` by pinning JSON schemas into `schema.`. */
export function* vcSchemaImportCommand(args: Record<string, unknown>): Operation<void> {
  const vcArgs: VcSchemaImportArgs = {
    ...baseArgs(args),
    schema: asStringList(args.schema, "schema"),
  };
  yield* withVcHabery(vcArgs, function*({ hby }) {
    for (const path of vcArgs.schema ?? []) {
      const schema = pinSchemaBytes(hby, Deno.readFileSync(path));
      console.log(JSON.stringify({ schema, path }));
    }
  });
}

/**
 * Implement `tufa vc registry incept` for single-sig or group registries.
 *
 * @param args Parsed command flags and positionals; required identifiers and policy values are validated before effects.
 */
export function* vcRegistryInceptCommand(
  args: Record<string, unknown>,
): Operation<RegistryResult> {
  const vcArgs = registryArgs(args);
  const timeout = publicationTimeout(args.timeout);
  return yield* withVcRuntime(vcArgs, function*({ hby, runtime, rgy }) {
    const hab = requireHab(hby, vcArgs.alias);
    const group = isLocalGroupHab(hby, hab);
    const signer = group ? localGroupMember(hby, hab.pre) : hab;
    return yield* withRuntimeWorkers(runtime, { hab: signer, pollMailbox: group }, function*() {
      const deadline = runtime.clock.now() + timeout * 1000;
      const options = { registryName: vcArgs.registryName!, estOnly: vcArgs.estOnly, usage: vcArgs.usage };
      const created = group
        ? yield* proposeCredentialRegistry(proposeDeps(rgy, runtime), hab, options, GROUP_INPUTS)
        : yield* inceptCredentialRegistry(rgy, runtime.reactor, runtime.postman, hab, options);
      const waited = yield* waitForTelEvent(runtime.results, rgy, created.registry!, 0, {
        timeoutMs: remainingMs(runtime, deadline),
      });
      created.publicationComplete = waited.outcome === "settled";
      // Report the accepted state the wait ended with; sending the proposal is not acceptance.
      if (created.group) {
        created.group.accepted = rgy.reger.tels.getOn(created.registry!, 0)?.qb64 === created.registry;
        if (created.group.accepted) created.group.status = "accept";
      }
      return created;
    });
  });
}

/** Implement `tufa vc registry list` from local `Reger.regs` state. */
export function* vcRegistryListCommand(args: Record<string, unknown>): Operation<void> {
  const vcArgs = baseArgs(args);
  yield* withVcRuntime(vcArgs, function*({ reger }) {
    for (const record of credentialRegistryRecords(reger)) {
      console.log(JSON.stringify(record));
    }
  });
}

/** Implement `tufa vc registry status` from current TEL registry state. */
export function* vcRegistryStatusCommand(args: Record<string, unknown>): Operation<void> {
  const vcArgs = registryArgs(args, { aliasRequired: false });
  yield* withVcRuntime(vcArgs, function*({ rgy }) {
    console.log(JSON.stringify(credentialRegistryStatus(rgy, vcArgs.registryName!)));
  });
}

/**
 * Implement `tufa vc create` by constructing and issuing one registry-backed ACDC.
 *
 * @param args Parsed command flags and positionals; required identifiers and policy values are validated before effects.
 */
export function* vcCreateCommand(args: Record<string, unknown>): Operation<IssueResult> {
  const timeout = publicationTimeout(args.timeout);
  const vcArgs: VcCreateArgs = {
    ...baseArgs(args),
    alias: parseStringOption(args.alias, "alias"),
    registryName: parseStringOption(args.registryName, "registryName"),
    schema: parseStringOption(args.schema, "schema"),
    schemaFile: parseStringOption(args.schemaFile, "schemaFile"),
    recipient: parseStringOption(args.recipient, "recipient"),
    data: parseStringOption(args.data, "data"),
    edges: parseStringOption(args.edges, "edges"),
    rules: parseStringOption(args.rules, "rules"),
    out: parseStringOption(args.out, "out"),
  };
  requireNonEmpty(vcArgs.alias, "Alias");
  requireNonEmpty(vcArgs.registryName, "Registry name");
  const data = parseSubjectDataArg(vcArgs.data) ?? {};
  const edges = parseJsonSectionArg(vcArgs.edges, "edges");
  const rules = parseJsonSectionArg(vcArgs.rules, "rules");

  return yield* withVcRuntime(vcArgs, function*({ hby, runtime, reger, rgy }) {
    const schema = vcArgs.schemaFile ? pinSchemaBytes(hby, Deno.readFileSync(vcArgs.schemaFile)) : vcArgs.schema;
    requireNonEmpty(schema, "Schema");
    const recipient = vcArgs.recipient ? resolveAid(hby, vcArgs.recipient) : undefined;
    const registry = rgy.registryByName(vcArgs.registryName!);
    if (!registry) throw new ValidationError(`Registry ${vcArgs.registryName} not found.`);
    const issuer = requireHab(hby, vcArgs.alias);
    if (issuer.pre !== registry.hab.pre) throw new ValidationError("Selected alias does not control this registry.");
    const group = isLocalGroupHab(hby, issuer);
    const signer = group ? localGroupMember(hby, issuer.pre) : issuer;
    const result = yield* withRuntimeWorkers(runtime, { hab: signer, pollMailbox: group }, function*() {
      const deadline = runtime.clock.now() + timeout * 1000;
      const options = { registryName: vcArgs.registryName!, schema: schema!, recipient, data, edges, rules };
      const created = group
        ? yield* proposeCredentialIssue(proposeDeps(rgy, runtime), options, GROUP_INPUTS)
        : yield* createCredential(rgy, runtime.reactor, runtime.postman, options);
      yield* waitForIssuedCredential(runtime.results, rgy, created.creder.said!, {
        timeoutMs: remainingMs(runtime, deadline),
      });
      const saved = rgy.reger.saved.get(created.creder.said!) !== null;
      created.publicationComplete = rgy.publication.complete(created.creder.said!);
      if (saved) created.status = "accept";
      if (created.group) {
        created.group.saved = saved;
        if (rgy.reger.tels.getOn(created.creder.said!, 0)?.qb64 === created.tel) created.group.telStatus = "accept";
      }
      return created;
    });
    if (vcArgs.out) {
      writeBytes(credentialStreamBytes(hby, reger, result.creder, result.recipient), vcArgs.out);
    }
    return result;
  });
}

/** Implement `tufa vc list` over verifier-backed wallet indexes. */
export function* vcListCommand(args: Record<string, unknown>): Operation<void> {
  const vcArgs: VcListArgs = {
    ...baseArgs(args),
    alias: parseStringOption(args.alias, "alias"),
    aid: parseStringOption(args.aid, "aid"),
    schema: parseStringOption(args.schema, "schema"),
    issued: parseBooleanOption(args.issued, "issued"),
  };
  yield* withVcRuntime(vcArgs, function*({ hby, rgy }) {
    const aid = vcArgs.aid ?? (vcArgs.alias ? requireHab(hby, vcArgs.alias).pre : undefined);
    for (
      const item of listCredentials(rgy, { issued: vcArgs.issued ?? false, aid, schema: vcArgs.schema })
    ) {
      console.log(JSON.stringify(item));
    }
  });
}

/** Implement `tufa vc export` as a KERIpy-compatible credential support stream. */
export function* vcExportCommand(args: Record<string, unknown>): Operation<void> {
  const vcArgs: VcSaidArgs = {
    ...baseArgs(args),
    said: parseStringOption(args.said, "said"),
    recipient: parseStringOption(args.recipient, "recipient"),
    out: parseStringOption(args.out, "out"),
  };
  requireNonEmpty(vcArgs.said, "Credential SAID");
  yield* withVcRuntime(vcArgs, function*({ hby, reger }) {
    const recipient = vcArgs.recipient ? resolveAid(hby, vcArgs.recipient) : undefined;
    const result = exportCredentialStream(hby, reger, vcArgs.said!, recipient);
    writeBytes(result.bytes, vcArgs.out);
  });
}

/**
 * Import finite CESR input and report its observed records' persisted acceptance.
 * Validate the settlement deadline before opening stores or reading input. The importer owns
 * normalization and post-EOF settlement; incomplete results are printed before command failure.
 *
 * @param args Parsed store/file choices and positive finite settlementTimeoutMs, default 5000 milliseconds.
 * Input is buffered before parser ownership begins; fractions are floored with a one-millisecond minimum.
 * @throws ValidationError for an invalid deadline or incomplete acceptance; intake and cleanup failures propagate.
 */
export function* vcImportCommand(args: Record<string, unknown>): Operation<void> {
  const settlementTimeoutMs = parseNumberOption(args.settlementTimeoutMs, "--settlement-timeout-ms") ?? 5_000;
  if (settlementTimeoutMs <= 0) {
    throw new ValidationError("--settlement-timeout-ms must be finite and positive.");
  }
  const vcArgs: VcImportArgs = {
    ...baseArgs(args),
    inPath: parseStringOption(args.inPath, "inPath"),
    settlementTimeoutMs,
  };
  yield* withVcRuntime(vcArgs, function*({ runtime, reger }) {
    const result = yield* importCredentialStream(
      runtime.results,
      runtime.protocol,
      reger,
      readBytes(vcArgs.inPath),
      vcArgs.settlementTimeoutMs,
    );
    console.log(JSON.stringify(result));
    if (!result.complete) {
      throw new ValidationError(
        "Credential import incomplete; inspect the unaccepted identities and stderr diagnostics.",
      );
    }
  });
}

/**
 * Implement `tufa vc revoke`, including optional revocation delivery/export.
 *
 * @param args Parsed command flags and positionals; required identifiers and policy values are validated before effects.
 */
export function* vcRevokeCommand(args: Record<string, unknown>): Operation<CredentialRevokeResult> {
  const timeout = publicationTimeout(args.timeout);
  const vcArgs: VcSaidArgs = {
    ...baseArgs(args),
    alias: parseStringOption(args.alias, "alias"),
    registryName: parseStringOption(args.registryName, "registryName"),
    said: parseStringOption(args.said, "said"),
    recipient: parseStringOption(args.recipient, "recipient"),
    out: parseStringOption(args.out, "out"),
    send: asStringList(args.send, "send"),
  };
  requireNonEmpty(vcArgs.registryName, "Registry name");
  requireNonEmpty(vcArgs.said, "Credential SAID");
  return yield* withVcRuntime(vcArgs, function*({ hby, runtime, reger, rgy }) {
    const registry = rgy.registryByName(vcArgs.registryName!);
    if (!registry) throw new ValidationError(`Registry ${vcArgs.registryName} not found.`);
    if (vcArgs.alias && requireHab(hby, vcArgs.alias).pre !== registry.hab.pre) {
      throw new ValidationError("Selected alias does not control this registry.");
    }
    if ((vcArgs.send?.length ?? 0) > 0 && !vcArgs.alias) {
      throw new ValidationError("Alias is required when sending revocation events.");
    }
    const group = isLocalGroupHab(hby, registry.hab);
    const signer = group ? localGroupMember(hby, registry.hab.pre) : registry.hab;
    const result = yield* withRuntimeWorkers(runtime, { hab: signer, pollMailbox: group }, function*() {
      const deadline = runtime.clock.now() + timeout * 1000;
      const options = { registryName: vcArgs.registryName!, credentialSaid: vcArgs.said! };
      const revoked = group
        ? yield* proposeCredentialRevocation(proposeDeps(rgy, runtime), options, GROUP_INPUTS)
        : yield* revokeCredential(rgy, runtime.reactor, runtime.postman, options);
      const waited = yield* waitForTelEvent(runtime.results, rgy, revoked.said, 1, {
        timeoutMs: remainingMs(runtime, deadline),
      });
      revoked.publicationComplete = waited.outcome === "settled";
      revoked.accepted = reger.tels.getOn(revoked.said, 1)?.qb64 === revoked.tel;
      if (revoked.accepted) revoked.status = "accept";
      const recipients = revocationRecipients(revoked.creder, vcArgs.send ?? [], !!vcArgs.alias);
      if (recipients.length > 0) {
        revoked.deliveries = yield* deliverCredentialRevocation(rgy, runtime.postman, revoked.said, recipients);
      }
      return revoked;
    });
    if (vcArgs.out && result.accepted && result.publicationComplete) {
      const recipient = vcArgs.recipient ? resolveAid(hby, vcArgs.recipient) : result.creder.issuee ?? "";
      writeBytes(credentialStreamBytes(hby, reger, result.creder, recipient), vcArgs.out);
    }
    return result;
  });
}

/** Every group member submits receipts for the anchors it proposes, as this command always has. */
const GROUP_INPUTS = { fallbackAfterMs: 0 };

function proposeDeps(rgy: Regery, runtime: AgentRuntime): CredentialProposeDeps {
  return { rgy, input: runtime.reactor, postman: runtime.postman, counselor: runtime.counselor };
}

function baseArgs(args: Record<string, unknown>): VcBaseArgs {
  return {
    name: parseStringOption(args.name, "name"),
    base: parseStringOption(args.base, "base"),
    headDirPath: parseStringOption(args.headDirPath, "headDirPath"),
    passcode: parseStringOption(args.passcode, "passcode"),
    compat: parseBooleanOption(args.compat, "compat"),
  };
}

function registryArgs(
  args: Record<string, unknown>,
  { aliasRequired = true }: { aliasRequired?: boolean } = {},
): VcRegistryArgs {
  const parsed: VcRegistryArgs = {
    ...baseArgs(args),
    alias: parseStringOption(args.alias, "alias"),
    registryName: parseStringOption(args.registryName, "registryName"),
    estOnly: parseBooleanOption(args.estOnly, "estOnly"),
    usage: parseStringOption(args.usage, "usage"),
  };
  if (aliasRequired) {
    requireNonEmpty(parsed.alias, "Alias");
  }
  requireNonEmpty(parsed.registryName, "Registry name");
  return parsed;
}

interface VcHaberyContext {
  hby: Habery;
}

interface VcRuntimeContext extends VcHaberyContext {
  runtime: AgentRuntime;
  reger: Reger;
  rgy: Regery;
}

function* withVcHabery<TResult>(
  args: VcBaseArgs,
  use: (context: VcHaberyContext) => Operation<TResult>,
): Operation<TResult> {
  requireNonEmpty(args.name, "Name");
  return yield* withExistingHabery(args, vcOpenOptions(args), use);
}

function* withVcRuntime<TResult>(
  args: VcBaseArgs,
  use: (context: VcRuntimeContext) => Operation<TResult>,
): Operation<TResult> {
  requireNonEmpty(args.name, "Name");
  return yield* withAgentRuntime(args, vcOpenOptions(args), function*({ hby, runtime }) {
    const rgy = runtime.vdr;
    if (!rgy) throw new ValidationError("Legacy credential registry is unavailable in this runtime.");
    const reger = rgy.reger;
    return yield* use({ hby, runtime, reger, rgy });
  });
}

function vcOpenOptions(args: VcBaseArgs) {
  return {
    compat: args.compat ?? false,
    skipConfig: true,
  };
}

function requireHab(hby: { habByName(name: string): unknown }, alias: string | undefined): Hab {
  requireNonEmpty(alias, "Alias");
  const hab = hby.habByName(alias!) as { pre?: string } | null;
  if (!hab?.pre) {
    throw new ValidationError(`No local AID found for alias ${alias}.`);
  }
  return hab as Hab;
}

function resolveAid(hby: { habByName(name: string): unknown }, value: string): string {
  const local = hby.habByName(value) as { pre?: string } | null;
  if (local?.pre) {
    return local.pre;
  }
  return value;
}

function parseJsonArg(value: string | undefined): unknown | undefined {
  if (!value) {
    return undefined;
  }
  const text = value.startsWith("@") ? Deno.readTextFileSync(value.slice(1)) : value;
  return JSON.parse(text) as unknown;
}

function parseSubjectDataArg(value: string | undefined): Record<string, unknown> | string | undefined {
  const parsed = parseJsonArg(value);
  if (parsed === undefined) {
    return undefined;
  }
  if (isRecord(parsed) || typeof parsed === "string") {
    return parsed;
  }
  throw new ValidationError("data must be a JSON object or string.");
}

function parseJsonSectionArg(
  value: string | undefined,
  label: string,
): Record<string, unknown> | Record<string, unknown>[] | undefined {
  const parsed = parseJsonArg(value);
  if (parsed === undefined) {
    return undefined;
  }
  if (isRecord(parsed)) {
    return parsed;
  }
  if (Array.isArray(parsed) && parsed.every(isRecord)) {
    return parsed;
  }
  throw new ValidationError(`${label} must be a JSON object or array of objects.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBytes(path: string | undefined): Uint8Array {
  if (path) {
    return Deno.readFileSync(path);
  }
  const chunks: Uint8Array[] = [];
  const buffer = new Uint8Array(64 * 1024);
  while (true) {
    const read = Deno.stdin.readSync(buffer);
    if (read === null) {
      break;
    }
    chunks.push(buffer.slice(0, read));
  }
  return chunks.length === 0 ? new Uint8Array() : concatBytes(...chunks);
}

function writeBytes(bytes: Uint8Array, path: string | undefined): void {
  if (path) {
    Deno.writeFileSync(path, bytes);
    return;
  }
  Deno.stdout.writeSync(bytes);
}

/** Accept the command's scalar/list forms without dropping malformed members. */
function asStringList(value: unknown, label: string): string[] {
  if (typeof value === "string") return [value];
  return parseStringListOption(value, label) ?? [];
}

function requireNonEmpty(value: string | undefined, label: string): void {
  if (!value) {
    throw new ValidationError(`${label} is required and cannot be empty.`);
  }
}

/** What is left until `deadline` on the runtime's clock, at least zero. */
function remainingMs({ clock }: AgentRuntime, deadline: number): number {
  return Math.max(0, deadline - clock.now());
}

/** Publication waits accept explicit zero/fractions and reject malformed or overflowing values before opening storage. */
function publicationTimeout(value: unknown): number {
  const seconds = parseNumberOption(value, "timeout") ?? 60;
  if (seconds < 0 || !Number.isFinite(seconds * 1000)) {
    throw new ValidationError("timeout must be a finite nonnegative duration.");
  }
  return seconds;
}
