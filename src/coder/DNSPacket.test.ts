import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { DNSProbeQueryDefinition, OpCode, PacketDefinition, PacketFlags, RCode } from "./DNSPacket.ts";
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
    })[0]);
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

    runPacketEncodingTest(new DNSPacket({
      type: PacketType.QUERY,
      questions: [
        new Question("test.local", QType.ANY, false, QClass.ANY),
      ],
      authorities: [
        new ARecord("test.local.", "192.168.178.1"),
      ],
    }));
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

  // A tiebreak compares every record of a name (RFC 6762 8.2), so a name's question and all of its records share one packet, whatever that comes to.
  describe("a probe", () => {
    const names = [ "Kitchen._hap._tcp.local.", "Kitchen.local." ];
    const probeOf = (addresses: number): DNSProbeQueryDefinition => ({
      authorities: [
        new SRVRecord(names[0], names[1], 4711), ...Array.from({ length: addresses }, (_, index) => new ARecord(names[1], "192.0.2." + (index + 1))),
      ],
      questions: names.map(name => new Question(name, QType.ANY)),
    });
    // Each packet by the names it asks for and those its records stand under.
    const layout = (packets: DNSPacket[]): string[][][] => packets.map(({ authorities, questions }) => (
      [ questions, authorities ].map(section => [...section.values()].map(({ name }) => name))
    ));

    it("goes in one packet up to the very length its names and their records take together, and in one for each name past that", () => {
      const together = new DNSPacket({ ...probeOf(2), type: PacketType.QUERY }).encode();
      const [ whole, ...others ] = DNSPacket.createDNSQueryPackets(probeOf(2), together.length);
      const split = DNSPacket.createDNSQueryPackets(probeOf(2), together.length - 1);

      assert.deepEqual([ whole.encode(), others ], [ together, [] ]);
      assert.deepEqual(layout(split), [ [ [names[0]], [names[0]] ], [ [names[1]], [ names[1], names[1] ] ] ]);
      // No known answers follow, which is what the bit says (RFC 6762 18.5).
      assert.ok(split.every(({ flags }) => !flags.truncation));
    });

    it("has a name whose records pass the payload size by themselves go with all of them in one packet", () => {
      const packets = DNSPacket.createDNSQueryPackets(probeOf(200));

      assert.deepEqual(layout(packets), [ [ [names[0]], [names[0]] ], [ [names[1]], Array(200).fill(names[1]) ] ]);
      assert.ok(packets[1].encode().length > DNSPacket.UDP_PAYLOAD_SIZE_IPV4);
    });
  });

  describe("a set of records to respond with (RFC 6762 17)", () => {
    const fqdn = "Kitchen._hap._tcp.local.";
    const ptr = new PTRRecord("_hap._tcp.local.", fqdn);
    const srv = new SRVRecord(fqdn, "Kitchen.local.", 4711, true);
    const a = new ARecord("Kitchen.local.", "192.0.2.5", true);
    const aaaa = new AAAARecord("Kitchen.local.", "2001:db8::5", true);
    const nsec = new NSECRecord(fqdn, fqdn, [ RType.TXT, RType.SRV ], 4500, true);
    // A TXT record whose data takes the number of octets given, in strings of up to 255.
    const txtOf = (octets: number): TXTRecord => new TXTRecord(fqdn,
      Array.from({ length: Math.ceil(octets / 256) }, (_, index) => Buffer.alloc(Math.min(255, octets - index * 256 - 1), "x")), true);
    // Each packet by the types of its answers and of its additionals.
    const layout = (packets: DNSPacket[]): RType[][][] => packets.map(packet =>
      [ packet.answers, packet.additionals ].map(section => [...section.values()].map(record => record.type)));
    const lengths = (packets: DNSPacket[]): number[] => packets.map(packet => packet.encode().length);

    it("goes in one packet, with the bytes of all its records together, up to the very length they take", () => {
      const records = { additionals: [nsec], answers: [ ptr, srv, txtOf(300), a, aaaa ] };
      const together = new DNSPacket({ ...records, type: PacketType.RESPONSE }).encode();
      const exactly = DNSPacket.createDNSResponsePacketsFromRRSet(records, together.length);

      assert.equal(exactly.length, 1);
      assert.deepEqual(exactly[0].encode(), together);

      // One octet less leaves no room for the additional record, and the answers stay together down to the very length they take without it.
      for (const size of [ together.length - 1, new DNSPacket({ answers: records.answers, type: PacketType.RESPONSE }).encode().length ]) {
        assert.deepEqual(layout(DNSPacket.createDNSResponsePacketsFromRRSet(records, size)), [[ [ RType.PTR, RType.SRV, RType.TXT, RType.A, RType.AAAA ], [] ]]);
      }
    });

    it("goes in several packets in the order given, none past the payload size, each filled before the next begins and none marked truncated", () => {
      // Distinct names, so little of a record is compressed away.
      const answers = Array.from({ length: 40 }, (_, index) => new PTRRecord("_hap._tcp.local.", "instance-number-" + index + "._hap._tcp.local."));
      const packets = DNSPacket.createDNSResponsePacketsFromRRSet({ answers }, 200);

      assert.ok(packets.length > 1);
      assert.deepEqual(packets.flatMap(packet => [...packet.answers.values()]), answers);
      for (const [ index, packet ] of packets.entries()) {
        assert.ok(packet.encode().length <= 200);
        assert.deepEqual(packet.flags, { authoritativeAnswer: true });

        const [next] = packets[index + 1]?.answers.values() ?? [];

        if (next) {
          assert.ok(new DNSPacket({ answers: [ ...packet.answers.values(), next ], type: PacketType.RESPONSE }).encode().length > 200);
        }
      }
    });

    it("sends a record too large for the payload size alone, the others around it in packets of their own", () => {
      const packets = DNSPacket.createDNSResponsePacketsFromRRSet({ additionals: [nsec], answers: [ ptr, srv, txtOf(3000), a, aaaa ] });

      assert.deepEqual(layout(packets), [ [ [ RType.PTR, RType.SRV ], [] ], [ [RType.TXT], [] ], [ [ RType.A, RType.AAAA ], [RType.NSEC] ] ]);
      assert.deepEqual(lengths(packets).map(length => length > 1440), [ false, true, false ]);
    });

    it("puts an additional record in the last packet with room for it, and leaves it out when none has any", () => {
      // The NSEC record fits beside the PTR and SRV records alone.
      assert.deepEqual(layout(DNSPacket.createDNSResponsePacketsFromRRSet({ additionals: [nsec], answers: [ ptr, srv, txtOf(1380) ] })),
        [ [ [ RType.PTR, RType.SRV ], [RType.NSEC] ], [ [RType.TXT], [] ] ]);
      assert.deepEqual(layout(DNSPacket.createDNSResponsePacketsFromRRSet({ additionals: [nsec], answers: [txtOf(3000)] })), [[ [RType.TXT], [] ]]);
      assert.deepEqual(layout(DNSPacket.createDNSResponsePacketsFromRRSet({ additionals: [ nsec, a ], answers: [txtOf(1360)] })), [[ [RType.TXT], [RType.A] ]]);
    });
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
    })[0];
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

    assert.equal(DNSPacket.decode(context, packet(62)).answers.size, 2); // 63 + 193 = 256 bytes, the root label's among them
    assert.throws(() => DNSPacket.decode(context, packet(63)), /maximum length/); // 257 bytes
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

    it("combines packets whose lengths add up to the payload size of 1440 octets, and none that add up to one more", () => {
      // A response of exactly the length given, held by one TXT record: 12 octets of header, 3 of name, 10 of fields, and strings with an octet each for a length.
      const packetOf = (length: number, name: string): DNSPacket => {
        const octets = length - 25;
        const txt = Array.from({ length: Math.ceil(octets / 256) }, (_, index) => Buffer.alloc(Math.min(256, octets - index * 256) - 1));

        return new DNSPacket({ answers: [new TXTRecord(name, txt)], type: PacketType.RESPONSE });
      };

      assert.deepEqual([ packetOf(720, "a.").encode().length, packetOf(721, "b.").encode().length ], [ 720, 721 ]);
      assert.equal(packetOf(720, "a.").canBeCombinedWith(packetOf(720, "b.")), true);
      assert.equal(packetOf(720, "a.").canBeCombinedWith(packetOf(721, "b.")), false);
    });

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
