import { assertEquals } from "jsr:@std/assert";
import vectors from "../../../../../keri/test/fixtures/dhke-peer-keys.json" with { type: "json" };
import { MtrDex } from "../../../../src/primitives/base/codex.ts";
import { Matter } from "../../../../src/primitives/base/matter.ts";
import {
  type AgreementKey,
  agreementKeyFromEd25519,
  agreementKeyFromX25519,
} from "../../../../src/primitives/crypto/agreement-keys.ts";
import { DhkeKeyPair, SALT_SUITE_S0 } from "../../../../src/primitives/structuring/salt-suites.ts";

const hex = (value: string) => Uint8Array.from(value.match(/../g)!, (pair) => parseInt(pair, 16));

/** Judge a qualified key as its code says. */
function judged(qb64: string): AgreementKey {
  const { code, raw } = new Matter({ qb64 });
  return code === MtrDex.X25519 ? agreementKeyFromX25519(raw) : agreementKeyFromEd25519(raw);
}

Deno.test("primitives/agreement-keys - one key under D, B and C is one X25519 key and gives one S0 salt", () => {
  const own = new DhkeKeyPair(hex(vectors.own_private_hex));
  const transcript = {
    xid: "",
    grant: "",
    registry: "",
    issuer: "",
    issuee: "",
    issuerPublicKey: "",
    issueePublicKey: "",
  };
  for (const peer of vectors.usable) {
    for (const { name, qb64 } of peer.keys) {
      const publicKey = hex(peer.x25519_public_hex);
      assertEquals(judged(qb64), { kind: "usable", publicKey }, name);
      assertEquals(SALT_SUITE_S0.agree(own, publicKey, transcript), hex(peer.s0_salt_hex), name);
    }
    const peerPair = new DhkeKeyPair(hex(peer.x25519_private_hex));
    assertEquals(SALT_SUITE_S0.agree(peerPair, own.publicKey, transcript), hex(peer.s0_salt_hex));
  }
});

Deno.test("primitives/agreement-keys - small-order, mixed-order and malformed keys are refused by name", () => {
  for (const { name, qb64, refusal } of vectors.refused) {
    assertEquals(judged(qb64) as unknown, { kind: "refused", reason: refusal }, name);
  }
  for (const length of [0, 31, 33]) {
    const raw = new Uint8Array(length);
    assertEquals(agreementKeyFromEd25519(raw), { kind: "refused", reason: "malformed" });
    assertEquals(agreementKeyFromX25519(raw), { kind: "refused", reason: "malformed" });
  }
});

Deno.test("primitives/agreement-keys - fresh X25519 keys are usable", () => {
  for (let i = 0; i < 16; i++) assertEquals(agreementKeyFromX25519(DhkeKeyPair.generate().publicKey).kind, "usable");
});
