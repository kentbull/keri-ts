/**
 * Every condition on stored state that can be waited for.
 *
 * Each kind pairs the record a requester hands to the `ResultWatcher` with the status it gets back. The rule of a
 * kind stands beside the status it reads; this file is the one list. A new wait is a new kind here, its rule there,
 * and, when no fact announces its condition yet, that fact and its cell in the wiring table.
 */
import type { SerderKERI } from "cesr-ts";
import { REGISTRY_ROOT_WATCH } from "../../acdc/salting.ts";
import type { RegistryRootWatch } from "../../acdc/salting.ts";
import { OOBI_WATCH } from "../bootstrap/oobi-resolving.ts";
import type { OobiStatus, OobiWatch } from "../bootstrap/oobi-resolving.ts";
import { CREDENTIAL_IMPORT_WATCH } from "../credentials/credential-importing.ts";
import type { CredentialImportWatch } from "../credentials/credential-importing.ts";
import { REGISTRY_EVENT_WATCH } from "../credentials/registry-settling.ts";
import type { RegistryEventStatus, RegistryEventWatch } from "../credentials/registry-settling.ts";
import { ISSUED_CREDENTIAL_WATCH, TEL_EVENT_WATCH } from "../credentials/tel-completion.ts";
import type { IssuedCredentialWatch, TelEventStatus, TelEventWatch } from "../credentials/tel-completion.ts";
import { CHALLENGE_WATCH } from "../identity/challenging.ts";
import type { ChallengeStatus, ChallengeWatch } from "../identity/challenging.ts";
import type { DelegationWorkflowStatus } from "../identity/delegating.ts";
import {
  DELEGATION_ANCHOR_WATCH,
  DELEGATION_APPROVAL_WATCH,
  PENDING_DELEGATION_WATCH,
} from "../identity/delegation-approval.ts";
import type {
  DelegationAnchorWatch,
  DelegationApprovalStatus,
  DelegationApprovalWatch,
  PendingDelegation,
  PendingDelegationWatch,
} from "../identity/delegation-approval.ts";
import { ENDPOINT_ROLE_WATCH } from "../identity/endpoint-roleing.ts";
import type { EndpointRoleState, EndpointRoleWatch } from "../identity/endpoint-roleing.ts";
import { DELEGATION_WATCH } from "../identity/event-completion.ts";
import type { DelegationWatch } from "../identity/event-completion.ts";
import { GROUP_IPEX_WATCH } from "../ipex/group-ipex.ts";
import type { GroupIpexStatus, GroupIpexWatch } from "../ipex/group-ipex.ts";
import { IPEX_EXCHANGE_WATCH } from "../ipex/ipex-conversation.ts";
import type { IpexExchangeStatus, IpexExchangeWatch } from "../ipex/ipex-conversation.ts";
import { GROUP_IPEX_APPROVAL_WATCH, MULTISIG_IPEX_PROPOSAL_WATCH } from "../ipex/ipex-grouping.ts";
import type {
  GroupIpexApprovalStatus,
  GroupIpexApprovalWatch,
  MultisigIpexProposalWatch,
} from "../ipex/ipex-grouping.ts";
import { ISSUANCE_WATCH } from "../ipex/issuance.ts";
import type { IssuanceStatus, IssuanceWatch } from "../ipex/issuance.ts";
import { PRESENTATION_WATCH } from "../ipex/presenting.ts";
import type { PresentationStatus, PresentationWatch } from "../ipex/presenting.ts";
import { UNBLINDING_BEGUN_WATCH, UNBLINDING_WATCH } from "../ipex/unblinding-workflow.ts";
import type { UnblindingBegunWatch, UnblindingStatus, UnblindingWatch } from "../ipex/unblinding-workflow.ts";
import { IPEX_ARRIVAL_WATCH } from "../mailbox/ipex-arrival.ts";
import type { IpexArrivalStatus, IpexArrivalWatch } from "../mailbox/ipex-arrival.ts";
import { KEL_PUBLICATION_WATCH } from "../mailbox/kel-publisher.ts";
import type { KelPublicationStatus, KelPublicationWatch } from "../mailbox/kel-publisher.ts";
import { GROUP_EVENT_WATCH } from "../multisig/counseling.ts";
import type { GroupEventStatus, GroupEventWatch } from "../multisig/counseling.ts";
import { GROUP_PROPOSAL_WATCH } from "../multisig/proposals.ts";
import type { GroupProposal, GroupProposalWatch } from "../multisig/proposals.ts";
import { REJOIN_WATCH } from "../multisig/rejoin-group.ts";
import type { RejoinReading, RejoinWatch } from "../multisig/rejoin-group.ts";
import { KEY_SEQUENCE_WATCH, KEY_STATE_NOTICE_WATCH, SEALING_EVENT_WATCH } from "../queries/querying.ts";
import type { KeySequenceWatch, KeyStateNoticeWatch, SealingEventWatch } from "../queries/querying.ts";
import type { WatchRule } from "./watch-rule.ts";

