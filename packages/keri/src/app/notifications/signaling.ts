import { MtrDex, Salter } from "cesr-ts";
import { type Operation } from "npm:effection@^3.6.0";
import { earliest } from "../../core/due.ts";
import { WorkPort } from "../../core/packets.ts";
import { type PassResult, PROTOCOL_TOCK_MS, workerDo } from "../runtime/doing.ts";
import { type RuntimeClock, systemClock } from "../runtime/runtime-clock.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type SignalAttrs = Record<string, unknown>;

export interface SignalPad<T extends SignalAttrs = SignalAttrs> {
  i: string;
  dt: string;
  r: string;
  a: T;
}

function randomNonce(): string {
  const raw = crypto.getRandomValues(new Uint8Array(16));
  return new Salter({ code: MtrDex.Salt_128, raw }).qb64;
}

function encodePad<T extends object>(pad: T): Uint8Array {
  return textEncoder.encode(JSON.stringify(pad));
}

function decodePad<T extends object>(raw: Uint8Array): T {
  return JSON.parse(textDecoder.decode(raw)) as T;
}

/**
 * Transient host signal matching the KERIpy `Signal` pad shape.
 *
 * Unlike `Notice`, this is not durably stored. Hosts use it as a reload hint.
 */
export class Signal<T extends SignalAttrs = SignalAttrs> {
  #raw!: Uint8Array;
  #pad!: SignalPad<T>;
  #ckey?: string;

  constructor(
    init:
      | { raw: Uint8Array; ckey?: string }
      | {
        pad: Omit<Partial<SignalPad<T>>, "a" | "r"> & { a: T; r: string };
        ckey?: string;
      },
  ) {
    if ("raw" in init) {
      this.#ckey = init.ckey;
      this.raw = init.raw;
      return;
    }
    this.#ckey = init.ckey;
    this.pad = init.pad;
  }

  get raw(): Uint8Array {
    return new Uint8Array(this.#raw);
  }

  set raw(raw: Uint8Array) {
    this.pad = decodePad<SignalPad<T>>(raw);
  }

  get pad(): SignalPad<T> {
    return {
      ...this.#pad,
      a: { ...this.#pad.a },
    };
  }

  set pad(
    pad: Omit<Partial<SignalPad<T>>, "a" | "r"> & { a: T; r: string },
  ) {
    const normalized: SignalPad<T> = {
      i: typeof pad.i === "string" && pad.i.length > 0 ? pad.i : randomNonce(),
      dt: typeof pad.dt === "string" && pad.dt.length > 0
        ? pad.dt
        : new Date().toISOString(),
      r: pad.r,
      a: { ...pad.a },
    };
    this.#pad = normalized;
    this.#raw = encodePad(normalized);
  }

  get rid(): string {
    return this.#pad.i;
  }

  get datetime(): string {
    return this.#pad.dt;
  }

  get topic(): string {
    return this.#pad.r;
  }

  get attrs(): T {
    return { ...this.#pad.a };
  }

  get ckey(): string | undefined {
    return this.#ckey;
  }

  asDict(): SignalPad<T> {
    return this.pad;
  }
}

export function signal<T extends SignalAttrs = SignalAttrs>(
  attrs: T,
  topic: string,
  options: {
    ckey?: string;
    dt?: string | Date;
  } = {},
): Signal<T> {
  const dt = typeof options.dt === "string"
    ? options.dt
    : options.dt?.toISOString();
  return new Signal({
    pad: {
      i: "",
      dt,
      r: topic,
      a: attrs,
    },
    ckey: options.ckey,
  });
}

/** Construction choices of a {@link Signaler}. */
export interface SignalerOptions {
  signals?: readonly Signal[];
  signalTimeoutMs?: number;
  /** The clock that dates and expires signals (epoch ms); a runtime passes its own. */
  now?: () => number;
}

/** Transient reload hints with KERIpy-style collapse keys and expiry. */
export class Signaler {
  static readonly SignalTimeoutMs = 10 * 60 * 1000;
  readonly signalTimeoutMs: number;
  /** Input of the loop that expires signals. */
  readonly work = new WorkPort();
  private readonly signals: Signal[];
  private readonly now: () => number;
  private closed = false;

  constructor({ signals = [], signalTimeoutMs = Signaler.SignalTimeoutMs, now = Date.now }: SignalerOptions = {}) {
    if (!Number.isFinite(signalTimeoutMs) || signalTimeoutMs < 0) throw new RangeError("Invalid signal timeout");
    this.signalTimeoutMs = signalTimeoutMs;
    this.signals = [...signals];
    this.now = now;
  }

  /** Replace the first matching collapse key in place, otherwise append. */
  push<T extends SignalAttrs>(attrs: T, topic: string, options: { ckey?: string; dt?: string | Date } = {}): Signal<T> {
    if (this.closed) throw new Error("Signaler is closed");
    const created = signal(attrs, topic, { ...options, dt: options.dt ?? new Date(this.now()) });
    const index = options.ckey === undefined ? -1 : this.signals.findIndex((current) => current.ckey === options.ckey);
    if (index >= 0) this.signals[index] = created;
    else this.signals.push(created);
    this.work.append({ kind: "signalPushed" });
    return created;
  }

  list(): Signal[] {
    return this.signals.map((current) => new Signal({ raw: current.raw, ckey: current.ckey }));
  }
  count(): number {
    return this.signals.length;
  }

  /** Drop the signals whose time is up; the result is when the next one's is. */
  processOnce(now: number = this.now()): PassResult {
    let dueAt: number | null = null;
    for (let index = this.signals.length - 1; index >= 0; index--) {
      const expiresAt = new Date(this.signals[index]!.datetime).getTime() + this.signalTimeoutMs;
      if (Number.isNaN(expiresAt) || now >= expiresAt) this.signals.splice(index, 1);
      else dueAt = earliest(dueAt, expiresAt);
    }
    return { dueAt, progressed: false };
  }

  /** Drop transient wakeups without changing durable notices. */
  clear(): void {
    this.signals.length = 0;
  }
  /** Stop this producer and discard its queued wakeups. */
  close(): void {
    this.closed = true;
    this.clear();
  }

  /** Expire signals until halted: sleep until one is pushed or the earliest expiry held. */
  *signalDo(clock: RuntimeClock = systemClock, tockMs: number = PROTOCOL_TOCK_MS): Operation<never> {
    // deno-lint-ignore no-this-alias -- Generator callbacks have no lexical this.
    const self = this;
    return yield* workerDo(this.work, clock, tockMs, function*() {
      return self.processOnce(clock.now());
    });
  }
}
