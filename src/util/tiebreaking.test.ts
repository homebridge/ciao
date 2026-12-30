import assert from "node:assert/strict";
import { describe, it } from "node:test";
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

  });
});
