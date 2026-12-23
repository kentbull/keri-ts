import { type Operation } from "npm:effection@^3.6.0";
import { resolveOobi } from "../../app/bootstrap/oobi-resolving.ts";
import { OOBI_MAILBOX_TOPIC, OOBI_REQUEST_ROUTE, oobiRequestExn } from "../../app/bootstrap/oobiery.ts";
import { sendExchangeMessage } from "../../app/exchanges/exchange-messaging.ts";
import { systemClock } from "../../app/runtime/runtime-clock.ts";
import { NodeHttpClient } from "../../app/transport/node-http-client.ts";
import { ValidationError } from "../../core/errors.ts";
import { EndpointRoles, isEndpointRole } from "../../core/roles.ts";
import { parseBooleanOption, parseStringOption } from "../common/parsing.ts";

import { withAgentRuntime, withExistingHab } from "../common/context.ts";
import { withRuntimeWorkers } from "../common/runtime-workers.ts";

/** Parsed arguments for `tufa oobi generate`. */
interface OobiGenerateArgs {
  name?: string;
  base?: string;
  headDirPath?: string;
  passcode?: string;
  alias?: string;
  role?: string;
  compat?: boolean;
}

/** Parsed arguments for `tufa oobi resolve`. */
interface OobiResolveArgs {
  name?: string;
  base?: string;
  headDirPath?: string;
  passcode?: string;
  url?: string;
  oobiAlias?: string;
  compat?: boolean;
}

interface OobiRequestArgs {
  name?: string;
  base?: string;
  headDirPath?: string;
  passcode?: string;
  alias?: string;
  recipient?: string;
  url?: string;
  compat?: boolean;
}

/**
 * Choose one preferred URL from a scheme-keyed location map.
 *
 * Current preference order is `https`, then `http`, then the first remaining
 * stored scheme.
 */
function preferredUrl(urls: Record<string, string>): string | null {
  return urls.https ?? urls.http ?? Object.values(urls)[0] ?? null;
}

