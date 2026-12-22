import { MtrDex, Salter } from "cesr-ts";
import { type Operation } from "npm:effection@^3.6.0";
import { type DoerPacing, doEvery, PROTOCOL_PACING } from "../runtime/doing.ts";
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

/** Milliseconds between passes that expire old signals. */
const SIGNAL_TOCK_MS = 1000;

/** Transient reload hints with KERIpy-style collapse keys and expiry. */
export class Signaler {
  static readonly SignalTimeoutMs = 10 * 60 * 1000;
  readonly signalTimeoutMs: number;
  readonly signals: Signal[];
  private closed = false;

  constructor({ signals = [], signalTimeoutMs = Signaler.SignalTimeoutMs }: {
    signals?: readonly Signal[];
    signalTimeoutMs?: number;
  } = {}) {
    if (!Number.isFinite(signalTimeoutMs) || signalTimeoutMs < 0) throw new RangeError("Invalid signal timeout");
    this.signalTimeoutMs = signalTimeoutMs;
    this.signals = [...signals];
  }

  /** Replace the first matching collapse key in place, otherwise append. */
  push<T extends SignalAttrs>(attrs: T, topic: string, options: { ckey?: string; dt?: string | Date } = {}): Signal<T> {
    if (this.closed) throw new Error("Signaler is closed");
    const created = signal(attrs, topic, options);
    const index = options.ckey === undefined ? -1 : this.signals.findIndex((current) => current.ckey === options.ckey);
    if (index >= 0) this.signals[index] = created;
    else this.signals.push(created);
    return created;
  }

  list(): Signal[] {
    return this.signals.map((current) => new Signal({ raw: current.raw, ckey: current.ckey }));
  }
  count(): number {
    return this.signals.length;
  }

  processOnce(now = Date.now()): number {
    const before = this.signals.length;
    for (let index = this.signals.length - 1; index >= 0; index--) {
      const time = new Date(this.signals[index]!.datetime).getTime();
      if (Number.isNaN(time) || now - time > this.signalTimeoutMs) this.signals.splice(index, 1);
    }
    return before - this.signals.length;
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

  *signalDo(clock: RuntimeClock = systemClock, pacing: Readonly<DoerPacing> = PROTOCOL_PACING): Operation<never> {
    // Only time releases work here: signals expire after ten minutes. A slower host tock is still honored.
    const tockMs = Math.max(pacing.tockMs, SIGNAL_TOCK_MS);
    return yield* doEvery(
      clock,
      tockMs,
      function*(this: Signaler) {
        this.processOnce();
      }.bind(this),
    );
  }
}
