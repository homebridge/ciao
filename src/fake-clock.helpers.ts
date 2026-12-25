import { mock } from "node:test";
import os from "os";

interface PendingTimer {
  callback: () => void;
  due: number;
}

// Taken when the module loads, so a test that mocks the runner's own timers, `setImmediate` among them, never replaces the turn this waits on.
const nextTurn = setImmediate;

/**
 * Runs the promise jobs already queued and every job they queue in turn, firing no timer: the event loop empties that queue before it takes its next turn.
 */
export function settle(): Promise<void> {
  return new Promise(resolve => nextTurn(resolve));
}

/**
 * A clock a test moves by hand, standing in for the global `setTimeout`, `clearTimeout` and `Date`, and for `os.uptime()`.
 *
 * It runs one timer at a time, in the order of their due times and of their arming where those are equal, with the clock reading each timer's own due time,
 * as the event loop does. A timer armed while the clock moves, by another timer or by a promise job between two of them, waits at least a millisecond, as it
 * does on the event loop, so one that arms itself again without a delay cannot hold the clock still. A timer armed without a delay while the clock stands
 * is due at once, where the event loop would wait that millisecond.
 *
 * The runner's `mock.timers.tick()` moves its clock to the end of the span first, so a timer armed by another inside the span is late by the rest of it, and it
 * runs every timer that falls due without a promise job between two of them. The runner's mock serves `Date` here, which has no such gap.
 */
export class FakeClock {

  private readonly pending = new Map<NodeJS.Timeout, PendingTimer>();
  // Raised from the first timer of an advance to its end.
  private advancing = false;
  // How many milliseconds the time of day was set ahead, which the host's uptime knows nothing of.
  private setAhead = 0;

  constructor(now = Date.now()) {
    mock.timers.enable({ apis: ["Date"], now });
    mock.method(globalThis, "setTimeout", (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => this.arm(() => callback(...args), delay));
    mock.method(globalThis, "clearTimeout", (timer?: NodeJS.Timeout) => {
      this.pending.delete(timer!);
    });
    mock.method(os, "uptime", () => (Date.now() - this.setAhead) / 1000);
  }

  /** The number of timers armed and neither run nor cleared. */
  get timerCount(): number {
    return this.pending.size;
  }

  /** Forgets every armed timer. */
  clear(): void {
    this.pending.clear();
  }

  /** Moves the clock, running each timer that falls due. No promise job runs before it returns. */
  advance(milliseconds: number): void {
    const end = Date.now() + milliseconds;

    this.advancing = true;
    try {
      while (this.runNext(end)) {
        // Each pass runs one timer.
      }
    } finally {
      this.advancing = false;
    }
    mock.timers.setTime(end);
  }

  /** Moves the clock, running each timer that falls due and, before each one and after the last, the promise jobs then queued. */
  async advanceWithJobs(milliseconds: number): Promise<void> {
    const end = Date.now() + milliseconds;

    await settle();
    this.advancing = true;
    try {
      while (this.runNext(end)) {
        await settle();
      }
    } finally {
      this.advancing = false;
    }
    mock.timers.setTime(end);
  }

  /** Moves the time of day and the uptime on and runs nothing, as while the host sleeps. A timer that fell due meanwhile runs late, once the clock is moved again. */
  standStill(milliseconds: number): void {
    mock.timers.setTime(Date.now() + milliseconds);
  }

  /** Sets the time of day ahead, as a host does that has fetched the time. No time passes by that, so every timer is as far from being due as before. */
  setTimeOfDayAhead(milliseconds: number): void {
    this.setAhead += milliseconds;
    for (const timer of this.pending.values()) {
      timer.due += milliseconds;
    }
    mock.timers.setTime(Date.now() + milliseconds);
  }

  private arm(callback: () => void, delay = 0): NodeJS.Timeout {
    let referenced = true;
    const timer = {
      hasRef: () => referenced,
      ref: () => {
        referenced = true;
        return timer;
      },
      unref: () => {
        referenced = false;
        return timer;
      },
    } as NodeJS.Timeout;

    this.pending.set(timer, { callback, due: Date.now() + (Math.trunc(delay) || Number(this.advancing)) });
    return timer;
  }

  // Runs the timer due next, when it falls due by the time given, and says whether one ran.
  private runNext(end: number): boolean {
    let next: [NodeJS.Timeout, PendingTimer] | undefined;

    for (const entry of this.pending) {
      if (entry[1].due <= end && (!next || entry[1].due < next[1].due)) {
        next = entry;
      }
    }
    if (!next) {
      return false;
    }

    const [ timer, { callback, due } ] = next;

    this.pending.delete(timer);
    mock.timers.setTime(Math.max(due, Date.now()));
    callback();
    return true;
  }
}
