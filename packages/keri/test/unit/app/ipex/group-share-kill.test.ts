/**
 * Blind sharing by groups when a member's process ends between two of its writes and starts again.
 *
 * One round of a group with a group is run for each point: the custodian and another member of the issuing group, and two
 * holders. Whatever the point, the round ends with one query, one registry update, one root at every member, and no
 * secret left ({@link settled}). The points here are a sample; {@link ROLES} with a step of 1 runs all of them, in
 * about half an hour.
 */
import { run } from "effection";
import { agentNamed, openWorld, roundWithKill } from "./group-share-world.ts";

/** Each role's commits in one round, about, and the distance between the points it is killed at. */
const ROLES = [
  { name: "ia", role: "the custodian", commits: 88, step: 19 },
  { name: "ib", role: "another issuer member", commits: 80, step: 17 },
  { name: "ha", role: "the holder that answers", commits: 36, step: 11 },
  { name: "hb", role: "another holder", commits: 34, step: 13 },
];

for (const { name, role, commits, step } of ROLES) {
  for (let point = 2; point <= commits; point += step) {
    Deno.test(`${role} is killed before its commit ${point} and the round completes`, async () => {
      await run(function*() {
        const world = yield* openWorld({ members: ["ia", "ib"] }, { members: ["ha", "hb"] });
        yield* roundWithKill(world, agentNamed(world, name), point);
      });
    });
  }
}
