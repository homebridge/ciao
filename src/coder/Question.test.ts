import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { QClass, QType } from "./DNSPacket.ts";
import { Question } from "./Question.ts";
import { runRecordEncodingTest } from "./round-trip.helpers.ts";


describe("Question", () => {
  it("should run automatic coder tests", () => {
    runRecordEncodingTest(new Question("test.local.", QType.AAAA));
    runRecordEncodingTest(new Question("asfdf._test._tcp.local.", QType.A));
    runRecordEncodingTest(new Question("asdkjd._ajsdj.local.", QType.CNAME));
    runRecordEncodingTest(new Question("testasd.local.", QType.NSEC));
    runRecordEncodingTest(new Question("testff.wsdasd.f.local.", QType.PTR));
    runRecordEncodingTest(new Question("testasd.lasd.asd.local.", QType.SRV));
    runRecordEncodingTest(new Question("test 2asdf.asdkasd.local.", QType.TXT));
    runRecordEncodingTest(new Question("testasd.local.", QType.ANY));
  });

  // RFC 6762 16: the letters "a" to "z" and "A" to "Z" compare as the same, and no other octets do.
  it("has one key whatever the letter case of its name", () => {
    const key = new Question("Kitchen._hap._tcp.local.", QType.SRV).asString();

    for (const name of [ "kitchen._hap._tcp.local.", "KITCHEN._HAP._TCP.LOCAL.", "kItchen._hAp._tcP.Local." ]) {
      assert.equal(new Question(name, QType.SRV).asString(), key);
    }
  });

  it("has another key for another type, class or name", () => {
    const questions = [
      new Question("Café.local.", QType.A),
      new Question("Café.local.", QType.AAAA),
      new Question("Café.local.", QType.A, false, QClass.ANY),
      new Question("Cafe.local.", QType.A),
      // The letter that differs is the capital of the one above, and it is past ASCII.
      new Question("CafÉ.local.", QType.A),
    ];

    assert.equal(new Set(questions.map(question => question.asString())).size, questions.length);
  });

  it("builds its key once, however often it is asked for", () => {
    const question = new Question("Kitchen.local.", QType.A);
    const lowered = mock.method(question, "getLowerCasedName");

    assert.deepEqual([ question.asString(), question.asString() ], Array(2).fill("Q kitchen.local. 1 1"));
    assert.equal(lowered.mock.callCount(), 1);
  });

});
