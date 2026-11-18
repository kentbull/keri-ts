/**
 * Static/dynamic `did:webs` artifact generation.
 *
 * `did.json` is a hosted projection. `keri.cesr` is the replay stream a clean
 * resolver needs to rebuild the same DID document from KERI and registry state.
 * Designated aliases come from the supplied `DesignatedAliasSource`; neither
 * entry point reaches into a particular registry.
 */
import { concatBytes } from "cesr-ts";
import type { Hab, Habery } from "../../app/identity/habbing.ts";
import { ValidationError } from "../../core/errors.ts";
import { type Role, Roles } from "../../core/roles.ts";
import {
  type DesignatedAliasSource,
  pinDesignatedAliasesSchema,
  pinRegistryDesignatedAliasesSchema,
} from "./designated-aliases.ts";
import { parseDidWebs } from "./dids.ts";
import { generateDidDocument } from "./documenting.ts";

export interface DidWebsJsonArtifact {
  readonly aid: string;
  readonly didJson: Uint8Array;
}

export interface DidWebsArtifacts extends DidWebsJsonArtifact {
  readonly keriCesr: Uint8Array;
}

export interface GenerateDidWebsArtifactsOptions {
  readonly did: string;
  readonly alias?: string;
  readonly metadata?: boolean;
}

/** Options of {@link generateDidWebsCesr}. */
export interface GenerateDidWebsCesrOptions {
  /** Already-selected local habitat for `aid`; looked up when absent. */
  readonly hab?: Hab;
}

interface PreparedHostedJson extends DidWebsJsonArtifact {
  readonly hab: Hab;
}

/**
 * Generate both hosted artifacts for one local AID.
 *
 * @param hby Borrowed local identities and accepted KEL/endpoint state.
 * @param aliases DA source selected by composition; the empty source yields no `alsoKnownAs`.
 * @param options DID to host, optional alias selection and metadata choice.
 */
export function generateDidWebsArtifacts(
  hby: Habery,
  aliases: DesignatedAliasSource,
  options: GenerateDidWebsArtifactsOptions,
): DidWebsArtifacts {
  const { aid, hab, didJson } = prepareHostedJson(hby, aliases, options);
  return { aid, didJson, keriCesr: generateDidWebsCesr(hby, aliases, aid, { hab }) };
}

/** Generate only the hosted JSON artifact; never open the CESR replay history. */
export function generateDidWebsJson(
  hby: Habery,
  aliases: DesignatedAliasSource,
  options: GenerateDidWebsArtifactsOptions,
): DidWebsJsonArtifact {
  const { aid, didJson } = prepareHostedJson(hby, aliases, options);
  return { aid, didJson };
}

/** Preserve local-AID validation and document projection for both artifact entry points. */
function prepareHostedJson(
  hby: Habery,
  aliases: DesignatedAliasSource,
  options: GenerateDidWebsArtifactsOptions,
): PreparedHostedJson {
  const parsed = parseDidWebs(options.did);
  const hab = options.alias ? requireHab(hby, options.alias) : hby.habs.get(parsed.aid);
  if (!hab?.pre) {
    throw new ValidationError(`No local AID found for did:webs AID ${parsed.aid}.`);
  }
  if (hab.pre !== parsed.aid) {
    throw new ValidationError(
      `DID ${options.did} embeds AID ${parsed.aid}, but alias ${hab.name} is ${hab.pre}.`,
    );
  }
  pinDesignatedAliasesSchema(hby.db);
  pinRegistryDesignatedAliasesSchema(hby.db);
  const document = generateDidDocument(hby, aliases, options.did, {
    hosted: true,
    metadata: options.metadata ?? false,
  });
  return {
    aid: parsed.aid,
    hab,
    didJson: new TextEncoder().encode(`${JSON.stringify(document, null, 2)}\n`),
  };
}

/**
 * Generate the replay CESR stream for one local AID.
 *
 * Order: delegation chain, controller KEL with receipts, endpoint replies, then
 * the DA source's registry and credential replay.
 */
export function generateDidWebsCesr(
  hby: Habery,
  aliases: DesignatedAliasSource,
  aid: string,
  options: GenerateDidWebsCesrOptions = {},
): Uint8Array {
  const hab = options.hab ?? hby.habs.get(aid);
  if (!hab?.pre) {
    throw new ValidationError(`No local AID found for ${aid}.`);
  }
  const kever = hby.db.getKever(aid, { refresh: true });
  if (!kever) {
    throw new ValidationError(`No accepted key state for ${aid}.`);
  }
  const messages: Uint8Array[] = [];
  if (kever.delegated) {
    messages.push(...hby.db.cloneDelegation(kever));
  }
  messages.push(...hby.db.clonePreIter(aid));
  messages.push(...endpointMessages(hab, aid));
  messages.push(...aliases.messages(aid));
  return concatBytes(...messages.filter((message) => message.length > 0));
}

function endpointMessages(hab: Hab, aid: string): Uint8Array[] {
  const messages: Uint8Array[] = [];
  const kever = hab.db.getKever(aid, { refresh: true });
  for (const eid of kever?.wits ?? []) {
    messages.push(hab.loadLocScheme(eid));
    messages.push(hab.loadEndRole(eid, eid, Roles.controller));
  }
  messages.push(...storedEndpointMessages(hab, aid, Roles.agent));
  messages.push(...storedEndpointMessages(hab, aid, Roles.mailbox));
  return messages;
}

function storedEndpointMessages(hab: Hab, aid: string, role: Role): Uint8Array[] {
  const messages: Uint8Array[] = [];
  for (
    const [keys, end] of hab.db.ends.getTopItemIter([aid, role], {
      topive: true,
    })
  ) {
    const eid = keys[2];
    if (!eid || !(end.allowed || end.enabled)) {
      continue;
    }
    messages.push(hab.loadLocScheme(eid));
    messages.push(hab.loadEndRole(aid, eid, role));
  }
  return messages;
}

function requireHab(hby: Habery, alias: string): Hab {
  const hab = hby.habByName(alias);
  if (!hab?.pre) {
    throw new ValidationError(`No local AID found for alias ${alias}.`);
  }
  return hab;
}
