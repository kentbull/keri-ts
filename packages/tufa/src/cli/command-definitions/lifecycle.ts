/**
 * Commander registrations for lifecycle and environment-management commands.
 *
 * Topic boundary:
 * - keystore/environment creation
 * - identifier establishment/rotation lifecycle
 * - long-lived agent hosting
 */
import { Command } from "npm:commander@^10.0.1";
import type { CommandDispatch } from "../command-types.ts";
import { tufaCliVersionLine } from "../version-display.ts";
import { registerMultisigCmd } from "./multisig.ts";
import { addWitnessAuthOptions, collectOption, witnessAuthArgs } from "./options.ts";
import { registerDispatchedCommand, registerKeriCliCommand } from "./shared.ts";

/** Register lifecycle-oriented top-level commands. */
export function registerLifecycleCmds(
  program: Command,
  dispatch: CommandDispatch,
): void {
  registerVersionCmd(program);
  registerInitCmd(program, dispatch);
  registerInceptCmd(program, dispatch);
  registerRotateCmd(program, dispatch);
  registerInteractCmd(program, dispatch);
  registerMultisigCmd(program, dispatch);
  registerDelegateCmd(program, dispatch);
  registerAgentCmd(program, dispatch);
}

/** Register the lightweight version command that bypasses lazy command dispatch. */
function registerVersionCmd(program: Command): void {
  program
    .command("version")
    .description("Show tufa version")
    .action(() => {
      console.log(tufaCliVersionLine());
    });
}

/** Register the keystore/bootstrap creation command. */
function registerInitCmd(program: Command, dispatch: CommandDispatch): void {
  registerKeriCliCommand(
    program
      .command("init")
      .description("Create a database and keystore")
      .option(
        "-n, --name <name>",
        "Keystore name and file location of KERI keystore (required)",
      )
      .option(
        "-b, --base <base>",
        "Additional optional prefix to file location of KERI keystore",
      )
      .option(
        "--head-dir <dir>",
        "Directory override for database and keystore root (default fallback: ~/.tufa)",
      )
      .option("-t, --temp", "Create a temporary keystore, used for testing")
      .option("-s, --salt <salt>", "Qualified base64 salt for creating key pairs")
      .option(
        "-c, --config-dir <dir>",
        "Directory override for configuration data",
      )
      .option("--config-file <file>", "Configuration filename override")
      .option(
        "-p, --passcode <passcode>",
        "Encryption passcode (first 21 characters used; not saved)",
      )
      .option("--nopasscode", "Create an unencrypted keystore")
      .option(
        "-a, --aeid <aeid>",
        "Qualified base64 of non-transferable identifier prefix for authentication and encryption of secrets in keystore",
      )
      .option(
        "-e, --seed <seed>",
        "Qualified base64 private-signing key (seed) for the aeid from which the private decryption key may be derived",
      ),
    dispatch,
    "init",
    "initCommand",
    (options) => ({
      name: options.name,
      base: options.base,
      headDirPath: options.headDir,
      temp: options.temp || false,
      salt: options.salt,
      configDir: options.configDir,
      configFile: options.configFile,
      passcode: options.passcode,
      nopasscode: options.nopasscode || false,
      aeid: options.aeid,
      seed: options.seed,
    }),
  );
}

/** Register the local identifier inception command surface. */
function registerInceptCmd(program: Command, dispatch: CommandDispatch): void {
  registerKeriCliCommand(
    program
      .command("incept")
      .description("Initialize a prefix")
      .requiredOption(
        "-n, --name <name>",
        "Keystore name and file location of KERI keystore",
      )
      .option(
        "-b, --base <base>",
        "Additional optional prefix to file location of KERI keystore",
      )
      .option(
        "--head-dir <dir>",
        "Directory override for database and keystore root (default fallback: ~/.tufa)",
      )
      .option(
        "-c, --config-dir <dir>",
        "Directory override for configuration data",
      )
      .option("--config-file <file>", "Configuration filename override")
      .option("-p, --passcode <passcode>", "Encryption passcode for keystore")
      .requiredOption(
        "-a, --alias <alias>",
        "Human readable alias for the new identifier prefix",
      )
      .option("-f, --file <file>", "Filename to use to create the identifier", "")
      .option(
        "-tf, --transferable",
        "Whether the prefix is transferable or non-transferable",
      )
      .option(
        "-w, --wits <prefix>",
        "New set of witnesses, replaces all existing witnesses",
        collectOption,
      )
      .option(
        "-t, --toad <toad>",
        "Witness threshold (threshold of accountable duplicity)",
      )
      .option(
        "-ic, --icount <count>",
        "Incepting key count for number of keys used for inception",
      )
      .option("-s, --isith <isith>", "Signing threshold for the inception event")
      .option(
        "-nc, --ncount <count>",
        "Next key count for number of next keys used on first rotation",
      )
      .option("-x, --nsith <nsith>", "Signing threshold for the next rotation")
      .option("-e, --est-only", "Only allow establishment events in KEL")
      .option(
        "-d, --data <data>",
        "Anchor data, '@' allowed",
        collectOption,
      )
      .option("-di, --delpre <prefix>", "Delegator AID for delegated identifiers")
      .option("--proxy <alias>", "Alias for delegation communication proxy")
      .option("--version <version>", "KERI protocol version for the inception event, such as 1.0 or 2.0 (default 2.0)")
      .option(
        "--receipt-endpoint",
        "Attempt to connect to witness receipt endpoint for witness receipts.",
        false,
      ),
    dispatch,
    "incept",
    "inceptCommand",
    (options) => ({
      name: options.name,
      base: options.base,
      headDirPath: options.headDir,
      configDir: options.configDir,
      configFile: options.configFile,
      passcode: options.passcode,
      alias: options.alias,
      file: options.file,
      transferable: options.transferable,
      wits: options.wits,
      toad: options.toad,
      icount: options.icount,
      isith: options.isith,
      ncount: options.ncount,
      nsith: options.nsith,
      estOnly: options.estOnly,
      data: options.data,
      delpre: options.delpre,
      proxy: options.proxy,
      endpoint: options.receiptEndpoint || false,
      version: options.version,
    }),
  );
}

