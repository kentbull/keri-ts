/**
 * The KERI 1.0 half of disclosure replay (see `disclosure-replaying.ts`): where a v1 Grant's credential comes from,
 * what a v1 export carries beside the exchanges, and the attachment genus it requires.
 *
 * Replaying a v1 Grant and Admit does not restore the credential: a legacy holder saves it when it sends the Admit.
 * So a v1 export carries what KERIpy `sendCredential` sends, KELs, registry TEL, credential TEL and the ACDC (the
 * existing builders in `ipex-credentialing.ts`), and it has no leading genus-version counter: that counter arrived
 * with v2, and a counter-less stream parses as genus 1.
 */
import { concatBytes, type SerderACDC, type SerderKERI } from "cesr-ts";
import { resolveAttachmentGvrsn } from "../../core/attachment-countering.ts";
import { ValidationError } from "../../core/errors.ts";
import type { Baser } from "../../db/basing.ts";
import type { Reger } from "../../db/reger.ts";
import type { Habery } from "../identity/habbing.ts";
import { credentialFromGrant, credentialStreamMessages } from "./ipex-credentialing.ts";
import { IPEX_GRANT_ROUTE, ipexRecipient } from "./ipexing.ts";

/** The credential a v1 `grant` embeds, or null when it embeds none. */
export function grantOriginV1(grant: SerderKERI): SerderACDC | null {
  return credentialFromGrant(grant);
}

/**
 * Refuse a v1 exchange stored at attachment genus 2 or later. Its attachments are framed for that genus, and a v1
 * stream has no genus counter to say so, so a receiver would parse them as genus 1.
 */
export function requireV1Genus(db: Baser, saids: readonly string[]): void {
  for (const said of saids) {
    const body = db.exns.get([said]);
    if (!body) throw new ValidationError(`Exchange ${said} is not stored.`);
    const genus = resolveAttachmentGvrsn(body, db.exchangeMeta.get([said])?.gvrsn);
    if (genus.major !== 1) {
      throw new ValidationError(
        `Exchange ${said} is stored at attachment genus ${genus.major}; a v1 export carries genus 1 only.`,
      );
    }
  }
}

/** The KEL of `pre`, root-first through its delegation ancestry, as stored messages. */
function kelMessages(hby: Habery, pre: string): Uint8Array[] {
  const kever = hby.db.getKever(pre);
  if (!kever) throw new ValidationError(`Missing KEL state for ${pre}.`);
  return [...hby.db.cloneDelegation(kever), ...hby.db.clonePreIter(pre, 0)];
}

/**
 * Support for the exchanges in `saids`, as a v1 stream: the KELs of `parties`, then, for each Grant among them, the
 * credential artifacts KERIpy `sendCredential` sends (see `credentialStreamMessages`) to the Grant's recipient.
 * A credential presented by several Grants travels once.
 */
export function supportStreamV1(
  hby: Habery,
  reger: Reger,
  parties: readonly string[],
  saids: readonly string[],
): Uint8Array {
  requireV1Genus(hby.db, saids);
  const messages: Uint8Array[] = [];
  for (const pre of new Set(parties)) messages.push(...kelMessages(hby, pre));
  const sent = new Set<string>();
  for (const said of saids) {
    const exchange = hby.db.exns.get([said])!;
    if (exchange.route !== IPEX_GRANT_ROUTE) continue;
    const credential = grantOriginV1(exchange);
    if (!credential) throw new ValidationError(`Grant ${said} embeds no credential.`);
    if (sent.has(credential.said!)) continue;
    sent.add(credential.said!);
    const recipient = ipexRecipient(exchange);
    if (!recipient) throw new ValidationError(`Grant ${said} names no recipient.`);
    messages.push(...credentialStreamMessages(hby, reger, credential, recipient));
  }
  return concatBytes(...messages);
}
