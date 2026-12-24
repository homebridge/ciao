import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { FakeClock } from "../fake-clock.helpers.ts";
import { UpdateRate } from "./UpdateRate.ts";

let clock: FakeClock;

// Spends credits until none is left, and returns how many there were.
function spendAll(rate: UpdateRate): number {
  let spent = 0;

  while (rate.spend() === 0) {
    spent++;
  }
  return spent;
}

describe("UpdateRate", () => {
  beforeEach(() => {
    clock = new FakeClock();
  });

  afterEach(() => {
    mock.reset();
  });

  it("gives ten credits at once, and the next one six seconds after the first was spent", () => {
    const rate = new UpdateRate();

    assert.equal(rate.spend(), 0);
    clock.advance(1000);
    assert.equal(spendAll(rate), 9);
    assert.equal(rate.spend(), 5000);

    clock.advance(4999);
    assert.equal(rate.spend(), 1);

    clock.advance(1);
    assert.equal(rate.spend(), 0);
    assert.equal(rate.spend(), 6000);
  });

  it("gives back one credit every six seconds and never holds more than ten", () => {
    const rate = new UpdateRate();

    spendAll(rate);
    clock.advance(20000);
    assert.equal(spendAll(rate), 3);
    // Two of the twenty seconds count towards the credit after those.
    assert.equal(rate.spend(), 4000);

    clock.advance(600000);
    assert.equal(spendAll(rate), 10);
    assert.equal(rate.spend(), 6000);
  });

  it("counts from the first credit spent of a full count", () => {
    const rate = new UpdateRate();

    rate.spend();
    clock.advance(7000);
    assert.equal(spendAll(rate), 10);
    assert.equal(rate.spend(), 6000);
  });

  it("lets ten updates a minute through to a service that never stops updating, after its first ten", () => {
    const rate = new UpdateRate();
    let spent = 0;

    for (let second = 0; second < 600; second++) {
      spent += spendAll(rate);
      clock.advance(1000);
    }
    // One credit at 6, 12 and so on up to 594 seconds.
    assert.equal(spent, 10 + 99);
  });

  it("answers no wait of more than six seconds when the system clock is set back", () => {
    const rate = new UpdateRate();

    spendAll(rate);
    mock.timers.setTime(Date.now() - 3600000);
    assert.equal(rate.spend(), 6000);

    clock.advance(6000);
    assert.equal(rate.spend(), 0);
  });
});
