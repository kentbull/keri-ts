/** Blind sharing by groups: the four pairs of parties, each through the runtimes a wallet runs. */
import { run } from "effection";
import { assertEquals } from "jsr:@std/assert";
import type { SaltSuiteName } from "../../../../src/core/records.ts";
import { completed, consentAll, openWorld, type PartySpec, settled, type World } from "./group-share-world.ts";

/** The suites the holders found their root under: nothing the issuer sends names it, nor a salt another member sent. */
function suitesFound({ holders, registry }: World): Set<string> {
  const found = new Set<string>();
  for (const { hby } of holders) {
    for (const [keys, { suite }] of hby.db.scope.getTopItemIter()) {
      if (suite !== undefined && keys.join("/").endsWith(registry)) found.add(suite);
    }
  }
  return found;
}

const PAIRS: [string, PartySpec, PartySpec][] = [
  ["an individual to an individual", { members: ["ia"] }, { members: ["ha"] }],
  ["a group to an individual", { members: ["ia", "ib"] }, { members: ["ha"] }],
  ["an individual to a group", { members: ["ia"] }, { members: ["ha", "hb"] }],
  ["a group to a group", { members: ["ia", "ib"] }, { members: ["ha", "hb"] }],
];

for (const issuerSuite of ["S0", "S1"] as SaltSuiteName[]) {
  for (const [name, issuer, holder] of PAIRS) {
    Deno.test(`blind sharing under ${issuerSuite}: ${name}`, async () => {
      await run(function*() {
        const world = yield* openWorld({ ...issuer, issuerSuite }, holder), grant = yield* consentAll(world);
        yield* completed(world, grant);
        yield* settled(world);
        assertEquals(suitesFound(world), new Set([issuerSuite]));
      });
    });
  }
}
