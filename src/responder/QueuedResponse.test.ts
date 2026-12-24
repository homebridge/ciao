import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { DNSPacket } from "../coder/DNSPacket.ts";
import { ARecord } from "../coder/records/ARecord.ts";
import { QueryResponse } from "./QueryResponse.ts";
import type { AnswerState } from "./QueuedResponse.ts";
import { QueuedResponse } from "./QueuedResponse.ts";
import { FakeClock } from "../fake-clock.helpers.ts";

let clock: FakeClock;

// What the Responder answered from when a row's responses were built, for the rows that read nothing of it.
const answerState: AnswerState = { departures: 0, generations: 1 };

// A response packet answering with one A record for the address given.
function responsePacket(address: string): DNSPacket {
  return DNSPacket.createDNSResponsePacketsFromRRSet({ answers: [new ARecord("test.local", address, true)] })[0];
}

// The addresses of the A records a packet answers with.
function addressesOf(packet: DNSPacket): string[] {
  return [...packet.answers.values()].map(record => (record as ARecord).ipAddress);
}

describe("QueuedResponse", () => {
  it("should not fire after cancel", async () => {
    const packet = DNSPacket.createDNSResponsePacketsFromRRSet({
      answers: [new ARecord("test.local", "192.168.1.1", true)],
    })[0];

    const response = new QueuedResponse(packet, "en0", answerState);
    response.calculateRandomDelay();

    const callback = mock.fn();
    response.scheduleResponse(callback);

    response.cancel();

    await new Promise(resolve => setTimeout(resolve, 200));

    assert.equal(callback.mock.callCount(), 0);
  });

  describe("on a fake clock", () => {
    beforeEach(() => {
      clock = new FakeClock();
    });

    afterEach(() => {
      mock.reset();
    });

    for (const [ random, delay ] of [ [ 0, 20 ], [ 0.5, 70 ] ]) {
      it(`should fire after a delay between 20 and 120 ms (random ${random} gives ${delay} ms)`, () => {
        mock.method(Math, "random", () => random);

        const response = new QueuedResponse(responsePacket("192.168.1.1"), "en0", answerState);
        const callback = mock.fn();

        response.calculateRandomDelay();
        assert.equal(response.getTimeTillSent(), delay);

        response.scheduleResponse(callback);
        clock.advance(delay - 1);
        assert.equal(callback.mock.callCount(), 0);
        assert.equal(response.getTimeSinceCreation(), delay - 1);

        clock.advance(1);
        assert.equal(callback.mock.callCount(), 1);
        assert.equal(response.getTimeTillSent(), 0);
      });
    }

    it("should say a wait is timely while the later response goes out within 500 ms of this one's creation", () => {
      mock.method(Math, "random", () => 1);

      const early = new QueuedResponse(responsePacket("192.168.1.1"), "en0", answerState);

      clock.advance(380);

      // Created 380 ms later with a delay of 120 ms, it goes out exactly 500 ms after the early one was created.
      const inTime = new QueuedResponse(responsePacket("192.168.1.2"), "en0", answerState);

      inTime.calculateRandomDelay();
      assert.equal(early.delayWouldBeInTimelyManner(inTime), true);

      clock.advance(1);

      const tooLate = new QueuedResponse(responsePacket("192.168.1.3"), "en0", answerState);

      tooLate.calculateRandomDelay();
      assert.equal(early.delayWouldBeInTimelyManner(tooLate), false);
    });

    it("should merge into a later response for the same interface, and never fire itself", () => {
      mock.method(Math, "random", () => 0);

      const early = new QueuedResponse(responsePacket("192.168.1.1"), "en0", answerState);
      const earlyCallback = mock.fn();

      early.calculateRandomDelay();
      early.scheduleResponse(earlyCallback);
      clock.advance(10);

      const later = new QueuedResponse(responsePacket("192.168.1.2"), "en0", answerState);

      later.calculateRandomDelay();

      assert.equal(early.combineWithNextPacketIfPossible(later), true);
      assert.equal(early.delayed, true);
      assert.deepEqual(addressesOf(later.getPacket()).sort(), [ "192.168.1.1", "192.168.1.2" ]);
      // The merged response is as old as the oldest answer it carries.
      assert.equal(later.getTimeSinceCreation(), 10);

      clock.advance(500);
      assert.equal(earlyCallback.mock.callCount(), 0);
    });

    // A record of either response may have changed since the older of the two was built, so the merged one reads as current only while the older one would.
    it("should keep the lower of each reading of what the Responder answered from when it merges", () => {
      const early = new QueuedResponse(responsePacket("192.168.1.1"), "en0", { departures: 2, generations: 7 });
      const later = new QueuedResponse(responsePacket("192.168.1.2"), "en0", { departures: 3, generations: 5 });

      assert.equal(later.isCurrent({ departures: 3, generations: 5 }), true);
      assert.equal(early.combineWithNextPacketIfPossible(later), true);

      assert.equal(later.isCurrent({ departures: 2, generations: 5 }), true);
      assert.equal(later.isCurrent({ departures: 3, generations: 5 }), false);
      assert.equal(later.isCurrent({ departures: 2, generations: 7 }), false);
    });

    it("should not merge into a later response for another interface", () => {
      const early = new QueuedResponse(responsePacket("192.168.1.1"), "en0", answerState);
      const later = new QueuedResponse(responsePacket("192.168.1.2"), "en1", answerState);

      assert.equal(early.combineWithNextPacketIfPossible(later), false);
      assert.equal(early.delayed, undefined);
      assert.deepEqual(addressesOf(later.getPacket()), ["192.168.1.2"]);
    });

    it("should not merge into a later response when the two do not fit one packet", () => {
      const big = (first: number): DNSPacket => DNSPacket.createDNSResponsePacketsFromRRSet({
        answers: Array.from({ length: 30 }, (_, index) => new ARecord("host-" + (first + index) + ".local", "192.168.1.1", true)),
      })[0];
      const early = new QueuedResponse(big(0), "en0", answerState);
      const later = new QueuedResponse(big(100), "en0", answerState);

      assert.equal(early.combineWithNextPacketIfPossible(later), false);
      assert.equal(later.getPacket().answers.size, 30);
    });

    it("should take in a unique response for the same interface only", () => {
      const queued = new QueuedResponse(responsePacket("192.168.1.1"), "en0", answerState);
      const unique = new QueryResponse();

      unique.addAnswer(new ARecord("test.local", "192.168.1.2", true));

      assert.equal(queued.combineWithUniqueResponseIfPossible(unique, "en1"), false);
      assert.deepEqual(addressesOf(queued.getPacket()), ["192.168.1.1"]);

      assert.equal(queued.combineWithUniqueResponseIfPossible(unique, "en0"), true);
      assert.deepEqual(addressesOf(queued.getPacket()).sort(), [ "192.168.1.1", "192.168.1.2" ]);
    });

    it("should not take in a unique response whose packet header differs, as a legacy unicast response's id does", () => {
      const queued = new QueuedResponse(responsePacket("192.168.1.1"), "en0", answerState);
      const legacy = new QueryResponse();

      legacy.addAnswer(new ARecord("test.local", "192.168.1.2", true));
      legacy.markLegacyUnicastResponse(0x1234);

      assert.equal(queued.combineWithUniqueResponseIfPossible(legacy, "en0"), false);
    });
  });
});
