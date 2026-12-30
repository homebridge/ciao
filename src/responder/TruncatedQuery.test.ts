import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { DNSPacket, PacketType, QType } from "../coder/DNSPacket.ts";
import { Question } from "../coder/Question.ts";
import { ARecord } from "../coder/records/ARecord.ts";
import { TruncatedQuery, TruncatedQueryEvent, TruncatedQueryResult } from "./TruncatedQuery.ts";
import { FakeClock } from "../fake-clock.helpers.ts";

// Waits the given number of milliseconds on the real clock.
function PromiseTimeout(timeout: number): Promise<void> {
  return new Promise<void>(resolve => {
    setTimeout(() => resolve(), timeout);
  });
}

const answerA1 = () => {
  return new ARecord("test.local", "1.1.1.1", true);
};
const answerA2 = () => {
  return new ARecord("test.local", "1.1.1.2", true);
};
const answerA3 = () => {
  return new ARecord("test.local", "1.1.1.3", true);
};
const answerA4 = () => {
  return new ARecord("test.local", "1.1.1.4", true);
};
const answerA5 = () => {
  return new ARecord("test.local", "1.1.1.5", true);
};

describe("TruncatedQuery", () => {
  afterEach(() => {
    mock.reset();
  });

  it("should timeout truncated query without a followup query", () => {
    const clock = new FakeClock();
    const packet = new DNSPacket({
      type: PacketType.QUERY,
      questions: [new Question("test.local", QType.A)],
      answers: [
        answerA1(),
        answerA2(),
      ],
    });
    packet.flags.truncation = true;

    const truncatedQuery = new TruncatedQuery(packet);
    assert.equal(truncatedQuery.getPacket(), packet);

    const timeout = mock.fn(() => {
      assert.equal(truncatedQuery.getArrivedPacketCount(), 1);
      assert.equal(truncatedQuery.getTotalWaitTime() < 1000, true);
    });

    truncatedQuery.on(TruncatedQueryEvent.TIMEOUT, timeout);

    // No packet completes the query within the longest time it waits for one.
    clock.advance(500);
    assert.equal(timeout.mock.callCount(), 1);
  });

  describe("timer lifecycle", () => {
    // Has a query arrive in the number of packets given, each marked as truncated, with a known answer of its own and 300 ms behind the one ahead of it.
    function arrive(clock: FakeClock, count: number): { results: TruncatedQueryResult[]; timeout: ReturnType<typeof mock.fn>; truncatedQuery: TruncatedQuery } {
      const truncatedPacket = (index: number): DNSPacket => {
        const answers = [new ARecord("test.local", "192.0.2." + index)];

        return new DNSPacket({ answers, flags: { truncation: true }, questions: [new Question("test.local", QType.A)], type: PacketType.QUERY });
      };
      const truncatedQuery = new TruncatedQuery(truncatedPacket(1));
      const timeout = mock.fn();
      const results: TruncatedQueryResult[] = [];

      truncatedQuery.on(TruncatedQueryEvent.TIMEOUT, timeout);

      for (let index = 2; index <= count; index++) {
        clock.advance(300);
        results.push(truncatedQuery.appendDNSPacket(truncatedPacket(index)));
      }

      return { results, timeout, truncatedQuery };
    }

    // The Responder forgets a truncated query by its endpoint on TIMEOUT, so a query that is over fires none, as that endpoint can have started another one by then.
    it("ends with the packet that fills it, though that is marked as truncated, and fires no timeout after it", () => {
      const clock = new FakeClock();
      const { results, timeout, truncatedQuery } = arrive(clock, 8);

      assert.deepEqual(results, [ ...Array(6).fill(TruncatedQueryResult.AGAIN_TRUNCATED), TruncatedQueryResult.FINISHED ]);
      assert.equal(truncatedQuery.getArrivedPacketCount(), 8);
      assert.equal(truncatedQuery.getPacket().answers.size, 8);

      clock.advance(1000);
      assert.equal(timeout.mock.callCount(), 0);
      assert.equal(clock.timerCount, 0);
    });

    it("goes on waiting with one packet fewer than it takes", () => {
      const clock = new FakeClock();
      const { results, timeout } = arrive(clock, 7);

      assert.deepEqual(results, Array(6).fill(TruncatedQueryResult.AGAIN_TRUNCATED));
      assert.equal(timeout.mock.callCount(), 0);

      clock.advance(500);
      assert.equal(timeout.mock.callCount(), 1);
    });

    it("keeps no process alive with the timer of a query that waits", () => {
      const packet = new DNSPacket({
        type: PacketType.QUERY,
        questions: [new Question("test.local", QType.A)],
        answers: [answerA1()],
      });
      packet.flags.truncation = true;

      const truncatedQuery = new TruncatedQuery(packet);

      // The timer that ends the wait after 400 to 500 ms is unreferenced, so an idle process can exit while the rest of the query is out.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const timer = (truncatedQuery as any).timer as NodeJS.Timeout;
      assert.equal(timer.hasRef(), false);

      clearTimeout(timer);
    });

    it("re-unrefs the timer after a follow-up truncated packet", () => {
      const packet0 = new DNSPacket({
        type: PacketType.QUERY,
        questions: [new Question("test.local", QType.A)],
        answers: [answerA1()],
      });
      packet0.flags.truncation = true;

      const packet1 = new DNSPacket({
        type: PacketType.QUERY,
        questions: [],
        answers: [answerA2()],
      });
      packet1.flags.truncation = true;

      const truncatedQuery = new TruncatedQuery(packet0);
      // appendDNSPacket calls resetTimer() which creates a fresh timer; it too
      // must be unref'd so a stalled multi-packet handshake never holds the
      // event loop open.
      truncatedQuery.appendDNSPacket(packet1);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const timer = (truncatedQuery as any).timer as NodeJS.Timeout;
      assert.equal(timer.hasRef(), false);

      clearTimeout(timer);
    });
  });

  it("should assemble truncated queries", async () => {
    const packet0 = new DNSPacket({
      type: PacketType.QUERY,
      questions: [new Question("test.local", QType.A)],
      answers: [
        answerA1(),
        answerA2(),
      ],
    });
    packet0.flags.truncation = true;

    const packet1 = new DNSPacket({
      type: PacketType.QUERY,
      questions: [],
      answers: [
        answerA2(),
        answerA3(),
      ],
    });
    packet1.flags.truncation = true;

    const packet2 = new DNSPacket({
      type: PacketType.QUERY,
      questions: [],
      answers: [
        answerA4(),
        answerA5(),
      ],
    });

    const query = new TruncatedQuery(packet0);
    query.on(TruncatedQueryEvent.TIMEOUT, () => {
      assert.fail(new Error("Truncated Query timed when waiting for second packet"));
    });

    await PromiseTimeout(60).then(async () => {
      const result = query.appendDNSPacket(packet1);
      assert.equal(result, TruncatedQueryResult.AGAIN_TRUNCATED);
      assert.equal(query.getArrivedPacketCount(), 2);

      await PromiseTimeout(60);
      const result_2 = query.appendDNSPacket(packet2);
      assert.equal(result_2, TruncatedQueryResult.FINISHED);
      assert.equal(query.getArrivedPacketCount(), 3);
      const packet_1 = query.getPacket();
      assert.equal(packet_1.questions.size, 1);
      assert.equal(packet_1.answers.size, 5);
      assert.equal(packet_1.additionals.size, 0);
      assert.equal(packet_1.authorities.size, 0);
      assert.equal(packet_1.answers.has(answerA1().asString()), true);
      assert.equal(packet_1.answers.has(answerA2().asString()), true);
      assert.equal(packet_1.answers.has(answerA3().asString()), true);
      assert.equal(packet_1.answers.has(answerA4().asString()), true);
      assert.equal(packet_1.answers.has(answerA5().asString()), true);
    });
  });
});
