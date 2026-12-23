/** Sealing one salt to group members, over real Keepers and KELs. */
import { Matter, MtrDex, Salter } from "cesr-ts";
import { type Operation, run } from "effection";
import { assertEquals, assertThrows } from "jsr:@std/assert";
import {
  MAX_SALT_CIPHERS,
  MemberKeyUnsupportedError,
  openSalts,
  requireOpeningKey,
  requireSealingKeys,
  saltCiphers,
  sealSalts,
} from "../../../src/acdc/salt-sealing.ts";
import type { Hab, Habery } from "../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../src/app/identity/lmdb-habery.ts";

const salt = (text: string) => new Salter({ raw: new TextEncoder().encode(text), code: MtrDex.Salt_128 });
const texts = (salts: Salter[]) => salts.map(({ qb64 }) => qb64);

function* keystore(): Operation<Habery> {
  return yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true, skipSignator: true });
}

function multiKey(hby: Habery, name: string, icount: number): Hab {
  return hby.makeHab(name, undefined, { transferable: true, icount, isith: "1", ncount: 1, nsith: "1" });
}

Deno.test("a salt is sealed once for every current key of every member, and each member opens it", async () => {
  await run(function*() {
    const hby = yield* keystore(),
      alice = hby.makeHab("alice"),
      bob = multiKey(hby, "bob", 3),
      root = salt("0123456789abcdef");
    const ciphers = sealSalts(hby.db, [alice.pre!, bob.pre!], [root]);
    assertEquals(ciphers.length, 4);
    for (const cipher of ciphers) assertEquals(new Matter({ qb64: cipher }).code, MtrDex.X25519_Cipher_Salt);
    for (const member of [alice, bob]) assertEquals(texts(openSalts(member, ciphers)), [root.qb64]);
  });
});

Deno.test("any current key opens, not only the one at index 0, and a stranger opens nothing", async () => {
  await run(function*() {
    const hby = yield* keystore(),
      bob = multiKey(hby, "bob", 3),
      eve = hby.makeHab("eve"),
      root = salt("0123456789abcdef");
    const [, , last] = sealSalts(hby.db, [bob.pre!], [root]);
    assertEquals(texts(openSalts(bob, [last])), [root.qb64]);
    assertEquals(openSalts(eve, [last]), []);
  });
});

Deno.test("two salts open in the order they were sealed, whoever the boxes are for", async () => {
  await run(function*() {
    const hby = yield* keystore(), alice = hby.makeHab("alice"), bob = hby.makeHab("bob");
    const salts = [salt("first-0123456789"), salt("other-0123456789")];
    const ciphers = sealSalts(hby.db, [alice.pre!, bob.pre!], salts);
    assertEquals(ciphers.length, 4);
    assertEquals(texts(openSalts(bob, ciphers)), texts(salts));
  });
});

Deno.test("a member that rotated opens what is sealed to its new key and not what was sealed to the old one", async () => {
  await run(function*() {
    const hby = yield* keystore(), alice = hby.makeHab("alice"), root = salt("0123456789abcdef");
    const before = sealSalts(hby.db, [alice.pre!], [root]);
    alice.rotate();
    assertEquals(openSalts(alice, before), []);
    assertEquals(texts(openSalts(alice, sealSalts(hby.db, [alice.pre!], [root]))), [root.qb64]);
  });
});

Deno.test("a box holds the salt's own text, as KERIpy's Encrypter seals a Salter", async () => {
  await run(function*() {
    const hby = yield* keystore(), alice = hby.makeHab("alice"), root = salt("0123456789abcdef");
    const [cipher] = sealSalts(hby.db, [alice.pre!], [root]);
    const plain = alice.mgr.open(new Matter({ qb64: cipher }).raw, alice.kever!.verfers[0]);
    assertEquals(new TextDecoder().decode(plain!), root.qb64);
  });
});

Deno.test("members that cannot be sealed to are refused by name", async () => {
  await run(function*() {
    const hby = yield* keystore(),
      big = multiKey(hby, "big", 40),
      other = multiKey(hby, "other", MAX_SALT_CIPHERS - 39);
    const refusal = (members: string[]) =>
      assertThrows(() => requireSealingKeys(hby.db, members), MemberKeyUnsupportedError);
    const crowded = refusal([big.pre!, other.pre!]);
    assertEquals([crowded.member, crowded.reason], [other.pre, "tooManyKeys"]);
    const absent = "EAKCxMOuoRzREVHsHCkLilBrUXTvyenBiuM2QtV8BB0C";
    const unknown = refusal([big.pre!, absent]);
    assertEquals([unknown.member, unknown.reason], [absent, "keyStateUnknown"]);
    assertThrows(
      () => sealSalts(hby.db, [big.pre!], [salt("0123456789abcdef"), salt("fedcba9876543210")]),
      MemberKeyUnsupportedError,
    );
    // Its KEL names an Ed25519 key, but its device holds no private key for it.
    const remote = yield* keystore(), carol = remote.makeHab("carol");
    requireOpeningKey(carol);
    const keyless = { pre: carol.pre, kever: carol.kever, mgr: hby.mgr } as Hab;
    assertEquals(assertThrows(() => requireOpeningKey(keyless), MemberKeyUnsupportedError).reason, "externallyHeld");
  });
});

Deno.test("only a short list of text is read as salts, and what is no box is passed over", async () => {
  await run(function*() {
    const hby = yield* keystore(), alice = hby.makeHab("alice"), root = salt("0123456789abcdef");
    const [cipher] = sealSalts(hby.db, [alice.pre!], [root]);
    for (const value of [undefined, "x", [], [1], Array(MAX_SALT_CIPHERS + 1).fill(cipher)]) {
      assertEquals(saltCiphers(value), null);
    }
    assertEquals(texts(openSalts(alice, ["junk", root.qb64, `${cipher}AAAA`, cipher])), [root.qb64]);
  });
});