/** Strip any legacy path component so mailbox OOBIs stay canonical. */
function canonicalOobiOrigin(url: string): string {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}`;
}

/**
 * Implement `tufa oobi generate` from locally accepted endpoint/location state.
 *
 * Source of truth:
 * - controller URLs come from `locs.`
 * - mailbox/agent URLs come from `ends.` + `locs.`
 * - witness URLs come from the current key-state witness set plus `locs.`
 *
 * The command is intentionally readonly; it does not attempt to heal or fetch
 * missing state.
 */
export function* oobiGenerateCommand(
  args: Record<string, unknown>,
): Operation<void> {
  const commandArgs: OobiGenerateArgs = {
    name: parseStringOption(args.name, "name"),
    base: parseStringOption(args.base, "base"),
    headDirPath: parseStringOption(args.headDirPath, "headDirPath"),
    passcode: parseStringOption(args.passcode, "passcode"),
    alias: parseStringOption(args.alias, "alias"),
    role: parseStringOption(args.role, "role"),
    compat: parseBooleanOption(args.compat, "compat"),
  };

  if (!commandArgs.name) {
    throw new ValidationError("Name is required and cannot be empty");
  }
  if (!commandArgs.alias) {
    throw new ValidationError("Alias is required and cannot be empty");
  }
  if (!commandArgs.role || !isEndpointRole(commandArgs.role)) {
    throw new ValidationError(
      `Unsupported OOBI role ${String(commandArgs.role)}`,
    );
  }
  const role = commandArgs.role;

  yield* withExistingHab(
    commandArgs,
    commandArgs.alias,
    {
      compat: commandArgs.compat ?? false,
      readonly: true,
      skipConfig: false,
      skipSignator: true,
    },
    function*({ hby, hab }) {
      const urls: string[] = [];
      switch (role) {
        case EndpointRoles.controller: {
          const url = preferredUrl(hab.fetchUrls(hab.pre));
          if (!url) {
            throw new ValidationError(
              `No controller endpoint URL is stored for ${hab.pre}`,
            );
          }
          urls.push(`${url.replace(/\/$/, "")}/oobi/${hab.pre}/controller`);
          break;
        }
        case EndpointRoles.agent:
        case EndpointRoles.mailbox: {
          const ends = hab.endsFor(hab.pre)[role] ?? {};
          for (const [eid, surls] of Object.entries(ends)) {
            const url = preferredUrl(surls);
            if (url) {
              urls.push(
                `${canonicalOobiOrigin(url)}/oobi/${hab.pre}/${role}/${eid}`,
              );
            }
          }
          if (urls.length === 0) {
            throw new ValidationError(
              `No ${role} endpoint URL is stored for ${hab.pre}`,
            );
          }
          break;
        }
        case EndpointRoles.witness: {
          const state = hby.db.getState(hab.pre);
          for (const witness of state?.b ?? []) {
            const url = preferredUrl(hab.fetchUrls(witness));
            if (url) {
              urls.push(
                `${url.replace(/\/$/, "")}/oobi/${hab.pre}/witness/${witness}`,
              );
            }
          }
          if (urls.length === 0) {
            throw new ValidationError(
              `No witness endpoint URLs are stored for ${hab.pre}`,
            );
          }
          break;
        }
      }

      for (const url of urls) {
        console.log(url);
      }
    },
  );
}

/**
 * Implement `tufa oobi resolve` using a command-local shared runtime host.
 *
 * The command queues one OOBI job, runs the shared workers, and succeeds only if
 * the URL lands in `roobi.`. Any reply/event material fetched from the OOBI is
 * forced through the same parser/routing path used by the long-lived host. It
 * waits on that URL's own record, never on unrelated pending runtime work such
 * as group proposals or delegation escrows.
 */
export function* oobiResolveCommand(
  args: Record<string, unknown>,
): Operation<void> {
  const commandArgs: OobiResolveArgs = {
    name: parseStringOption(args.name, "name"),
    base: parseStringOption(args.base, "base"),
    headDirPath: parseStringOption(args.headDirPath, "headDirPath"),
    passcode: parseStringOption(args.passcode, "passcode"),
    url: parseStringOption(args.url, "url"),
    oobiAlias: parseStringOption(args.oobiAlias, "oobiAlias"),
    compat: parseBooleanOption(args.compat, "compat"),
  };

  if (!commandArgs.name) {
    throw new ValidationError("Name is required and cannot be empty");
  }
  if (!commandArgs.url) {
    throw new ValidationError("OOBI URL is required and cannot be empty");
  }
  const url = commandArgs.url;

  yield* withAgentRuntime(
    commandArgs,
    {
      compat: commandArgs.compat ?? false,
      readonly: false,
      skipConfig: false,
      skipSignator: false,
    },
    function*({ runtime }) {
      const result = yield* withRuntimeWorkers(
        runtime,
        { pollMailbox: false },
        () =>
          resolveOobi(
            runtime.results,
            { oobiery: runtime.oobiery, db: runtime.hby.db },
            url,
            { alias: commandArgs.oobiAlias, timeoutMs: 30_000 },
          ),
      );
      if (result.outcome === "timed-out") {
        throw new Error(`OOBI ${url} did not resolve within ${result.timeoutMs}ms.`);
      }
      if (result.status.state === "failed") {
        throw new ValidationError(`OOBI ${url} failed: ${result.status.reason}`);
      }
      console.log(url);
    },
  );
}

/**
 * Implement `tufa oobi request` through the mailbox-first EXN transport path.
 *
 * This mirrors KERIpy's `"/oobis"` route while keeping the CLI and transport
 * ownership aligned with other outbound messaging commands.
 *
 * @param args Parsed command flags and positionals; required identifiers and policy values are validated before effects.
 */
export function* oobiRequestCommand(
  args: Record<string, unknown>,
): Operation<void> {
  const commandArgs: OobiRequestArgs = {
    name: parseStringOption(args.name, "name"),
    base: parseStringOption(args.base, "base"),
    headDirPath: parseStringOption(args.headDirPath, "headDirPath"),
    passcode: parseStringOption(args.passcode, "passcode"),
    alias: parseStringOption(args.alias, "alias"),
    recipient: parseStringOption(args.recipient, "recipient"),
    url: parseStringOption(args.url, "url"),
    compat: parseBooleanOption(args.compat, "compat"),
  };

  if (!commandArgs.name) {
    throw new ValidationError("Name is required and cannot be empty");
  }
  if (!commandArgs.alias) {
    throw new ValidationError("Alias is required and cannot be empty");
  }
  if (!commandArgs.recipient) {
    throw new ValidationError("Recipient alias or prefix is required.");
  }
  if (!commandArgs.url) {
    throw new ValidationError("OOBI URL is required and cannot be empty");
  }
  const recipient = commandArgs.recipient;
  const url = commandArgs.url;

  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError(`Unsupported OOBI scheme ${parsed.protocol}`);
  }

  yield* withExistingHab(
    commandArgs,
    commandArgs.alias,
    {
      compat: commandArgs.compat ?? false,
      readonly: false,
      skipConfig: false,
      skipSignator: false,
    },
    function*({ hby, hab }) {
      const exn = oobiRequestExn(hab, recipient, url);
      const { serder } = yield* sendExchangeMessage(
        hby,
        hab,
        new NodeHttpClient(),
        systemClock,
        {
          dest: recipient,
          route: OOBI_REQUEST_ROUTE,
          topic: OOBI_MAILBOX_TOPIC,
          payload: (exn.ked?.a as Record<string, unknown>) ?? {
            dest: recipient,
            oobi: url,
          },
        },
      );
      console.log("Sent OOBI request");
      console.log(serder.pretty());
    },
  );
}
