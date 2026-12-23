/**
 * The key exchange of a keri-ts group with KERIpy, over real HTTP and three real witnesses.
 *
 * KERIpy's own classes and commands answer on the other side. The reverse of the last pair, a KERIpy issuer group with a
 * keri-ts holder group, is in `interop-ipex-disclosure.test.ts`, with a presentation after it.
 */
import { assertEquals } from "jsr:@std/assert";
import {
  type DerivedGroupPair,
  type DerivedIpexPeer,
  type GroupHolderPeer,
  groupKeyTest,
  observed,
  PythonGroupPeer,
  TypeScriptGroupPeer,
  withDerivedGroupPair,
} from "./ipex/peers.ts";

/** Both members of the keri-ts issuer group approve one Grant on a fresh registry; returns the Grant and the registry. */
async function issueByGroup({ issuers, holders }: DerivedGroupPair): Promise<{ grant: string; registry: string }> {
  const [lead, other] = issuers as TypeScriptGroupPeer[], group = [lead, other];
  const { rip, seal } = lead.makeGroupRegistry();
  const anchors = group.map(peer => peer.signSeal(seal));
  for (const peer of group) for (const wire of anchors) await peer.takeOwn(wire);
  await lead.witnessGroup();
  await other.intake(lead.groupKel());
  for (const peer of group) await peer.knowGroupRegistry(rip);
  const { grant, proposal } = await lead.proposeGroupGrant(seal.i, holders[0].info.pre);
  other.approveGroupGrant(grant, proposal);
  for (const holder of holders) await holdsPendingGrant(holder, grant);
  return { grant, registry: seal.i };
}

async function holdsPendingGrant(peer: DerivedIpexPeer, grant: string): Promise<void> {
  await observed(
    `${peer.implementation} holder holds the pending Grant`,
    async () => (await peer.snapshot(grant)).inspected?.escrowed || undefined,
  );
}

/** Every one of `peers` accepted the issued Grant, and can read it by the registry root. */
async function readsCredential(peers: DerivedIpexPeer[], grant: string): Promise<void> {
  for (const peer of peers) {
    await observed(`${peer.implementation} member reads the credential`, async () => {
      const { inspected, rootPresent } = await peer.snapshot(grant);
      return (inspected?.accepted && rootPresent) || undefined;
    });
  }
}

groupKeyTest(
  "Interop group DH: a keri-ts issuer group and a KERIpy holder",
  () =>
    withDerivedGroupPair("TypeScript group", "KERIpy", async pair => {
      const { grant, registry } = await issueByGroup(pair), { issuers, holders: [holder] } = pair;
      await holder.approveDh(grant);
      await observed(
        "KERIpy holder accepted the group's registry update",
        async () => ![registry, null].includes((await holder.snapshot(grant)).registryHead) || undefined,
      );
      await holder.finishDh(grant);
      for (const issuer of issuers) await issuer.finishDh(grant);
      await readsCredential([...issuers, holder], grant);
    }),
);

groupKeyTest(
  "Interop group DH: a keri-ts issuer group and a KERIpy holder group",
  () =>
    withDerivedGroupPair("TypeScript group", "KERIpy group", async pair => {
      const { grant } = await issueByGroup(pair), { issuers, holders } = pair;
      for (const holder of holders as PythonGroupPeer[]) await holder.admitGroupDerived(grant);
      for (const issuer of issuers) await issuer.finishDh(grant);
      // KERIpy's command goes on to the group's Admit, after which its custodian sends the other member the root.
      await readsCredential([...issuers, ...holders], grant);
      const admits = await Promise.all(holders.map(async holder => (await holder.snapshot(grant)).admit));
      assertEquals(admits[0], admits[1]);
      for (const issuer of issuers) {
        await observed(
          "keri-ts issuer took the Admit",
          async () => (await issuer.snapshot(grant)).admit === admits[0] || undefined,
        );
      }
    }),
);

groupKeyTest(
  "Interop group DH: a KERIpy issuer and a keri-ts holder group",
  () =>
    withDerivedGroupPair("KERIpy", "TypeScript group", async ({ issuers: [issuer], holders }) => {
      const grant = await issuer.prepareDerived(holders[0].info.pre);
      for (const holder of holders) await holdsPendingGrant(holder, grant);
      for (const holder of holders) await holder.approveDh(grant);
      await issuer.approveDh(grant);
      await observed(
        "KERIpy issuer took the group's reply",
        async () => (await issuer.snapshot(grant)).auxiliaryReady || undefined,
      );
      await issuer.issueDerived(grant);
      for (const peer of [issuer, ...holders]) await peer.finishDh(grant);
      await readsCredential([issuer, ...holders], grant);
      const [first, second] = holders as DerivedIpexPeer[] as GroupHolderPeer[];
      const admit = await first.prepareGroupIpex("admit", grant);
      await second.approveGroupIpex(admit.wire);
      for (const holder of [first, second]) await holder.finishGroupIpex(admit.said);
      await observed(
        "KERIpy issuer took the group's Admit",
        async () => (await issuer.snapshot(grant)).admit === admit.said || undefined,
      );
    }),
);
