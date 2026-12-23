/** Commander registrations for verifier operations; command adapters own effects. */
import { Command } from "npm:commander@^10.0.1";
import type { CommandDispatch } from "../command-types.ts";
import { addGvrsnOption, addStoreOptions, dispatchArgs } from "./options.ts";
import { registerDispatchedCommand } from "./shared.ts";

/** Register verifier-agent policy and timing inputs without opening stores while constructing help. */
export function registerVerifierCmds(program: Command, dispatch: CommandDispatch): void {
  const verifier = program.command("verifier").description("Verifier agent operations");

  registerDispatchedCommand(
    addGvrsnOption(addStoreOptions(
      verifier.command("run")
        .description("Process verifier grants, revocations, and webhook delivery")
        .requiredOption("--hook <url>", "Webhook URL")
        .option("--acdc-v2", "Use retained ACDC v2 views and configured observer standing")
        .option("-a, --alias <alias>", "Local source-query signer for ACDC v2 verification")
        .option("--config <file>", "Verifier schema and observation policy JSON (required for ACDC v2)")
        .option("--once", "Process one bounded verifier turn", false)
        .option(
          "--interval-ms <ms>",
          "How often an ACDC v2 credential's registry state is fetched again, in milliseconds (default 1000)",
        )
        .option("--timeout-ms <ms>", "Escrow timeout in milliseconds")
        .option(
          "--webhook-window-ms <ms>",
          "How long after its first refusal a webhook is tried before it is kept as failed, in milliseconds (default 86400000, 24 hours)",
        )
        .option(
          "--evidence-window-ms <ms>",
          "How long the evidence of a grant may stay incomplete before the grant is kept as failed, in milliseconds (default 3600000, 1 hour)",
        ),
    )),
    dispatch,
    {
      name: "verifier.run",
      load: () => import("../commands/verifier.ts"),
      exportName: "verifierRunCommand",
      args: dispatchArgs,
    },
  );
}
