import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { format } from "node:util";
import createDebug from "debug";
import type { AddressInfo } from "net";
import { DNSLabelCoder } from "./DNSLabelCoder.ts";
import type { OptionalDecodedData, RClass } from "./DNSPacket.ts";
import { RType } from "./DNSPacket.ts";
import { AAAARecord } from "./records/AAAARecord.ts";
import { ARecord } from "./records/ARecord.ts";
import { CNAMERecord } from "./records/CNAMERecord.ts";
import { NSECRecord } from "./records/NSECRecord.ts";
import type { OPTOption } from "./records/OPTRecord.ts";
import { OPTRecord } from "./records/OPTRecord.ts";
import { PTRRecord } from "./records/PTRRecord.ts";
import { SRVRecord } from "./records/SRVRecord.ts";
import { TXTRecord } from "./records/TXTRecord.ts";
import { ResourceRecord } from "./ResourceRecord.ts";
import { runRecordEncodingTest } from "./round-trip.helpers.ts";
import { rrComparator } from "../util/tiebreaking.ts";

// The bytes one record encodes to on its own, as hex.
function encodedHex(record: ResourceRecord): string {
  const coder = new DNSLabelCoder();
  const buffer = Buffer.alloc(record.getEncodingLength(coder));

  coder.initBuf(buffer);
  record.encode(coder, buffer, 0);
  return buffer.toString("hex");
}

