import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { OpCode, PacketDefinition, PacketFlags, RCode } from "./DNSPacket.ts";
import { DNSPacket, PacketType, QClass, QType, RType, udpPayloadSizeFromEnv } from "./DNSPacket.ts";
import { Question } from "./Question.ts";
import { AAAARecord } from "./records/AAAARecord.ts";
import { ARecord } from "./records/ARecord.ts";
import { CNAMERecord } from "./records/CNAMERecord.ts";
import { NSECRecord } from "./records/NSECRecord.ts";
import { PTRRecord } from "./records/PTRRecord.ts";
import { SRVRecord } from "./records/SRVRecord.ts";
import { TXTRecord } from "./records/TXTRecord.ts";
import { runPacketEncodingTest } from "./round-trip.helpers.ts";

describe("DNSPacket", () => {
  it("should encode responses", () => {
    const aRecord = new ARecord("example.org", "192.168.0.0");
    aRecord.flushFlag = true;

    runPacketEncodingTest(DNSPacket.createDNSResponsePacketsFromRRSet({
      answers: [
        aRecord,
        new AAAARecord("example.org", "::1"),
        new CNAMERecord("eg.org", "example.org"),
        new NSECRecord("test.local", "test.local", [RType.SRV], 120),
      ],
      additionals: [
        new PTRRecord("test.pointer", "test.local"),
        new SRVRecord("super secret.service", "example.org", 80),
        new TXTRecord("my txt.local", [Buffer.from("key=value")]),
      ],
    }));
  });

  it ("should encode queries", () => {
    const question = new Question("test.local", QType.ANY, true, QClass.ANY);

    runPacketEncodingTest(DNSPacket.createDNSQueryPackets({
      questions: [
        question,
        new Question("test._hap._tcp.local", QType.PTR, false, QClass.IN),
      ],
      answers: [
        new ARecord("test.local.", "192.168.178.1"),
      ],
    })[0]);

    runPacketEncodingTest(DNSPacket.createDNSQueryPackets({
      questions: [
        new Question("test.local", QType.ANY, false, QClass.ANY),
      ],
      authorities: [
        new ARecord("test.local.", "192.168.178.1"),
      ],
    })[0]);
  });

  // Regression: the size checks inside the known-answer splitting loop measured the
  // FIRST packet instead of the packet currently being filled. Once the list had been
  // truncated once, every remaining answer failed both checks and was appended to
  // that already-full first packet, so the split produced an oversized first packet
  // plus one empty truncated packet per remaining answer.
  it("splits a known-answer list across packets without overfilling the first one", () => {
    const udpPayloadSize = 200;

    // 40 PTR records with distinct names, so nothing compresses away to nothing and
    // the list comfortably needs more than one 200 byte packet.
    const answers = Array.from({ length: 40 }, (_, i) =>
      new PTRRecord("_hap._tcp.local.", `instance-number-${i}._hap._tcp.local.`));

    const packets = DNSPacket.createDNSQueryPackets({
      questions: [ new Question("_hap._tcp.local.", QType.PTR, false, QClass.IN) ],
      answers,
    }, udpPayloadSize);

    assert.ok(packets.length > 1);

    // no packet may exceed the payload size, and none may be left empty
    for (const packet of packets) {
      assert.ok(packet.encode().length <= udpPayloadSize);
      assert.ok(packet.questions.size + packet.answers.size > 0);
    }

    // every answer must survive the split exactly once, and every packet except the
    // last must be marked truncated
    const carried = packets.reduce((total, packet) => total + packet.answers.size, 0);
    assert.equal(carried, answers.length);
    packets.slice(0, -1).forEach(packet => assert.equal(packet.flags.truncation, true));
    assert.ok(!packets[packets.length - 1].flags.truncation);
  });

  it("retains the records asked for, in order, in a packet that still encodes and decodes to them", () => {
    const packet = DNSPacket.createDNSResponsePacketsFromRRSet({
      answers: [
        new PTRRecord("_hap._tcp.local.", "Kitchen._hap._tcp.local."),
        new TXTRecord("Kitchen._hap._tcp.local.", [Buffer.from("a=1")]),
        new SRVRecord("Kitchen._hap._tcp.local.", "Kitchen.local.", 4711),
      ],
      additionals: [
        new ARecord("Kitchen.local.", "192.0.2.5"),
        new AAAARecord("Kitchen.local.", "2001:db8::5"),
        new NSECRecord("Kitchen.local.", "Kitchen.local.", [ RType.A, RType.AAAA ], 120),
      ],
    });
    // Creating the packet has read its length already, and so has this.
    const whole = packet.encode();
    const context = { address: "192.0.2.9", family: "IPv4", port: 5353 };
    const typesIn = (section: DNSPacket["answers"]) => [...section.values()].map(record => record.type);

    packet.retainRecords(() => true);
    assert.deepEqual(packet.encode(), whole);

    packet.retainRecords(record => record.type !== RType.TXT && record.type !== RType.A);

    const decoded = DNSPacket.decode(context, packet.encode());

    assert.deepEqual(typesIn(decoded.answers), [ RType.PTR, RType.SRV ]);
    assert.deepEqual(typesIn(decoded.additionals), [ RType.AAAA, RType.NSEC ]);
  });

  it("estimates the length of a packet that lost records by the ones it kept", () => {
    const kept = new PTRRecord("_hap._tcp.local.", "Kitchen._hap._tcp.local.");
    const packetOf = (...answers: PTRRecord[]) => new DNSPacket({ answers, type: PacketType.RESPONSE });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const estimatedLength = (packet: DNSPacket): number => (packet as any).getEstimatedEncodingLength();
    const packet = packetOf(kept, new PTRRecord("_hap._tcp.local.", "Pantry._hap._tcp.local."));

    // Asking for the estimate stores it in the packet.
    assert.ok(estimatedLength(packet) > estimatedLength(packetOf(kept)));

    packet.retainRecords(record => record === kept);
    assert.equal(estimatedLength(packet), estimatedLength(packetOf(kept)));
  });

  // a name over the limits makes the whole packet invalid. Dropping just the record it is in would let
  // every further record in the packet go through the same work again
  it("drops the whole packet when a record holds a name over the length limit", () => {
    const context = { address: "192.168.1.2", family: "IPv4", port: 5353 };
    const ptrRecord = (name: number[], rData: number[]) => [ ...name, 0, RType.PTR, 0, QClass.IN, 0, 0, 0, 120, 0, rData.length, ...rData ];

    // a response with two PTR records. The first one is named with a 193 byte name, which the second one
    // points to from its rdata with a label of the given length put in front of it
    const packet = (labelLength: number) => Buffer.from([
      0, 0, 0x84, 0, 0, 0, 0, 2, 0, 0, 0, 0,
      ...ptrRecord([ 63, ...Buffer.alloc(63, "a"), 63, ...Buffer.alloc(63, "b"), 63, ...Buffer.alloc(63, "c"), 0 ], [ 0xC0, 12 ]),
      ...ptrRecord([ 0xC0, 12 ], [ labelLength, ...Buffer.alloc(labelLength, "x"), 0xC0, 12 ]),
    ]);

    assert.equal(DNSPacket.decode(context, packet(61)).answers.size, 2); // 62 + 193 = 255 bytes
    assert.throws(() => DNSPacket.decode(context, packet(62)), /maximum length/); // 256 bytes
  });

  describe("canBeCombinedWith", () => {
    // Every flag has its key here, so a flag added to PacketFlags does not compile until it is listed, which gives it its case below.
    const everyFlag: Record<keyof PacketFlags, true> = {
      authenticData: true,
      authoritativeAnswer: true,
      checkingDisabled: true,
      recursionAvailable: true,
      recursionDesired: true,
      truncation: true,
      zero: true,
    };

    for (const flag of Object.keys(everyFlag)) {
      it(`combines queries that both set ${flag}, and never one that sets it with one that does not`, () => {
        const plain = new DNSPacket({ type: PacketType.QUERY });
        const flagged = new DNSPacket({ flags: { [flag]: true }, type: PacketType.QUERY });

        assert.equal(plain.canBeCombinedWith(flagged), false);
        assert.equal(flagged.canBeCombinedWith(plain), false);
        assert.equal(flagged.canBeCombinedWith(new DNSPacket({ flags: { [flag]: true }, type: PacketType.QUERY })), true);
      });
    }

    // The two packets of a case differ in the named field alone. The constructor sets the authoritative answer flag on every response, so the query a response
    // is weighed against sets it as well.
    for (const [ label, first, second ] of [
      ["id", { type: PacketType.QUERY }, { id: 1, type: PacketType.QUERY }],
      ["type", { flags: { authoritativeAnswer: true }, type: PacketType.QUERY }, { type: PacketType.RESPONSE }],
      ["opcode", { type: PacketType.QUERY }, { opcode: 5 as OpCode, type: PacketType.QUERY }],
      ["rcode", { type: PacketType.QUERY }, { rCode: 3 as RCode, type: PacketType.QUERY }],
    ] satisfies [string, PacketDefinition, PacketDefinition][]) {
      it(`never combines packets that differ in their ${label} alone`, () => {
        const packet = new DNSPacket(first);
        const other = new DNSPacket(second);

        assert.deepEqual(other.flags, packet.flags);
        assert.equal(packet.canBeCombinedWith(other), false);
        assert.equal(other.canBeCombinedWith(packet), false);
        assert.equal(packet.canBeCombinedWith(new DNSPacket(first)), true);
      });
    }
  });
});

describe("udpPayloadSizeFromEnv", () => {
  afterEach(() => {
    mock.reset();
  });

  it("should use the default of 1440 bytes when CIAO_UPS is not set or empty", () => {
    assert.equal(udpPayloadSizeFromEnv(undefined), 1440);
    assert.equal(udpPayloadSizeFromEnv(""), 1440);
  });

  it("should use the number of bytes CIAO_UPS gives", () => {
    assert.equal(udpPayloadSizeFromEnv("1232"), 1232);
  });

  for (const value of [ "abc", "0", "-5" ]) {
    it(`should refuse CIAO_UPS=${value} with a warning and use the default`, () => {
      const warn = mock.method(console, "warn", () => { /* swallow */ });

      assert.equal(udpPayloadSizeFromEnv(value), 1440);
      assert.equal(warn.mock.calls[0].arguments.length, 1);
      assert.ok(warn.mock.calls[0].arguments[0].includes("Ignoring CIAO_UPS='" + value + "'"));
    });
  }
});
