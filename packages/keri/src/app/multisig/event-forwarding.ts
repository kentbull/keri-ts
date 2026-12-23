/**
 * Forwarding of a completed group event to the other signing members.
 *
 * The member whose signature index elected it for the witness duty also owes the finished event to members that
 * never saw the signatures that completed it. It sends the accepted event with its signatures and receipts as a
 * replay, which a member takes through ordinary intake, on the `/replay` topic a mailbox member polls.
 */
import type { Operation } from "npm:effection@^3.6.0";
import { DELIVERY_WAIT_MS, OpenSends, type Poster } from "../delivery/forwarding.ts";
import { acceptedEventReplayMessage, type Habery } from "../identity/habbing.ts";
import type { GroupEventRef, GroupForwarding, GroupForwardResult } from "./counseling.ts";
import { localGroupMember } from "./group-members.ts";
import { failedGroupDelivery, type GroupDelivery } from "./multisig-messaging.ts";

/** The Counselor's forwarding port over a Habery and its Poster; the Poster's delivery worker must run. */
export function groupEventForwarding(hby: Habery, postman: Poster): GroupForwarding {
  const sends = new OpenSends(postman);
  return {
    waitingOn: () => sends.overdue(),
    takeAnswers: () => sends.takeAnswers(),
    *forward(event: GroupEventRef, members: readonly string[]): Operation<GroupForwardResult> {
      const { serder } = acceptedEventReplayMessage(hby, event.pre, event.sn);
      const { message } = acceptedEventReplayMessage(hby, event.pre, event.sn, serder.pvrsn);
      const sender = localGroupMember(hby, event.pre);
      const outcomes: GroupDelivery[] = [], waiting: string[] = [];
      for (const recipient of members) {
        const ref = { recipient, exnSaid: event.said, payloadSaid: event.said };
        try {
          const key = `${event.said}:${recipient}`;
          if (!sends.has(key)) {
            postman.send({ src: sender.pre!, dest: recipient, topic: "/replay", msg: message }, sends.begin(key));
          }
          const outcome = yield* sends.outcome(key, DELIVERY_WAIT_MS);
          if (outcome.kin === "timed-out") waiting.push(recipient);
          else if (outcome.kin === "failed") outcomes.push(failedGroupDelivery(ref, outcome.error));
          else outcomes.push({ ...ref, outcome: "delivered", deliveries: [...outcome.deliveries] });
        } catch (error) {
          outcomes.push(failedGroupDelivery(ref, error));
        }
      }
      return { outcomes, waiting };
    },
  };
}