/**
 * Register the single-sig rotation command surface.
 *
 * Maintainer note:
 * - the option set intentionally mirrors KLI even where runtime support is not
 *   yet complete, because parser/help parity is tracked independently from
 *   implementation parity
 */
function registerRotateCmd(program: Command, dispatch: CommandDispatch): void {
  registerDispatchedCommand(
    addWitnessAuthOptions(
      program
        .command("rotate")
        .description("Rotate keys")
        .requiredOption("-n, --name <name>", "Keystore name")
        .requiredOption(
          "-a, --alias <alias>",
          "Human readable alias for the identifier prefix",
        )
        .option("-b, --base <base>", "Optional base path prefix")
        .option("--compat", "Use KERIpy compatibility-mode path layout")
        .option(
          "--head-dir <dir>",
          "Directory override for database and keystore root (default fallback: ~/.tufa)",
        )
        .option("-p, --passcode <passcode>", "Encryption passcode for keystore")
        .option(
          "-f, --file <file>",
          "File path of config options (JSON) for rotation",
          "",
        )
        .option(
          "-C, --next-count <count>",
          "Count of pre-rotated keys (signing keys after next rotation).",
        )
        .option("--proxy <alias>", "Alias for delegation communication proxy")
        .option("-i, --isith <isith>", "Current signing threshold")
        .option("-x, --nsith <nsith>", "Next signing threshold")
        .option(
          "-t, --toad <toad>",
          "Witness threshold (threshold of accountable duplicity)",
        )
        .option(
          "-w, --witnesses <prefix>",
          "New set of witnesses, replaces all existing witnesses",
          collectOption,
        )
        .option(
          "-c, --witness-cut <prefix>",
          "Witness prefix to remove",
          collectOption,
        )
        .option(
          "-A, --witness-add <prefix>",
          "Witness prefix to add",
          collectOption,
        )
        .option(
          "-d, --data <data>",
          "Anchor data, '@' allowed",
          collectOption,
        )
        .option(
          "--version <version>",
          "KERI protocol version for the rotation event; matches the accepted KEL by default, or 2.0 to upgrade a 1.0 KEL",
        ),
      true,
    ),
    dispatch,
    {
      name: "rotate",
      load: () => import("../commands/rotate.ts"),
      exportName: "rotateWithCredentialsCommand",
      args: (options) => ({
        name: options.name,
        alias: options.alias,
        base: options.base,
        compat: options.compat || false,
        headDirPath: options.headDir,
        passcode: options.passcode,
        file: options.file,
        nextCount: options.nextCount,
        ...witnessAuthArgs(options),
        proxy: options.proxy,
        isith: options.isith,
        nsith: options.nsith,
        toad: options.toad,
        witnesses: options.witnesses,
        cuts: options.witnessCut,
        witnessAdd: options.witnessAdd,
        data: options.data,
        version: options.version,
      }),
    },
  );
}

