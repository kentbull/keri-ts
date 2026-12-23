/** Who is stepping an operation: the owners loop or a caller running a pass of its own, never both. */
import type { PacketPort, WorkPacket } from "../../core/packets.ts";

/**
 * The turn to step one live operation.
 *
 * A pass that finds it taken skips the operation, and the packet that caused the pass is spent. So whoever holds the
 * turn sends `released` when it is done, and only when somebody was skipped: nothing looks again meanwhile.
 */
export class OperationTurn {
  private isTaken = false;
  private wasSkipped = false;

  /** @param work Input of the loop to tell; absent for an owner that runs under no loop. */
  constructor(private readonly work: PacketPort<WorkPacket> | undefined) {}

  /** Take the turn, or note the skip and return false when another pass has it. */
  take(): boolean {
    if (this.isTaken) {
      this.wasSkipped = true;
      return false;
    }
    this.isTaken = true;
    return true;
  }

  /** Give the turn back, telling the loop if a pass went without it. */
  release(): void {
    this.isTaken = false;
    if (!this.wasSkipped) return;
    this.wasSkipped = false;
    this.work?.append({ kind: "released" });
  }
}
