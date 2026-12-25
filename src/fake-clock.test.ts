import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import os from "os";
import { FakeClock, settle } from "./fake-clock.helpers.ts";

/* The rows a clock moved by one tick over the whole span gets wrong come first: it reads the end of the span in every timer it runs, so a timer armed by
 * another is late, and it runs no promise job between two timers.
 */
describe("FakeClock", () => {
  let clock: FakeClock;
  let start: number;

  beforeEach(() => {
    clock = new FakeClock();
    start = Date.now();
  });

  afterEach(() => {
    mock.reset();
  });

  it("runs a timer armed by another at its own due time within the span", () => {
    const ran: number[] = [];

    setTimeout(() => {
      ran.push(Date.now() - start);
      setTimeout(() => ran.push(Date.now() - start), 100);
    }, 100);
    clock.advance(1000);

    assert.deepEqual(ran, [ 100, 200 ]);
    assert.equal(Date.now() - start, 1000);
  });

  it("runs the promise jobs a timer queued before the next timer, where both fall due at once", async () => {
    const ran: string[] = [];

    setTimeout(() => {
      ran.push("first timer");
      void Promise.resolve().then(() => ran.push("job of the first timer"));
    }, 10);
    setTimeout(() => ran.push("second timer"), 10);
    await clock.advanceWithJobs(10);

    assert.deepEqual(ran, [ "first timer", "job of the first timer", "second timer" ]);
  });

  it("runs the promise jobs queued before the span ahead of its first timer, and those of its last timer before it returns", async () => {
    const ran: string[] = [];

    void Promise.resolve().then(() => setTimeout(() => {
      ran.push("timer armed by a job");
      void Promise.resolve().then(() => ran.push("job of the last timer"));
    }, 10));
    await clock.advanceWithJobs(10);

    assert.deepEqual(ran, [ "timer armed by a job", "job of the last timer" ]);
  });

  it("runs no promise job in a plain advance", async () => {
    const ran: string[] = [];

    setTimeout(() => {
      ran.push("first timer");
      void Promise.resolve().then(() => ran.push("job of the first timer"));
    }, 10);
    setTimeout(() => ran.push("second timer"), 20);
    clock.advance(20);
    assert.deepEqual(ran, [ "first timer", "second timer" ]);

    await settle();
    assert.deepEqual(ran, [ "first timer", "second timer", "job of the first timer" ]);
  });

  it("runs a timer that fell due while the clock stood still once it moves again, at the time it then is", () => {
    const ran: number[] = [];

    setTimeout(() => ran.push(Date.now() - start), 100);
    clock.standStill(5000);
    assert.deepEqual(ran, []);

    clock.advance(0);
    assert.deepEqual(ran, [5000]);
  });

  it("sets the time of day ahead by itself, with no timer due any sooner, while the uptime goes on with the time that passes, a sleep's among it", () => {
    const ran: number[] = [];
    const upSince = os.uptime();
    // In whole milliseconds, as the difference of two such numbers of seconds is off by a little.
    const uptime = (): number => Math.round((os.uptime() - upSince) * 1000);

    setTimeout(() => ran.push(uptime()), 100);
    clock.setTimeOfDayAhead(3600000);
    assert.deepEqual([ Date.now() - start, uptime() ], [ 3600000, 0 ]);

    clock.advance(99);
    assert.deepEqual(ran, []);
    clock.advance(1);
    clock.standStill(5000);
    assert.deepEqual([ ran, uptime() ], [ [100], 5100 ]);
  });

  it("runs timers in the order they fall due, and in the order they were armed where that is the same", () => {
    const ran: string[] = [];

    setTimeout(() => ran.push("due at 20, armed first"), 20);
    setTimeout(() => ran.push("due at 10"), 10);
    setTimeout(() => ran.push("due at 20, armed last"), 20);
    clock.advance(20);

    assert.deepEqual(ran, [ "due at 10", "due at 20, armed first", "due at 20, armed last" ]);
  });

  it("leaves a timer due after the span armed, and runs it in the span that reaches it", () => {
    let runs = 0;

    setTimeout(() => runs++, 100);
    clock.advance(99);
    assert.equal(runs, 0);

    clock.advance(1);
    assert.equal(runs, 1);
  });

  it("moves a timer that arms itself again without a delay on by a millisecond each time", () => {
    const ran: number[] = [];
    const again = (): void => {
      ran.push(Date.now() - start);
      // A clock held still runs one timer after another without end, so the row stops arming it.
      if (ran.length < 10) {
        setTimeout(again);
      }
    };

    setTimeout(again);
    clock.advance(5);

    assert.deepEqual(ran, [ 0, 1, 2, 3, 4, 5 ]);
  });

  it("moves a timer that a promise job arms again without a delay on by a millisecond each time", async () => {
    const ran: number[] = [];
    const again = (): void => {
      ran.push(Date.now() - start);
      if (ran.length < 10) {
        void Promise.resolve().then(() => setTimeout(again));
      }
    };

    setTimeout(again);
    await clock.advanceWithJobs(5);

    assert.deepEqual(ran, [ 0, 1, 2, 3, 4, 5 ]);
  });

  it("counts the timers armed and neither run nor cleared", () => {
    const cleared = setTimeout(() => undefined, 10);

    setTimeout(() => undefined, 10);
    setTimeout(() => undefined, 20);
    assert.equal(clock.timerCount, 3);

    clearTimeout(cleared);
    assert.equal(clock.timerCount, 2);

    clock.advance(10);
    assert.equal(clock.timerCount, 1);

    clock.clear();
    assert.equal(clock.timerCount, 0);
  });

  it("lets what a timer throws out of the advance that ran it, and runs the timers after it in the next one", () => {
    const start = Date.now();
    let ran = false;
    let ranAtOnce = false;

    setTimeout(() => {
      throw new Error("The timer failed.");
    }, 10);
    setTimeout(() => {
      ran = true;
    }, 20);

    assert.throws(() => clock.advance(20), /The timer failed\./);
    assert.equal(ran, false);

    // The clock stands where the failed timer fell due, and it stands still again: a timer armed here without a delay is due at once.
    assert.equal(Date.now() - start, 10);
    setTimeout(() => {
      ranAtOnce = true;
    }, 0);
    clock.advance(0);
    assert.equal(ranAtOnce, true);
    assert.equal(ran, false);

    clock.advance(20);
    assert.equal(ran, true);
  });

  it("hands out a timer that says whether it holds the event loop, and passes its callback the arguments given", () => {
    const received: string[] = [];
    const timer = setTimeout((...parameters: string[]) => received.push(...parameters), 10, "first", "second");

    assert.equal(timer.hasRef(), true);
    assert.equal(timer.unref().hasRef(), false);
    assert.equal(timer.ref().hasRef(), true);

    clock.advance(10);
    assert.deepEqual(received, [ "first", "second" ]);
  });

  it("gives the runtime's own timers and date back when the mocks are reset", async () => {
    const standIn = setTimeout;

    clock.advance(1000 * 60 * 60);
    mock.reset();

    assert.notEqual(setTimeout, standIn);
    assert.ok(Date.now() - start < 1000 * 60);
    await new Promise(resolve => setTimeout(resolve, 1));
  });
});