describe("ResourceRecord", () => {
  it("should encode AAAA", () => {
    runRecordEncodingTest(new AAAARecord("test.local.", "::1"));
    runRecordEncodingTest(new AAAARecord("sub.test.local.", "fe80::14b0:44f7:b2ae:18e5"));
  });

  it("should encode A", () => {
    runRecordEncodingTest(new ARecord("test.local.", "192.168.178.1"));
    runRecordEncodingTest(new ARecord("sub.test.local.", "192.168.0.1"));
  });

  it("should encode IPv4-mapped IPv6 addresses in AAAA records", () => {
    runRecordEncodingTest(new AAAARecord("v4mapped.local.", "::ffff:192.168.178.1"));
    runRecordEncodingTest(new AAAARecord("sub.v4mapped.local.", "::ffff:192.168.0.1"));
  });

  it("should encode CNAME", () => {
    runRecordEncodingTest(new CNAMERecord("test.local.", "test2.local."));
    runRecordEncodingTest(new CNAMERecord("sub.test.local.", "test2.local."));
  });

  it("should encode NSEC", () => {
    runRecordEncodingTest(new NSECRecord("test.local.", "test.local.", [RType.TXT, RType.SRV, RType.A], 120));
    runRecordEncodingTest(new NSECRecord("sub.test.local.", "sub.test.local.", [RType.CNAME, RType.AAAA], 120));
  });

  it("should encode OPT", () => {
    const options: OPTOption[] = [{ code: 1337, data: Buffer.from("hello world")}, { code: 123, data: Buffer.from("456")}];

    runRecordEncodingTest(new OPTRecord(1472));
    runRecordEncodingTest(new OPTRecord(1472, options));
    runRecordEncodingTest(new OPTRecord(1472, [], 13, { dnsSecOK: true }));
    runRecordEncodingTest(new OPTRecord(1472, options, 13, { dnsSecOK: true }, 1));
  });

  it("should encode an OPT record's rdata alone through getRawData, its fields in the header, and round-trip both", () => {
    const record = new OPTRecord(1440, [{ code: 1337, data: Buffer.from("hi") }], 1, { dnsSecOK: true, zero: 3 }, 2);

    assert.equal(record.getRawData().toString("hex"), "053900026869");
    runRecordEncodingTest(record);
  });

  // RFC 6891 6.1.3 packs the extended rcode, the version, the DO bit and the 15-bit Z into the TTL, so the high bit of each octet lands in the header.
  it("should write an OPT record with every high bit set to the bytes RFC 6891 6.1.2 lays out", () => {
    const record = new OPTRecord(1472, [], 0xff, { dnsSecOK: true, zero: 0x1234 }, 0x80);

    // The root name, the type 41, the payload size as the class, the TTL holding 0xff, 0x80 and DO with Z, and an empty rdata.
    assert.equal(encodedHex(record), "00002905c0ff8092340000");
    runRecordEncodingTest(record);
  });

  // Z takes the 15 bits after the DO bit, so a Z of 0xffff is stored and written as 0x7fff. With DO clear the bit Z loses is the one DO would set, so the
  // wire bytes show the mask as the stored flags do.
  it("should store and write an OPT record's Z of 0xffff as its 15 bits", () => {
    const record = new OPTRecord(1472, [], 0, { zero: 0xffff });

    assert.equal(record.flags.zero, 0x7fff);
    assert.equal(encodedHex(record), "00002905c000007fff0000");
    runRecordEncodingTest(record);
  });

  // The type and the data are the same throughout, so the name and the class alone tell the records apart.
  it("should hold records about equal whose names differ in letter case alone, and none of another name or of another class", () => {
    // The class CHAOS of RFC 1035 3.2.4, in which ciao sends nothing.
    const chaos: number = 3;
    const record = new ARecord("host.local.", "192.0.2.5", true);

    assert.equal(record.aboutEqual(new ARecord("HOST.local.", "192.0.2.5", true)), true);
    assert.equal(record.aboutEqual(new ARecord("other.local.", "192.0.2.5", true)), false);
    assert.equal(record.aboutEqual(new ARecord({ ...record, class: chaos as RClass }, "192.0.2.5")), false);
  });

  it("should build its key once, however often it is asked for", () => {
    const record = new ARecord("Kitchen.local.", "192.0.2.5");
    const data = mock.method(record, "dataAsString");

    assert.deepEqual([ record.asString(), record.asString() ], Array(2).fill("RR Kitchen.local. 1 1 192.0.2.5"));
    assert.equal(data.mock.callCount(), 1);
  });

  describe("the equality of OPT records", () => {
    interface OPTFields {
      code?: number;
      data?: string;
      dnsSecOK?: boolean;
      ednsVersion?: number;
      extendedRCode?: number;
      udpPayloadSize?: number;
      zero?: number;
    }

    // An OPT record holding one option, built with buffers and flags of its own. Each field a case does not name takes the value given here.
    function optRecord({ code = 1337, data = "abc", dnsSecOK = true, ednsVersion = 1, extendedRCode = 2, udpPayloadSize = 1472, zero = 3 }: OPTFields = {}): OPTRecord {
      return new OPTRecord(udpPayloadSize, [{ code, data: Buffer.from(data) }], extendedRCode, { dnsSecOK, zero }, ednsVersion);
    }

    it("should hold for records whose fields are all the same", () => {
      assert.equal(optRecord().dataEquals(optRecord()), true);
    });

    // dataEquals() is called itself, because aboutEqual() compares the class first, which is the payload size on an OPT record.
    for (const [ label, fields ] of [
      ["payload size", { udpPayloadSize: 1440 }],
      ["extended rcode", { extendedRCode: 13 }],
      ["version", { ednsVersion: 2 }],
      ["option's code", { code: 1338 }],
      ["option's data", { data: "abd" }],
      ["DO bit", { dnsSecOK: false }],
      ["Z", { zero: 4 }],
    ] satisfies [string, OPTFields][]) {
      it(`should not hold for records that differ in their ${label} alone`, () => {
        assert.equal(optRecord().dataEquals(optRecord(fields)), false);
        assert.equal(optRecord(fields).dataEquals(optRecord()), false);
      });
    }

    for (const [ label, first, second ] of [
      ["one more option", ["a"], [ "a", "b" ]],
      ["another option after the first", [ "a", "b" ], [ "a", "c" ]],
    ] satisfies [string, string[], string[]][]) {
      it(`should not hold for records with ${label}`, () => {
        const record = (data: string[]) => new OPTRecord(1472, data.map(text => ({ code: 1337, data: Buffer.from(text) })));

        assert.equal(record(first).dataEquals(record(second)), false);
        assert.equal(record(second).dataEquals(record(first)), false);
      });
    }
  });

  describe("the equality of TXT records", () => {
    const record = (...strings: string[]) => new TXTRecord("test.local.", strings.map(text => Buffer.from(text)));

    for (const [ label, first, second ] of [
      ["one more string", record("a=1"), record("a=1", "b=1")],
      ["another string after the first", record("a=1", "b=1"), record("a=1", "b=2")],
    ] satisfies [string, TXTRecord, TXTRecord][]) {
      it(`should not hold for records with ${label}`, () => {
        assert.equal(first.dataEquals(second), false);
        assert.equal(second.dataEquals(first), false);
      });
    }
  });

  it("should encode PTR", () => {
    runRecordEncodingTest(new PTRRecord("test.local.", "test2.local."));
    runRecordEncodingTest(new PTRRecord("sub.test.local.", "test2.local."));
  });

  it("should encode SRV", () => {
    const unicastSRV = new SRVRecord("My Great Service._hap._tcp.local.", "test.local.", 8080);
    runRecordEncodingTest(unicastSRV, true);

    runRecordEncodingTest(new SRVRecord("My Great Service._hap._tcp.local.", "test.local.", 8080));
    runRecordEncodingTest(new SRVRecord("My Great Service2._hap._tcp.local.", "test2.local", 8081));
    runRecordEncodingTest(new SRVRecord("My Great Service._hap._tcp.local.", "test.local.", 8080, true, 120, 10, 20));
  });

  // The priority and the weight are data of the record as its port is, and stand ahead of it on the wire (RFC 2782).
  for (const [ label, first, second ] of [
    ["priority", new SRVRecord("a.local.", "b.local.", 4711, true, 120, 1), new SRVRecord("a.local.", "b.local.", 4711, true)],
    ["weight", new SRVRecord("a.local.", "b.local.", 4711, true, 120, 0, 1), new SRVRecord("a.local.", "b.local.", 4711, true)],
    ["priority and a higher port", new SRVRecord("a.local.", "b.local.", 1, true, 120, 1), new SRVRecord("a.local.", "b.local.", 4711, true)],
    ["priority and a higher weight", new SRVRecord("a.local.", "b.local.", 4711, true, 120, 1, 0), new SRVRecord("a.local.", "b.local.", 4711, true, 120, 0, 1)],
  ] satisfies [string, SRVRecord, SRVRecord][]) {
    it("should tell an SRV record from one with a lower " + label + ", and hold it for the later one", () => {
      assert.deepEqual([ first.dataEquals(second), rrComparator(first, second), rrComparator(second, first) ], [ false, 1, -1 ]);
    });
  }

  it("should encode TXT", () => {
    runRecordEncodingTest(new TXTRecord("test.local.", []));
    runRecordEncodingTest(new TXTRecord("test.local.", [Buffer.from("key=value")]));
    runRecordEncodingTest(new TXTRecord("test.local.", [Buffer.from("key=value"), Buffer.from("key2=value2")]));
  });

  // A record built by name keeps the TTL it is given, zero among them, and takes its type's default only when given none.
  const builtByName: [string, (ttl?: number) => ResourceRecord, number][] = [
    ["A", ttl => new ARecord("host.local.", "192.0.2.1", true, ttl), ARecord.DEFAULT_TTL],
    ["AAAA", ttl => new AAAARecord("host.local.", "fe80::1", true, ttl), AAAARecord.DEFAULT_TTL],
    ["SRV", ttl => new SRVRecord("Test._hap._tcp.local.", "host.local.", 4711, true, ttl), SRVRecord.RR_DEFAULT_TTL_SHORT],
    ["NSEC", ttl => new NSECRecord("host.local.", "host.local.", [RType.A], ttl, true), NSECRecord.RR_DEFAULT_TTL_SHORT],
  ];

  for (const [ label, build, defaultTTL ] of builtByName) {
    it(`should keep a TTL of zero on an ${label} record built by name, and the default with none`, () => {
      assert.equal(build(0).ttl, 0);
      assert.equal(build().ttl, defaultTTL);
    });
  }

  /* A received record is read to the end its RDLENGTH declares, so one whose decoder reads short or long is dropped, and the record after it decodes from
   * where the packet places it. One whose decoder refuses its data is dropped the same way and costs its packet nothing beside, as RFC 6762 6.1 asks for an
   * NSEC record that cannot be read. Each packet holds the record under test for host.local., then an A record whose name is a compression pointer to that
   * name at offset 0, so the second record keeps its name only when its decode starts at its own first byte.
   */
  describe("a received record whose decoder reads a length other than its RDLENGTH, or refuses its data", () => {
    const context: AddressInfo = { address: "192.0.2.9", family: "IPv4", port: 5353 };
    const hostLocal = [ 4, ...Buffer.from("host"), 5, ...Buffer.from("local"), 0 ];
    // The fields after a record's name: its type, the class IN, a TTL of 120 seconds and its RDLENGTH.
    const fields = (type: RType, rDataLength: number): number[] => [ 0, type, 0, 1, 0, 0, 0, 120, 0, rDataLength ];
    const pointedARecord = [ 0xc0, 0x00, ...fields(RType.A, 4), 192, 0, 2, 2 ];

    function decodePacket(first: number[]): { first: OptionalDecodedData<ResourceRecord>; second: OptionalDecodedData<ResourceRecord> } {
      const buffer = Buffer.from([ ...first, ...pointedARecord ]);
      const coder = new DNSLabelCoder();
      coder.initBuf(buffer);

      const firstRecord = ResourceRecord.decode(context, coder, buffer, 0);
      return { first: firstRecord, second: ResourceRecord.decode(context, coder, buffer, firstRecord.readBytes) };
    }

    for (const [ label, first ] of [
      ["an A record whose RDLENGTH runs a byte past its address", [ ...hostLocal, ...fields(RType.A, 5), 192, 0, 2, 1, 0 ]],
      ["a PTR record whose name runs past its RDLENGTH into the next record's pointer", [ ...hostLocal, ...fields(RType.PTR, 2), 1, ...Buffer.from("x") ]],
      ["an NSEC record whose next name runs past its data", [ ...hostLocal, ...fields(RType.NSEC, 3), 5, ...Buffer.from("ab") ]],
      ["a PTR record whose name holds a label type RFC 1035 reserves", [ ...hostLocal, ...fields(RType.PTR, 2), 0x80, 0x01 ]],
    ] satisfies [string, number[]][]) {
      it(`should drop ${label} and decode the record after it`, () => {
        const decoded = decodePacket(first);

        assert.deepEqual(decoded.first, { readBytes: first.length });
        assert.equal(decoded.second.readBytes, pointedARecord.length);
        assert.equal(decoded.second.data?.name, "host.local.");
        assert.equal((decoded.second.data as ARecord).ipAddress, "192.0.2.2");
      });
    }

    // Each states a longer data than the packet holds. The one string of the TXT record and the one option of the OPT record state a length that goes with it.
    for (const [ where, ...records ] of [
      [ "past",
        [ ...fields(RType.A, 40), 192, 0, 2, 1 ],
        [ ...fields(RType.TXT, 100), 99, ...Buffer.from("a=1") ],
        [ ...fields(RType.OPT, 54), 0, 1, 0, 50, 1, 2 ],
        [ ...fields(99 as RType, 30), 1, 2 ] ],
      [ "one octet past",
        [ ...fields(RType.A, 5), 192, 0, 2, 1 ],
        [ ...fields(RType.TXT, 5), 4, ...Buffer.from("a=1") ],
        [ ...fields(RType.OPT, 7), 0, 1, 0, 3, 1, 2 ],
        [ ...fields(99 as RType, 3), 1, 2 ] ],
    ] satisfies [string, ...number[][]][]) {
      it("should be refused, whatever its type, where its RDLENGTH leads " + where + " the end of the packet", () => {
        for (const record of records) {
          const buffer = Buffer.from([ ...hostLocal, ...record ]);
          const coder = new DNSLabelCoder();

          coder.initBuf(buffer);
          assert.throws(() => ResourceRecord.decode(context, coder, buffer, 0), { name: "ERR_MALFORMED_PACKET" });
        }
      });
    }

    describe("in the debug output of the decoder", () => {
      // A type of the range RFC 6895 3.1 leaves for private use, whose decoder refuses every record of it.
      const refusedType = 0xff00 as RType;
      const stack = mock.fn(() => "the stack of the refusal");

      // Decodes a record of that type with the debug output on or off, and hands back the lines it leaves there.
      function linesOf(enabled: boolean): string[] {
        const lines: string[] = [];
        const namespaces = createDebug.disable();

        mock.method(createDebug, "log", (...line: unknown[]) => lines.push(format(...line)));
        createDebug.enable(enabled ? "ciao:decoder" : "");
        ResourceRecord.typeToRecordDecoder.set(refusedType, () => {
          throw Object.defineProperty(new Error("refused"), "stack", { get: stack });
        });

        try {
          const record = Buffer.from([ ...hostLocal, 0xff, 0, 0, 1, 0, 0, 0, 120, 0, 2, 0xca, 0xfe ]);
          const coder = new DNSLabelCoder();

          coder.initBuf(record);
          assert.deepEqual(ResourceRecord.decode(context, coder, record, 0), { readBytes: record.length });
        } finally {
          ResourceRecord.typeToRecordDecoder.delete(refusedType);
          createDebug.enable(namespaces);
        }

        return lines;
      }

      afterEach(() => {
        mock.reset();
        stack.mock.resetCalls();
      });

      it("is described by its sender, its data and the stack of the error where that output is on", () => {
        const lines = linesOf(true);

        assert.equal(lines.length, 1);
        for (const part of [ "host.local. 120 from 192.0.2.9:5353", "'cafe'", "the stack of the refusal" ]) {
          assert.ok(lines[0].includes(part));
        }
      });

      it("has no stack of an error read where that output is off", () => {
        assert.deepEqual(linesOf(false), []);
        assert.equal(stack.mock.callCount(), 0);
      });
    });
  });

});
