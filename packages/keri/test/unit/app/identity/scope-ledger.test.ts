/** The store of DH secrets and agreed roots: which root covers a registry, and that no secret outlives its round. */
import { run } from "effection";
import { assertEquals, assertThrows } from "jsr:@std/assert";
import { MtrDex, Salter } from "../../../../../cesr/mod.ts";
import { branToSeedAeid } from "../../../../src/app/identity/habbing.ts";
import { Manager } from "../../../../src/app/identity/keeping.ts";
import type { KeptRoot, RoundScope } from "../../../../src/app/identity/scope-ledger.ts";
import { ValidationError } from "../../../../src/core/errors.ts";
import { createBaser, createKeeper } from "../../../../src/db/lmdb-stores.ts";

const first = branToSeedAeid("MyPasscodeARealSecret"), second = branToSeedAeid("AnotherPasscodeSecretX");
const scope: RoundScope = { aid: "EIssuee", xid: "ETransaction", registry: "ERegistry" };

const randomBytes = (size: number) => crypto.getRandomValues(new Uint8Array(size));
const salt = () => new Salter({ raw: randomBytes(16), code: MtrDex.Salt_128 });

function kept(root: Salter, detail: Partial<KeptRoot> = {}): KeptRoot {
  return { root, suite: "S1", state: "staged", from: 1n, ...detail };
}

/** Run `body` with the Manager of an encrypted temporary Keeper. */
async function withManager(body: (manager: Manager) => void): Promise<void> {
  await run(function*() {
    const name = `scopes-${crypto.randomUUID()}`;
    const ks = yield* createKeeper({ name, temp: true }), db = yield* createBaser({ name, temp: true });
    try {
      body(new Manager({ ks, db, ...first, salt: salt().qb64 }));
    } finally {
      yield* ks.close(true);
      yield* db.close(true);
    }
  });
}

Deno.test("the newest scope that covers a registry gives its root, to each identifier that proved it", async () => {
  await withManager(({ scopes }) => {
    const old = salt(), newer = salt();
    scopes.keepRoot(scope, kept(old));
    // Ordinal 16 comes after 9, also as text.
    scopes.keepRoot({ ...scope, xid: "ESecond" }, kept(newer, { from: 16n }));
    scopes.keepRoot({ ...scope, xid: "EThird", aid: "EOther" }, kept(salt(), { from: 17n }));

    assertEquals(scopes.root(scope.aid, scope.registry)!.qb64, newer.qb64);
    assertEquals(scopes.registries(scope.aid), [scope.registry]);
    assertEquals(scopes.has("EStranger", scope.registry), false);
    assertEquals(scopes.root("EStranger", scope.registry), null);
  });
});

Deno.test("a root in use is not replaced, and only one that was never accepted can be dropped", async () => {
  await withManager(({ scopes }) => {
    const root = salt();
    scopes.keepRoot(scope, kept(root));
    assertThrows(() => scopes.keepRoot(scope, kept(salt())), ValidationError, "Another root is kept");

    scopes.dropStagedRoot(scope);
    assertEquals(scopes.has(scope.aid, scope.registry), false);

    scopes.keepRoot(scope, kept(root, { state: "root" }));
    scopes.dropStagedRoot(scope);
    assertEquals(scopes.root(scope.aid, scope.registry)!.qb64, root.qb64);
  });
});

Deno.test("the secrets of rounds that are over are removed at the start, and those of open rounds stay", async () => {
  await withManager((manager) => {
    const { scopes, ks } = manager, over = { ...scope, xid: "EOver" };
    const key = randomBytes(32), root = salt();
    for (const { aid, xid, registry } of [scope, over]) {
      scopes.keepPrivateKeys(aid, xid, new Map([[registry, key]]));
      scopes.keepCandidates(aid, xid, [{ registry, said: "EQuery", suite: "S1", salt: root }]);
    }
    scopes.keepRoot(scope, kept(root));
    // A crash after the Keeper write leaves a root that no scope names.
    ks.sroot.pin(["ELost/ERegistry"], ks.sroot.get([`${scope.xid}/${scope.registry}`])!);

    scopes.dropUnused(new Set([`${scope.aid}.${scope.xid}`]));

    assertEquals(scopes.privateKey(scope), key);
    assertEquals(scopes.candidates(scope).map(({ said, suite, salt }) => [said, suite, salt.qb64]), [
      ["EQuery", "S1", root.qb64],
    ]);
    assertEquals(scopes.privateKey(over), null);
    assertEquals(scopes.candidates(over).length, 0);
    assertEquals([...ks.sroot.getTopItemIter()].map(([keys]) => keys[0]), [`${scope.xid}/${scope.registry}`]);
    assertEquals(scopes.root(scope.aid, scope.registry)!.qb64, root.qb64);
  });
});

Deno.test("a new passcode encrypts roots, candidate salts and private keys again", async () => {
  await withManager((manager) => {
    const { scopes, ks } = manager, key = randomBytes(32), root = salt();
    scopes.keepPrivateKeys(scope.aid, scope.xid, new Map([[scope.registry, key]]));
    scopes.keepCandidates(scope.aid, scope.xid, [
      { registry: scope.registry, said: "EQuery", suite: "S1", salt: root },
    ]);
    scopes.keepRoot(scope, kept(root));
    const sealed = () =>
      [ks.sroot, ks.scand].flatMap((table) => [...table.getTopItemIter()].map(([, { qb64 }]) => qb64));
    const before = new Set(sealed());

    manager.updateAeid(second.aeid, second.seed);

    assertEquals(sealed().filter((cipher) => before.has(cipher)), []);
    assertEquals(scopes.privateKey(scope), key);
    assertEquals(scopes.candidates(scope)[0].salt.qb64, root.qb64);
    assertEquals(scopes.root(scope.aid, scope.registry)!.qb64, root.qb64);
  });
});
