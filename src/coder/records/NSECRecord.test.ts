import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RType } from "../DNSPacket.ts";
import { runRecordEncodingTest } from "../round-trip.helpers.ts";
import { NSECRecord } from "./NSECRecord.ts";

describe("NSECRecord", () => {
  describe("rrtype bitmap sizing", () => {
    // Regression: ceil((type & 0xFF) / 8) underflowed by one whenever the
    // rrtype was an exact multiple of 8 — for example TXT (16) computed
    // bitMapSize = 2, but the bit for 16 lives in byte index 2, so encoding
    // wrote past the end of the bitmap buffer. The corrected formula is
    // (lowByte >> 3) + 1.
    it("sizes bitmap to fit a byte-aligned rrtype like TXT (16)", () => {
      const record = new NSECRecord("test.local.", "test.local.", [RType.TXT], 120);
      assert.equal(record.rrTypeWindows.length, 1);
      assert.equal(record.rrTypeWindows[0].bitMapSize, 3);
    });

    it("still uses 1-byte bitmap for sub-byte rrtypes", () => {
      // Type 1 (A) lives in byte 0, so a 1-byte bitmap is sufficient.
      const record = new NSECRecord("test.local.", "test.local.", [RType.A], 120);
      assert.equal(record.rrTypeWindows[0].bitMapSize, 1);
    });

    it("survives full encode/decode roundtrip for byte-aligned rrtypes", () => {
      // Without the fix, encode would throw RangeError when writing to
      // byteNum=2 of a 2-byte allocated bitmap.
      runRecordEncodingTest(
        new NSECRecord("test.local.", "test.local.", [RType.TXT], 120),
      );
    });
  });

  describe("dataEquals", () => {
    const record = (rrtypes: RType[], nextDomainName = "test.local.") => new NSECRecord("test.local.", nextDomainName, rrtypes);

    // The high byte of a type is the number of its window, so these fall into window 1, where every type RType names falls into window 0.
    const windowOneType = 0x0101 as RType;
    const otherWindowOneType = 0x0102 as RType;

    for (const [ label, first, second ] of [
      ["the same types in another order", record([ RType.A, RType.TXT, RType.AAAA ]), record([ RType.AAAA, RType.A, RType.TXT ])],
      ["the same types of two windows in another order", record([ RType.A, RType.SRV, windowOneType, otherWindowOneType ]),
        record([ otherWindowOneType, RType.SRV, windowOneType, RType.A ])],
      ["next domain names that differ in case alone", record([RType.A], "test.local."), record([RType.A], "Test.LOCAL.")],
    ] satisfies [string, NSECRecord, NSECRecord][]) {
      it(`holds for ${label}`, () => {
        assert.equal(first.dataEquals(second), true);
        assert.equal(second.dataEquals(first), true);
      });
    }

    for (const [ label, first, second ] of [
      ["one more type", record([RType.A]), record([ RType.A, RType.CNAME ])],
      ["another type under the same bitmap size", record([RType.A]), record([RType.CNAME])],
      ["one more window", record([RType.A]), record([ RType.A, windowOneType ])],
      ["one type among others that are the same, before a window that is the same", record([ RType.A, RType.CNAME, RType.TXT, windowOneType ]),
        record([ RType.A, RType.PTR, RType.TXT, windowOneType ])],
      ["types that differ in the second window alone", record([ RType.A, windowOneType ]), record([ RType.A, otherWindowOneType ])],
      ["another next domain name over the same types", record([RType.A], "test.local."), record([RType.A], "test2.local.")],
    ] satisfies [string, NSECRecord, NSECRecord][]) {
      it(`does not hold for ${label}`, () => {
        assert.equal(first.dataEquals(second), false);
        assert.equal(second.dataEquals(first), false);
      });
    }
  });
});