/** Register the single-sig interaction command surface. */
function registerInteractCmd(
  program: Command,
  dispatch: CommandDispatch,
): void {
  registerKeriCliCommand(
    addWitnessAuthOptions(
      program
        .command("interact")
        .description("Create and publish an interaction event")
        .requiredOption("-n, --name <name>", "Keystore name")
        .requiredOption(
          "-a, --alias <alias>",
          "Human readable alias for the identifier prefix",
        )
        .option("-b, --base <base>", "Optional base path prefix")
        .option("--compat", "Use KERIpy compatibility-mode path layout")
        .option(
          "--head-dir <dir>",
          "Directory override for database and keystore root (default fallback: ~/.tufa)",
        )
        .option("-p, --passcode <passcode>", "Encryption passcode for keystore")
        .option(
          "-d, --data <data>",
          "Anchor data, '@' allowed",
          collectOption,
          [],
        )
        .option("--version <version>", "KERI protocol version for the interaction event; must match the accepted KEL"),
    ),
    dispatch,
    "interact",
    "interactCommand",
    (options) => ({
      name: options.name,
      alias: options.alias,
      base: options.base,
      compat: options.compat || false,
      headDirPath: options.headDir,
      passcode: options.passcode,
      data: options.data || [],
      ...witnessAuthArgs(options),
      version: options.version,
    }),
  );
}

/** Register delegated-approval lifecycle commands. */
function registerDelegateCmd(
  program: Command,
  dispatch: CommandDispatch,
): void {
  const delegate = program
    .command("delegate")
    .description("Delegation lifecycle commands");

  registerKeriCliCommand(
    delegate
      .command("confirm")
      .description("Approve delegated events anchored to one local delegator")
      .requiredOption("-n, --name <name>", "Keystore name")
      .requiredOption(
        "-a, --alias <alias>",
        "Human readable alias for the delegator identifier prefix",
      )
      .option("-b, --base <base>", "Optional base path prefix")
      .option("--compat", "Use KERIpy compatibility-mode path layout")
      .option(
        "--head-dir <dir>",
        "Directory override for database and keystore root (default fallback: ~/.tufa)",
      )
      .option("-p, --passcode <passcode>", "Encryption passcode for keystore")
      .option(
        "--interact",
        "Use an interaction event instead of a rotation event for approval",
        false,
      )
      .option(
        "--auto",
        "Approve all pending delegated events for this delegator in order",
        false,
      )
      .option(
        "-z, --authenticate",
        "Prompt the controller for authentication codes for each witness",
        false,
      )
      .option(
        "--code <code>",
        "<Witness AID>:<code> formatted witness auth codes",
        collectOption,
        [],
      )
      .option("--code-time <time>", "Time the witness codes were captured.")
      .option(
        "--timeout <seconds>",
        "Seconds for each wait: for a request, a group delegator's anchor and the delegate's event (default 30)",
      ),
    dispatch,
    "delegate.confirm",
    "delegateConfirmCommand",
    (options) => ({
      name: options.name,
      alias: options.alias,
      base: options.base,
      compat: options.compat || false,
      headDirPath: options.headDir,
      passcode: options.passcode,
      interact: options.interact || false,
      auto: options.auto || false,
      authenticate: options.authenticate || false,
      code: options.code || [],
      codeTime: options.codeTime,
      timeout: options.timeout,
    }),
  );
}

/** Register the long-lived protocol host command surface. */
function registerAgentCmd(program: Command, dispatch: CommandDispatch): void {
  registerDispatchedCommand(
    program
      .command("agent")
      .description("Start the KERI agent server")
      .requiredOption("-n, --name <name>", "Keystore name")
      .option("-b, --base <base>", "Optional base path prefix")
      .option(
        "-c, --config-dir <dir>",
        "Directory override for configuration data",
      )
      .option("--config-file <file>", "Configuration filename override")
      .option("--compat", "Use KERIpy compatibility-mode path layout")
      .option(
        "--head-dir <dir>",
        "Directory override for database and keystore root (default fallback: ~/.tufa)",
      )
      .option("-P, --passcode <passcode>", "Encryption passcode for keystore")
      .option(
        "--schema <file>",
        "Schema JSON file to host as a data OOBI",
        collectOption,
        [],
      )
      .option(
        "--schema-dir <dir>",
        "Directory of schema JSON files to host as data OOBIs",
        collectOption,
        [],
      )
      .option(
        "-p, --port <port>",
        "Port number for the server (default: 8000)",
        "8000",
      )
      .option("--relay", "Relay for edges: forward the messages of senders that authorized this host as their mailbox"),
    dispatch,
    {
      name: "agent",
      load: () => import("../commands/agent.ts"),
      exportName: "agentCommand",
      args: (options: Record<string, unknown>) => ({
        name: options.name,
        base: options.base,
        configDir: options.configDir,
        configFile: options.configFile,
        compat: options.compat || false,
        headDirPath: options.headDir,
        passcode: options.passcode,
        schema: options.schema || [],
        schemaDir: options.schemaDir || [],
        port: options.port,
        relay: options.relay || false,
      }),
    },
  );
}
