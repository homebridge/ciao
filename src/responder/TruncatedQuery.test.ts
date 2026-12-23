import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { DNSPacket, QType } from "../coder/DNSPacket.ts";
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
    const packet = DNSPacket.createDNSQueryPacket({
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
    // The Responder deletes a truncated query by its endpoint on TIMEOUT, so a timeout firing after ABORT deleted the query that endpoint had started since.
    it("fires no timeout after the query was aborted", () => {
      const clock = new FakeClock();
      const truncatedPacket = (): DNSPacket => {
        const packet = DNSPacket.createDNSQueryPacket({ questions: [new Question("test.local", QType.A)], answers: [answerA1()] });

        packet.flags.truncation = true;
        return packet;
      };
      const truncatedQuery = new TruncatedQuery(truncatedPacket());
      const timeout = mock.fn();
      let result: TruncatedQueryResult = TruncatedQueryResult.AGAIN_TRUNCATED;

      truncatedQuery.on(TruncatedQueryEvent.TIMEOUT, timeout);

      // A truncated packet every 300 ms keeps the query waiting, until the first packet is more than 5 seconds old.
      for (let i = 0; i < 20 && result === TruncatedQueryResult.AGAIN_TRUNCATED; i++) {
        clock.advance(300);
        result = truncatedQuery.appendDNSPacket(truncatedPacket());
      }

      assert.equal(result, TruncatedQueryResult.ABORT);

      clock.advance(1000);
      assert.equal(timeout.mock.callCount(), 0);
      assert.equal(clock.timerCount, 0);
    });

    it("does not pin the event loop on the finalisation timer", () => {
      const packet = DNSPacket.createDNSQueryPacket({
        questions: [new Question("test.local", QType.A)],
        answers: [answerA1()],
      });
      packet.flags.truncation = true;

      const truncatedQuery = new TruncatedQuery(packet);

      // The 400-500ms finalisation timer is created with setTimeout — it must be
      // unref'd so an idle process is allowed to exit while the handshake stalls.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const timer = (truncatedQuery as any).timer as NodeJS.Timeout;
      assert.equal(timer.hasRef(), false);

      clearTimeout(timer);
    });

    it("re-unrefs the timer after a follow-up truncated packet", () => {
      const packet0 = DNSPacket.createDNSQueryPacket({
        questions: [new Question("test.local", QType.A)],
        answers: [answerA1()],
      });
      packet0.flags.truncation = true;

      const packet1 = DNSPacket.createDNSQueryPacket({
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
    const packet0 = DNSPacket.createDNSQueryPacket({
      questions: [new Question("test.local", QType.A)],
      answers: [
        answerA1(),
        answerA2(),
      ],
    });
    packet0.flags.truncation = true;

    const packet1 = DNSPacket.createDNSQueryPacket({
      questions: [],
      answers: [
        answerA2(),
        answerA3(),
      ],
    });
    packet1.flags.truncation = true;

    const packet2 = DNSPacket.createDNSQueryPacket({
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
