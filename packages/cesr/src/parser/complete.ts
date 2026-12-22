import type { CesrFrame } from "../core/types.ts";
import type { Versionage } from "../tables/table-types.ts";
import { decodeNext } from "./decoder.ts";

/** The first message of some input, or every message of the counted group it starts with. */
export interface FirstMessages {
  frames: CesrFrame[];
  /** Bytes they take. When it is all of the input and the input goes on, attachments of the last one may follow. */
  consumed: number;
  /** The genus version selected for what follows. */
  selected: Versionage | null;
}

/**
 * Decode the first message of `bytes` as if the input ended with them, without looking at what follows it.
 *
 * @param bytes Input that starts where a message starts.
 * @param selected The genus version selected by the input before it, or null.
 * @throws ShortageError when the bytes end inside the message or one of its counted attachment groups.
 */
export function parseFirst(bytes: Uint8Array, selected: Versionage | null = null): FirstMessages {
  const frames: CesrFrame[] = [];
  const unit = decodeNext(bytes, selected, true, () => {});
  let step = unit.next();
  while (!step.done) {
    frames.push(step.value);
    step = unit.next();
  }
  return { frames, ...step.value };
}

/** Decode complete input synchronously through the same finite engine used for network fragments. */
export function parseBytes(bytes: Uint8Array): CesrFrame[] {
  const frames: CesrFrame[] = [];
  let offset = 0;
  let selected: Versionage | null = null;
  while (offset < bytes.length) {
    const first = parseFirst(bytes.subarray(offset), selected);
    for (const frame of first.frames) frames.push(frame);
    offset += first.consumed;
    selected = first.selected;
  }
  return frames;
}