/** A watch record and the status its waiter gets. */
interface Watched<W, S> {
  watch: W;
  status: S;
}

/** Every kind of watch, by the `kind` its record carries. */
interface WatchTypes {
  oobi: Watched<OobiWatch, OobiStatus>;
  challenge: Watched<ChallengeWatch, ChallengeStatus>;
  pendingDelegation: Watched<PendingDelegationWatch, PendingDelegation[]>;
  delegationAnchor: Watched<DelegationAnchorWatch, DelegationApprovalStatus>;
  delegationApproval: Watched<DelegationApprovalWatch, DelegationApprovalStatus>;
  delegation: Watched<DelegationWatch, DelegationWorkflowStatus>;
  endpointRole: Watched<EndpointRoleWatch, EndpointRoleState>;
  kelPublication: Watched<KelPublicationWatch, KelPublicationStatus[]>;
  keySequence: Watched<KeySequenceWatch, number | null>;
  keyStateNotice: Watched<KeyStateNoticeWatch, number | null>;
  sealingEvent: Watched<SealingEventWatch, boolean>;
  groupEvent: Watched<GroupEventWatch, GroupEventStatus>;
  groupProposal: Watched<GroupProposalWatch, GroupProposal | null>;
  rejoin: Watched<RejoinWatch, RejoinReading>;
  telEvent: Watched<TelEventWatch, TelEventStatus>;
  issuedCredential: Watched<IssuedCredentialWatch, TelEventStatus>;
  registryEvent: Watched<RegistryEventWatch, RegistryEventStatus>;
  registryRoot: Watched<RegistryRootWatch, boolean>;
  credentialImport: Watched<CredentialImportWatch, string[]>;
  issuance: Watched<IssuanceWatch, IssuanceStatus>;
  presentation: Watched<PresentationWatch, PresentationStatus>;
  unblinding: Watched<UnblindingWatch, UnblindingStatus>;
  unblindingBegun: Watched<UnblindingBegunWatch, boolean>;
  ipexExchange: Watched<IpexExchangeWatch, IpexExchangeStatus>;
  ipexArrival: Watched<IpexArrivalWatch, IpexArrivalStatus>;
  groupIpex: Watched<GroupIpexWatch, GroupIpexStatus>;
  groupIpexApproval: Watched<GroupIpexApprovalWatch, GroupIpexApprovalStatus>;
  multisigIpexProposal: Watched<MultisigIpexProposalWatch, SerderKERI | null>;
}

/** The name of a kind of watch. */
export type WatchKind = keyof WatchTypes;

/** Any watch a requester may hand to the watcher. */
export type ResultWatch = WatchTypes[WatchKind]["watch"];

/** The status that answers a watch. */
export type StatusOf<W extends ResultWatch> = WatchTypes[W["kind"]]["status"];

/** The rule of every kind. */
type WatchRules = { readonly [K in WatchKind]: WatchRule<WatchTypes[K]["watch"], WatchTypes[K]["status"]> };

/** The one list of what can be waited for, and of the facts that can satisfy it. */
export const WATCH_RULES: WatchRules = {
  oobi: OOBI_WATCH,
  challenge: CHALLENGE_WATCH,
  pendingDelegation: PENDING_DELEGATION_WATCH,
  delegationAnchor: DELEGATION_ANCHOR_WATCH,
  delegationApproval: DELEGATION_APPROVAL_WATCH,
  delegation: DELEGATION_WATCH,
  endpointRole: ENDPOINT_ROLE_WATCH,
  kelPublication: KEL_PUBLICATION_WATCH,
  keySequence: KEY_SEQUENCE_WATCH,
  keyStateNotice: KEY_STATE_NOTICE_WATCH,
  sealingEvent: SEALING_EVENT_WATCH,
  groupEvent: GROUP_EVENT_WATCH,
  groupProposal: GROUP_PROPOSAL_WATCH,
  rejoin: REJOIN_WATCH,
  telEvent: TEL_EVENT_WATCH,
  issuedCredential: ISSUED_CREDENTIAL_WATCH,
  registryEvent: REGISTRY_EVENT_WATCH,
  registryRoot: REGISTRY_ROOT_WATCH,
  credentialImport: CREDENTIAL_IMPORT_WATCH,
  issuance: ISSUANCE_WATCH,
  presentation: PRESENTATION_WATCH,
  unblinding: UNBLINDING_WATCH,
  unblindingBegun: UNBLINDING_BEGUN_WATCH,
  ipexExchange: IPEX_EXCHANGE_WATCH,
  ipexArrival: IPEX_ARRIVAL_WATCH,
  groupIpex: GROUP_IPEX_WATCH,
  groupIpexApproval: GROUP_IPEX_APPROVAL_WATCH,
  multisigIpexProposal: MULTISIG_IPEX_PROPOSAL_WATCH,
};
