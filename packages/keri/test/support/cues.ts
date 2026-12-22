import type { Operation } from "npm:effection@^3.6.0";
import type { AgentRuntime } from "../../src/app/runtime/agent-runtime.ts";
import { type CueOptions, processCuesOnce } from "../../src/app/runtime/cue-runtime.ts";

/** One pass of the cue router, then one of the responder it feeds, for a test that runs no workers. */
export function* settleCues(runtime: AgentRuntime, options: CueOptions = {}): Operation<void> {
  processCuesOnce(runtime, options);
  runtime.respondant.respondOnce(options.hab ?? null);
}
