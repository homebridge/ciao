import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DNSLabelCoder } from "../DNSLabelCoder.ts";
import { DNSPacket, RType } from "../DNSPacket.ts";
import { ResourceRecord } from "../ResourceRecord.ts";
import { runRecordEncodingTest } from "../round-trip.helpers.ts";
import { NSECRecord } from "./NSECRecord.ts";

describe("NSECRecord", () => {
  describe("rrtype bitmap sizing", () => {
    // The bit of type 16 is the first of the octet with index 2, so the bitmap takes three octets.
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
      // The octet that holds the bit is the last of the bitmap, so one of a smaller size has no place to write it to.
      runRecordEncodingTest(
        new NSECRecord("test.local.", "test.local.", [RType.TXT], 120),
      );
    });
  });

  // The high octet of a type is the number of its window and the low one its bit there (RFC 4034 4.1.2).
  it("writes the types of two windows with the number of each ahead of them", () => {
    const record = new NSECRecord("a.", "a.", [ RType.A, 0x0102 as RType ]);

    assert.equal(record.getRawData().toString("hex"), "016100" + "000140" + "010120");
  });

  // RFC 6762 6.1 has the field hold the record's own name, whatever else it holds ignored, and the rest of the record read as usual.
  describe("the next domain name of a received record", () => {
    const ownName = [ 7, ...Buffer.from("Kitchen"), 5, ...Buffer.from("local"), 0 ];

    for (const [ label, field ] of [
      ["the record's own name in full", ownName],
      ["a pointer to the record's own name", [ 0xc0, 0 ]],
      ["a pointer to a place past the packet, as a forwarder that rewrites none leaves", [ 0xc1, 0xff ]],
      ["labels ahead of a pointer into the record's own fields", [ 1, 0x58, 0xc0, 20 ]],
      ["another name", [ 6, ...Buffer.from("Pantry"), 0 ]],
      ["a name past the limit of a DNS name", [ ...Array(5).fill([ 63, ...Buffer.alloc(63, "a") ]).flat(), 0 ]],
    ] satisfies [string, number[]][]) {
      it(`is read as its own name where the field holds ${label}`, () => {
        const bitmap = [ 0, 1, 0x40 ];
        const octets = field.length + bitmap.length;
        const buffer = Buffer.from([ ...ownName, 0, RType.NSEC, 0x80, 1, 0, 0, 0, 120, octets >> 8, octets & 0xff, ...field, ...bitmap ]);
        const coder = new DNSLabelCoder();

        coder.initBuf(buffer);

        const { data, readBytes } = ResourceRecord.decode({ address: "192.0.2.9", family: "IPv4", port: 5353 }, coder, buffer, 0);

        assert.deepEqual([ data, readBytes ], [ new NSECRecord("Kitchen.local.", "Kitchen.local.", [RType.A], 120, true), buffer.length ]);
      });
    }
  });

  // RFC 6762 6.1 has every host read a single window with the number 0 and a bitmap of 1 to 32 octets, and lets it ignore a record of any other form.
  describe("the types of a received record", () => {
    // The answers of a response that holds an NSEC record with the windows given, behind a next name that is its own, and then an A record of the same name.
    function answersWith(windows: number[]): string[] {
      const nsec = [ 1, 0x61, 0, 0, RType.NSEC, 0x80, 1, 0, 0, 0, 120, 0, 2 + windows.length, 0xc0, 12, ...windows ];
      const address = [ 0xc0, 12, 0, RType.A, 0x80, 1, 0, 0, 0, 120, 0, 4, 192, 0, 2, 5 ];
      const packet = DNSPacket.decode({ address: "192.0.2.9", family: "IPv4", port: 5353 }, Buffer.from([ 0, 0, 0x84, 0, 0, 0, 0, 2, 0, 0, 0, 0, ...nsec, ...address ]));

      return [...packet.answers.values()].map(record => record.type + " " + record.dataAsString());
    }

    // A bitmap whose first octet lists the type A and whose others list none.
    const bitmapOf = (octets: number): number[] => [ 0x40, ...Array(octets - 1).fill(0) ];

    for (const [ label, windows ] of [
      ["another number than 0", [ 1, 1, ...bitmapOf(1) ]],
      ["a bitmap of no octet", [ 0, 0 ]],
      ["a bitmap of 33 octets", [ 0, 33, ...bitmapOf(33) ]],
      ["fewer octets than it states", [ 0, 2, ...bitmapOf(1) ]],
      ["another window behind it", [ 0, 1, ...bitmapOf(1), 1, 1, ...bitmapOf(1) ]],
    ] satisfies [string, number[]][]) {
      it(`passes over a record whose window has ${label}, and reads the one after it`, () => {
        assert.deepEqual(answersWith(windows), ["1 192.0.2.5"]);
      });
    }

    it("passes over a record that holds no window, and reads the one after it", () => {
      assert.deepEqual(answersWith([]), ["1 192.0.2.5"]);
    });

    it("reads a record whose window holds a bitmap of 32 octets", () => {
      assert.deepEqual(answersWith([ 0, 32, ...bitmapOf(32) ]), [ "47 a. [1]", "1 192.0.2.5" ]);
    });

    it("reads a type from the last bit of a bitmap of 32 octets", () => {
      assert.deepEqual(answersWith([ 0, 32, ...Array(31).fill(0), 1 ]), [ "47 a. [255]", "1 192.0.2.5" ]);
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
