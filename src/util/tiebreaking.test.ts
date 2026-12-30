import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { AAAARecord } from "../coder/records/AAAARecord.ts";
import { ARecord } from "../coder/records/ARecord.ts";
import { OPTRecord } from "../coder/records/OPTRecord.ts";
import { TXTRecord } from "../coder/records/TXTRecord.ts";
import { rrComparator, runTiebreaking, TiebreakingResult } from "./tiebreaking.ts";

const printerHost = new ARecord("MyPrinter.local", "169.254.99.200");
const printerOpponent = new ARecord("MyPrinter.local", "169.254.200.50");
const differentClass = new ARecord("MyPrinter.local", "169.254.200.50");
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-expect-error
// noinspection JSConstantReassignment
differentClass.class = 3;
const differentType = new AAAARecord("MyPrinter.local", "169:254:99:200:72:9015:6be6:f9e2");
const shortData = new TXTRecord("MyPrinter.local", [Buffer.from("foo=bar")]); // TXT has higher numeric value than A
const longerData = new TXTRecord("MyPrinter.local", [Buffer.from("foo=bar"), Buffer.from("foo=baz")]);

describe("tiebreaking", () => {
  describe("rrComparator", () => {

    it("should compare A records correctly", () => {
      assert.equal(rrComparator(printerHost, printerOpponent), -1);
      assert.equal(rrComparator(printerOpponent, printerHost), 1);
    });

    it("should detect tie correctly", () => {
      assert.equal(rrComparator(printerHost, printerHost), 0);
      assert.equal(rrComparator(printerOpponent, printerOpponent), 0);
    });

    it("should correctly decide on class", () => {
      assert.equal(rrComparator(printerHost, differentClass), -1);
      assert.equal(rrComparator(differentClass, printerHost), 1);
    });

    it("should correctly decide on type", () => {
      assert.equal(rrComparator(printerHost, differentType), -1);
      assert.equal(rrComparator(differentType, printerHost), 1);
    });

    it("should correctly decide on data length", () => {
      assert.equal(rrComparator(shortData, longerData), -1);
      assert.equal(rrComparator(longerData, shortData), 1);
    });

    // The opponent's authorities in a received probe are sorted with this comparator, and two OPT records with one payload size are told apart by their
    // raw rdata, the options alone.
    it("should sort two OPT authorities of one payload size by their options", () => {
      const lower = new OPTRecord(1440, [{ code: 1, data: Buffer.from("a") }]);
      const higher = new OPTRecord(1440, [{ code: 1, data: Buffer.from("b") }]);

      assert.deepEqual([ higher, lower ].sort(rrComparator), [ lower, higher ]);
    });

  });

  describe("runTiebreaking", () => {

    it("should decide on winner correctly", () => {
      assert.equal(runTiebreaking([printerHost], [printerOpponent]), TiebreakingResult.OPPONENT);
      assert.equal(runTiebreaking([printerOpponent], [printerHost]), TiebreakingResult.HOST);
    });

    it("should result in tie with same data", () => {
      const data  = [printerHost, printerOpponent, differentType, differentClass];
      assert.equal(runTiebreaking(data, data), TiebreakingResult.TIE);
    });

    it("should win with the same records but more data", () => {
      assert.equal(runTiebreaking([printerHost], [printerHost, differentType]), TiebreakingResult.OPPONENT);
      assert.equal(runTiebreaking([printerHost, differentType], [printerHost]), TiebreakingResult.HOST);
    });

    // 8.2.1: the records of each side are sorted first, whatever order a packet holds them in.
    it("should compare the records of each side in their order, however they are listed", () => {
      const sorted = [ printerHost, printerOpponent, differentType ];
      const reversed = [ differentType, printerOpponent, printerHost ];

      assert.equal(runTiebreaking(sorted, reversed), TiebreakingResult.TIE);
      assert.equal(runTiebreaking(reversed, sorted), TiebreakingResult.TIE);
    });

    it("should decide on record type when the first unequal records differ in type", () => {
      assert.equal(runTiebreaking([printerHost, printerOpponent], [printerHost, shortData]), TiebreakingResult.OPPONENT);
      assert.equal(runTiebreaking([printerHost, shortData], [printerHost, printerOpponent]), TiebreakingResult.HOST);
    });

    it("should write the data of each record once at most", () => {
      // The two sides hold the same data in records of their own, so the comparison goes on to the last record of each.
      const [ host, opponent ] = [ 0, 1 ].map(() => Array.from({ length: 12 }, (_, index) => new ARecord("MyPrinter.local", "192.0.2." + (index * 5 % 12))));
      const writes = [ ...host, ...opponent ].map(record => mock.method(record, "getRawData"));

      assert.equal(runTiebreaking(host, opponent), TiebreakingResult.TIE);
      assert.deepEqual(writes.map(write => write.mock.callCount()), Array(24).fill(1));
    });

    it("should decide without a record that cannot be written, where no comparison comes to its data", () => {
      // A string of a TXT record holds 255 octets at most, and there is no other record of its type.
      const unwritable = new TXTRecord("MyPrinter.local", [Buffer.alloc(256)]);

      assert.throws(() => unwritable.getRawData(), /can only have a length of 255 chars/);
      assert.equal(runTiebreaking([ unwritable, printerHost ], [printerOpponent]), TiebreakingResult.OPPONENT);
      assert.equal(runTiebreaking([printerOpponent], [ unwritable, printerHost ]), TiebreakingResult.HOST);
    });

  });
});
