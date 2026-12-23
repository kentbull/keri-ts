import { assertEquals, assertNotEquals, assertThrows } from "jsr:@std/assert";
import peers from "../../../../../keri/test/fixtures/dhke-peer-keys.json" with { type: "json" };
import { MtrDex, NonceDex } from "../../../../src/primitives/base/codex.ts";
import { Matter } from "../../../../src/primitives/base/matter.ts";
import { Noncer } from "../../../../src/primitives/crypto/noncer.ts";
import { Salter } from "../../../../src/primitives/crypto/salter.ts";
import { boxKeyFromSharedSecret } from "../../../../src/primitives/crypto/sealed-box.ts";
import { makeBlindState } from "../../../../src/primitives/structuring/disclosure.ts";
import {
  blake3RegistryBlind,
  DhkeKeyPair,
  SALT_SUITE_S0,
} from "../../../../src/primitives/structuring/salt-suites.ts";
import { KERIPY_DISCLOSURE_HELPER_VECTORS } from "../../../fixtures/keripy-primitive-vectors.ts";
import { BLAKE3_REGISTRY_BLIND_VECTORS, HSALSA20_SALT_VECTOR } from "../../../fixtures/salt-suite-vectors.ts";

const hex = (value: string) => Uint8Array.from(value.match(/../g)!, (pair) => parseInt(pair, 16));
const publicKey = (qb64: string) => new Matter({ qb64 }).raw;
const saltQb64 = (raw: Uint8Array) => new Salter({ raw, code: MtrDex.Salt_128 }).qb64;
const blindQb64 = (raw: Uint8Array) => new Noncer({ raw, code: NonceDex.Salt_256 }).qb64;

const coords = { registry: BLAKE3_REGISTRY_BLIND_VECTORS.registry };

Deno.test("primitives/salt-suites - S0 is the first half of KERIpy's crypto_box_beforenm from both sides", () => {
  const vector = HSALSA20_SALT_VECTOR;
  assertEquals(SALT_SUITE_S0.label, "KERI/ipex/dhke/X25519-HSalsa20-Salt128/v0");
  const issuer = new DhkeKeyPair(hex(vector.issuerPrivate));
  const issuee = new DhkeKeyPair(hex(vector.issueePrivate));
  assertEquals(issuer.publicKey, publicKey(vector.issuerPublic));
  assertEquals(issuee.publicKey, publicKey(vector.issueePublic));

  const shared = issuer.sharedSecret(issuee.publicKey)!;
  assertEquals(shared, hex(vector.shared));
  assertEquals(boxKeyFromSharedSecret(shared), hex(vector.boxKey));

  assertEquals(saltQb64(SALT_SUITE_S0.agree(issuer, issuee.publicKey)!), vector.salt);
  assertEquals(saltQb64(SALT_SUITE_S0.agree(issuee, issuer.publicKey)!), vector.salt);
});

Deno.test("primitives/salt-suites - a noncontributory peer key gives no salt", () => {
  const own = new DhkeKeyPair(hex(HSALSA20_SALT_VECTOR.issuerPrivate));
  const lowOrder = peers.refused.filter(({ name }) => name.startsWith("small order X25519"));
  assertEquals(lowOrder.length, 5);
  for (const { name, qb64 } of lowOrder) {
    assertEquals(SALT_SUITE_S0.agree(own, publicKey(qb64)), null, name);
  }
});

Deno.test("primitives/salt-suites - a key pair requires a 32-byte private scalar and generates distinct ones", () => {
  assertThrows(() => new DhkeKeyPair(new Uint8Array(31)), RangeError, "32 bytes");
  assertNotEquals(DhkeKeyPair.generate().publicKey, DhkeKeyPair.generate().publicKey);
});

Deno.test("primitives/salt-suites - S0 uses the agreed secret as the registry salt in bytes of its own", () => {
  const secret = publicKey(HSALSA20_SALT_VECTOR.salt);
  const salt = SALT_SUITE_S0.registrySalt(secret, coords);
  assertEquals(salt, secret);
  salt.fill(0);
  assertEquals(saltQb64(secret), HSALSA20_SALT_VECTOR.salt);
});

Deno.test("primitives/salt-suites - S0 derives KERIpy's low-tier Argon2id blinds and BLIDs", () => {
  const { placeholderBlind, revokedBlind } = KERIPY_DISCLOSURE_HELPER_VECTORS;
  const upstreamSalt = publicKey(KERIPY_DISCLOSURE_HELPER_VECTORS.salt);
  for (const { sn, uuid, acdc, state, said } of [placeholderBlind, revokedBlind]) {
    const blind = blindQb64(SALT_SUITE_S0.blind(upstreamSalt, coords, BigInt(sn)));
    assertEquals(blind, uuid);
    assertEquals(makeBlindState({ uuid: blind, acdc, state }).d.nonce, said);
  }

  const vector = HSALSA20_SALT_VECTOR;
  const salt = publicKey(vector.salt);
  for (const { sn, uuid } of vector.blinds) {
    assertEquals(blindQb64(SALT_SUITE_S0.blind(salt, coords, sn)), uuid, `sn ${sn}`);
  }
  for (const { sn, state, said } of vector.blids) {
    const blind = blindQb64(SALT_SUITE_S0.blind(salt, coords, sn));
    assertEquals(makeBlindState({ uuid: blind, acdc: vector.acdc, state }).d.nonce, said, state);
  }
});

Deno.test("primitives/salt-suites - the BLAKE3 registry blind matches the ACDC specification PR #233 examples", () => {
  const { salt, registry, blinds } = BLAKE3_REGISTRY_BLIND_VECTORS;
  for (const { sn, uuid } of blinds) {
    assertEquals(blindQb64(blake3RegistryBlind(publicKey(salt), { registry }, sn)), uuid, `sn ${sn}`);
  }
  assertThrows(() => blake3RegistryBlind(new Uint8Array(15), { registry }, 1n), RangeError, "16 bytes");
  assertThrows(() => blake3RegistryBlind(publicKey(salt), { registry }, -1n), RangeError, "non-negative");
});
