import { describe, it } from "node:test";
import { QType } from "./DNSPacket.ts";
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

});
