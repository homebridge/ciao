import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { FakeClock } from "../fake-clock.helpers.ts";
import { ConflictRate } from "./ConflictRate.ts";

let clock: FakeClock;

// Counts conflicts, each a time after the one before it.
function countEvery(rate: ConflictRate, conflicts: number, milliseconds: number): void {
  for (let conflict = 0; conflict < conflicts; conflict++) {
    clock.advance(milliseconds);
    rate.count();
  }
}

describe("ConflictRate", () => {
  beforeEach(() => {
    clock = new FakeClock();
  });

  afterEach(() => {
    mock.reset();
  });

  it("asks for five seconds from the fifteenth conflict within ten seconds, and for nothing before it", () => {
    const rate = new ConflictRate();

    assert.equal(rate.pause(), 0);
    countEvery(rate, 14, 700);
    assert.equal(rate.pause(), 0);

    countEvery(rate, 1, 199);
    assert.equal(rate.pause(), 5000);

    clock.advance(4999);
    assert.equal(rate.pause(), 1);
    clock.advance(1);
    assert.equal(rate.pause(), 0);
  });

  it("asks for nothing when fifteen conflicts take ten seconds or more, however many follow at that pace", () => {
    const rate = new ConflictRate();

    // Fifteen conflicts span fourteen gaps between them.
    countEvery(rate, 1, 0);
    countEvery(rate, 14, 715);
    assert.equal(rate.pause(), 0);
    countEvery(rate, 30, 715);
    assert.equal(rate.pause(), 0);
  });

  it("begins the five seconds again with each conflict past the limit", () => {
    const rate = new ConflictRate();

    countEvery(rate, 15, 1);
    clock.advance(3000);
    assert.equal(rate.pause(), 2000);

    rate.count();
    assert.equal(rate.pause(), 5000);
  });

  it("begins the five seconds again with each conflict that comes within ten seconds of the last, though fifteen no longer fall within ten seconds", () => {
    const rate = new ConflictRate();

    countEvery(rate, 15, 1);
    for (let conflict = 0; conflict < 5; conflict++) {
      countEvery(rate, 1, 9999);
      assert.equal(rate.pause(), 5000);
    }
  });

  it("asks for nothing after a conflict that comes ten seconds after the last, or once the system clock was set back", () => {
    for (const passed of [ 10000, -3600000 ]) {
      const rate = new ConflictRate();

      countEvery(rate, 15, 1);
      mock.timers.setTime(Date.now() + passed);
      rate.count();
      assert.equal(rate.pause(), 0);
      countEvery(rate, 1, 1);
      assert.equal(rate.pause(), 0);
    }
  });

  it("ends the pause when the system clock is set back", () => {
    const rate = new ConflictRate();

    countEvery(rate, 15, 1);
    mock.timers.setTime(Date.now() - 3600000);
    assert.equal(rate.pause(), 0);
  });

  it("counts anew when the system clock is set back, so single conflicts long after it begin no pause", () => {
    const rate = new ConflictRate();

    countEvery(rate, 14, 1);
    mock.timers.setTime(Date.now() - 86400000);
    countEvery(rate, 14, 3600000);
    assert.equal(rate.pause(), 0);
  });
});
