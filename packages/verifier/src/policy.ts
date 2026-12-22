/** Operator business acceptance, independent of protocol validity and evidence persistence. */
import type { SerderACDC } from "cesr-ts";
import type { Reger } from "keri-ts/db";
import type { Habery } from "keri-ts/runtime";

export interface VerifierBusinessValidatorContext {
  hby: Habery;
  reger: Reger;
}

/**
 * One schema's check of a credential: false or a text refuses it. It may read the live stores. An ACDC v2 Grant that it
 * refuses is checked again until the evidence window ends, because evidence that arrives later may satisfy it.
 */
export type VerifierBusinessValidator = (
  creder: SerderACDC,
  context: VerifierBusinessValidatorContext,
) => boolean | string | void;

/**
 * Which part of the policy refused a credential: `unknownSchema` when it names no schema, or none that the policy
 * accepts, which only another configuration changes; `policyRefused` when its schema's validator refused it.
 */
export type VerifierPolicyRefusalKind = "unknownSchema" | "policyRefused";

/** A business refusal, and why in words. */
export interface VerifierPolicyRefusal {
  kind: VerifierPolicyRefusalKind;
  reason: string;
}

/** Return a business refusal without modifying accepted protocol evidence; null when the policy accepts. */
export function validateCredential(
  creder: SerderACDC,
  validators: Record<string, VerifierBusinessValidator>,
  context: VerifierBusinessValidatorContext,
  requireKnownSchemas: boolean,
): VerifierPolicyRefusal | null {
  const schema = credentialSchema(creder);
  if (!schema) {
    return { kind: "unknownSchema", reason: "missing credential schema" };
  }
  const validator = validators[schema];
  if (!validator) {
    return requireKnownSchemas
      ? { kind: "unknownSchema", reason: `unsupported credential schema ${schema}` }
      : null;
  }
  const result = validator(creder, context);
  if (typeof result === "string") {
    return { kind: "policyRefused", reason: result };
  }
  return result === false
    ? { kind: "policyRefused", reason: `credential ${creder.said ?? "<unknown>"} failed business validation` }
    : null;
}

/** Build validators from a local JSON config object. */
export function validatorsFromVerifierConfig(
  config: unknown,
): Record<string, VerifierBusinessValidator> {
  if (!isRecord(config) || !isRecord(config.schemas)) {
    return {};
  }
  const validators: Record<string, VerifierBusinessValidator> = {};
  for (const [schema, policy] of Object.entries(config.schemas)) {
    if (!isRecord(policy)) {
      continue;
    }
    validators[schema] = (creder) => {
      const issuer = typeof policy.issuer === "string" ? policy.issuer : "";
      if (issuer && creder.issuer !== issuer) {
        return `expected issuer ${issuer}, got ${creder.issuer ?? "<missing>"}`;
      }
      return true;
    };
  }
  return validators;
}

/** Match the application's supported schema-SAID projection for policy and webhook consumers. */
export function credentialSchema(creder: SerderACDC): string {
  const schema = creder.schema;
  return typeof schema === "string" ? schema : isRecord(schema) && typeof schema.$id === "string" ? schema.$id : "";
}

/** Narrow operator JSON mappings without imposing protocol or schema validation here. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
