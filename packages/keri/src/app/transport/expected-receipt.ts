/** Finding the receipt a TCP send waits for, while the peer may still go on. */
import { type CesrFrame, concatBytes, Ilks, parseFirst, ParserError, ShortageError, type Versionage } from "cesr-ts";
import { envelopeFromFrame, hasUnsupportedNests } from "../protocol/parsering.ts";

/** The receipt of one sent event by one of its witnesses. */
export interface ExpectedReceipt {
  /** SAID of the event. */
  said: string;
  /** AID of the witness. */
  witness: string;
  /** Position of the witness among the event's witnesses, which an indexed signature names instead of the AID. */
  index: number;
}

/** Whether `frame` is the expected receipt with a signature of its witness, which is not verified here. */
export function isExpectedReceipt(frame: CesrFrame, { said, witness, index }: ExpectedReceipt): boolean {
  const isReceipt = frame.body.ilk === Ilks.rct && frame.body.ked?.d === said;
  if (!isReceipt || hasUnsupportedNests(frame)) return false;
  const { cigars, wigers } = envelopeFromFrame(frame);
  return cigars.some(({ verfer }) => verfer?.qb64 === witness) || wigers.some((siger) => siger.index === index);
}

/**
 * Tells when the expected receipt has arrived whole.
 *
 * The signature group of a receipt is counted, but whether another group follows it shows only with the next message or
 * the peer's end. The parser waits for that and this does not: it reads the bytes as if they ended here. It dispatches
 * nothing, so the parser still processes the receipt with everything that belongs to it.
 */
export class ReceiptWatch {
  /** The receipt arrived whole. */
  isComplete = false;
  /** Received bytes from the start of the last message, which may go on. Nothing before them is read again. */
  private held: Uint8Array = new Uint8Array(0);
  /** How many held bytes the next reading needs. */
  private wanted = 1;
  private selected: Versionage | null = null;
  private isUnreadable = false;

  constructor(private readonly expected: ExpectedReceipt) {}

  /** Take the next received bytes. @returns Whether they completed the receipt. */
  completedBy(chunk: Uint8Array): boolean {
    if (this.isComplete || this.isUnreadable) return false;
    this.held = concatBytes(this.held, chunk);
    this.isComplete = this.findReceipt();
    if (this.isComplete) this.held = new Uint8Array(0);
    return this.isComplete;
  }

  private findReceipt(): boolean {
    while (this.held.length >= this.wanted) {
      try {
        const { frames, consumed, selected } = parseFirst(this.held, this.selected);
        if (frames.some((frame) => isExpectedReceipt(frame, this.expected))) return true;
        const mayGoOn = consumed === this.held.length;
        if (mayGoOn) {
          this.wanted = consumed + 1;
          return false;
        }
        this.held = this.held.subarray(consumed);
        this.selected = selected;
        this.wanted = 1;
      } catch (error) {
        if (error instanceof ShortageError) this.wanted = error.needed;
        // The parser meets the same bytes and reports them.
        else if (error instanceof ParserError) this.isUnreadable = true;
        else throw error;
        return false;
      }
    }
    return false;
  }
}
