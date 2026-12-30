import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { format } from "node:util";
import createDebug from "debug";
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

    runPacketEncodingTest(new DNSPacket({
      type: PacketType.QUERY,
      questions: [
        question,
        new Question("test._hap._tcp.local", QType.PTR, false, QClass.IN),
      ],
      answers: [
        new ARecord("test.local.", "192.168.178.1"),
      ],
    }));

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

  // A querier that asks for a unicast answer takes a multicast one as well (RFC 6762 5.4), so the multicast answer serves every asking.
  describe("a question that is asked twice", () => {
    const asked = (unicast: boolean, name = "Kitchen._hap._tcp.local."): Question => new Question(name, QType.SRV, unicast);
    const held = (packet: DNSPacket): [ name: string, unicast: boolean ][] =>
      [...packet.questions.values()].map(({ name, unicastResponseFlag }) => [ name, unicastResponseFlag ]);
    // The unicast-response bit of each of two askings, and the bit of the question they come to.
    const askings = [ [ true, false, false ], [ false, true, false ], [ false, false, false ], [ true, true, true ] ];

    it("holds a question once, for a unicast answer only where every asking of it wants one", () => {
      for (const [ first, second, unicast ] of askings) {
        for (const again of [ "Kitchen._hap._tcp.local.", "KITCHEN._hap._tcp.local." ]) {
          const inTwo = new DNSPacket({ type: PacketType.QUERY });

          assert.equal(inTwo.addQuestions(asked(first)), true);
          assert.equal(inTwo.addQuestions(asked(second, again)), false);

          for (const packet of [ inTwo, new DNSPacket({ questions: [ asked(first), asked(second, again) ], type: PacketType.QUERY }) ]) {
            assert.deepEqual(held(packet), [[ "Kitchen._hap._tcp.local.", unicast ]]);
          }
        }
      }
    });

    it("holds a question of two joined packets once, for a unicast answer only where both want one", () => {
      for (const [ first, second, unicast ] of askings) {
        const packet = new DNSPacket({ questions: [asked(first)], type: PacketType.QUERY });

        packet.combineWith(new DNSPacket({ questions: [asked(second, "KITCHEN._hap._tcp.local.")], type: PacketType.QUERY }));
        assert.deepEqual(held(packet), [[ "Kitchen._hap._tcp.local.", unicast ]]);
      }
    });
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

  // A name over the limits ends the reading of its packet. Were it to cost just the record it is in, every further record could have the same name read again.
  it("reads a response up to a record that holds a name over the length limit, and refuses a query that holds one", () => {
    const context = { address: "192.168.1.2", family: "IPv4", port: 5353 };
    const ptrRecord = (name: number[], rData: number[]) => [ ...name, 0, RType.PTR, 0, QClass.IN, 0, 0, 0, 120, 0, rData.length, ...rData ];

    // A packet with two PTR records. The first one is named with a 193 byte name, which the second one points to from its rdata with a label of the given length put in
    // front of it.
    const packet = (flags: number, labelLength: number) => Buffer.from([
      0, 0, flags, 0, 0, 0, 0, 2, 0, 0, 0, 0,
      ...ptrRecord([ 63, ...Buffer.alloc(63, "a"), 63, ...Buffer.alloc(63, "b"), 63, ...Buffer.alloc(63, "c"), 0 ], [ 0xC0, 12 ]),
      ...ptrRecord([ 0xC0, 12 ], [ labelLength, ...Buffer.alloc(labelLength, "x"), 0xC0, 12 ]),
    ]);

    // The second name comes to 63 + 193 = 256 bytes, the root label's among them, and with a longer label to 257.
    for (const flags of [ 0x84, 0 ]) {
      assert.equal(DNSPacket.decode(context, packet(flags, 62)).answers.size, 2);
    }
    assert.deepEqual([...DNSPacket.decode(context, packet(0x84, 63)).answers.values()].map(record => record.name.length), [192]);
    assert.throws(() => DNSPacket.decode(context, packet(0, 63)), /maximum length/);
  });

  describe("a received packet with a part that cannot be read", () => {
    const context = { address: "192.0.2.9", family: "IPv4", port: 5353 };
    // The fields of a record behind its name, with the length of its data as it is and as the record states it.
    const fields = (type: RType, data: number[], stated = data.length): number[] => [ 0, type, 0x80, 1, 0, 0, 0, 120, stated >> 8, stated & 0xff, ...data ];
    // An address record under a name of one letter, by which the rows tell the records of a packet.
    const address = (name: string): number[] => [ 1, name.charCodeAt(0), 0, ...fields(RType.A, [ 192, 0, 2, 1 ]) ];
    const question = (name: number[]): number[] => [ ...name, 0, QType.PTR, 0, QClass.IN ];
    // A packet of the type given, with the count of each section as it is stated.
    const packetOf = (type: PacketType, counts: number[], octets: number[]): Buffer =>
      Buffer.from([ 0, 0, type << 7, 0, ...counts.flatMap(count => [ 0, count ]), ...octets ]);
    const recordsIn = ({ additionals, answers, authorities }: DNSPacket): string[][] =>
      [ answers, authorities, additionals ].map(section => [...section.values()].map(record => record.name));
    const pastTheLimit = [ ...Array(5).fill([ 63, ...Buffer.alloc(63, "a") ]).flat(), 0 ];

    // A bad record stands in each section in turn, behind one that reads. Where it does not end the packet, one that reads follows it there and in each later section.
    const packetsWith = (type: PacketType, bad: number[], ends: boolean): Buffer[] => [ 0, 1, 2 ].map(section => {
      const counts = [ 0, 1, 1, 1 ].map((count, index) => index === section + 1 ? 3 : count);
      const upTo = [ "a", "b", "c" ].slice(0, section + 1).flatMap(address);
      const behind = [ "x", "y", "z" ].slice(section).flatMap(address);

      return packetOf(type, counts, [ ...upTo, ...bad, ...(ends ? [] : behind) ]);
    });
    const badRecords: [ label: string, octets: number[], ends: boolean ][] = [
      [ "an owner name of a reserved label type", [ 0x40, ...fields(RType.A, [ 192, 0, 2, 1 ]) ], false ],
      [ "an owner name that points ahead", [ 0xff, 0xff, ...fields(RType.A, [ 192, 0, 2, 1 ]) ], false ],
      [ "data that runs past the end of the packet", [ 0, ...fields(RType.A, [ 192, 0, 2, 1 ], 400) ], true ],
      // Its one string states a length that goes with the length of the data, and both lead past the end.
      [ "a string that runs past the end of the packet", [ 0, ...fields(RType.TXT, [ 99, ...Buffer.from("a=1") ], 100) ], true ],
    ];

    for (const [ label, bad, ends ] of badRecords) {
      it(`gives the records of a response ahead of one with ${label}`, () => {
        assert.deepEqual(packetsWith(PacketType.RESPONSE, bad, ends).map(packet => recordsIn(DNSPacket.decode(context, packet))), [
          [ ["a."], [], [] ], [ ["a."], ["b."], [] ], [ ["a."], ["b."], ["c."] ],
        ]);
      });
    }

    // Each packet holds a record in each section but the last, which holds two, and states the count given for that one.
    const addresses = [ "a", "b", "c", "d" ].flatMap(address);
    const otherwiseLong: [ label: string, additionals: number, octets: number[], held: string[] ][] = [
      [ "a record fewer than it states", 3, addresses, [ "c.", "d." ] ],
      [ "a record more than it states", 1, addresses, ["c."] ],
      [ "an octet behind its last record", 2, [ ...addresses, 0 ], [ "c.", "d." ] ],
    ];

    for (const [ label, additionals, octets, held ] of otherwiseLong) {
      it(`gives the records of a response with ${label}`, () => {
        assert.deepEqual(recordsIn(DNSPacket.decode(context, packetOf(PacketType.RESPONSE, [ 0, 1, 1, additionals ], octets))), [ ["a."], ["b."], held ]);
      });
    }

    it("refuses a query for each of those, and for a question that cannot be read", () => {
      const queries = [
        ...badRecords.flatMap(([ , bad, ends ]) => packetsWith(PacketType.QUERY, bad, ends)),
        ...otherwiseLong.map(([ , additionals, octets ]) => packetOf(PacketType.QUERY, [ 0, 1, 1, additionals ], octets)),
        ...[ [ 0xff, 0xff ], pastTheLimit, [0x40] ].map(name => packetOf(PacketType.QUERY, [ 1, 1, 0, 0 ], [ ...question(name), ...address("a") ])),
      ];

      for (const query of queries) {
        assert.throws(() => DNSPacket.decode(context, query), /reserved label type|prior location|maximum length|past the end|out of range|full buffer/);
      }
      // The same records are read where nothing is wrong with the packet.
      assert.deepEqual(recordsIn(DNSPacket.decode(context, packetOf(PacketType.QUERY, [ 0, 1, 1, 2 ], addresses))), [ ["a."], ["b."], [ "c.", "d." ] ]);
    });

    it("gives every record of a response with a question that cannot be read, and its questions up to that one", () => {
      for (const name of [ [ 0xff, 0xff ], pastTheLimit ]) {
        const questions = [ [ 1, 0x71, 0 ], name, [ 1, 0x72, 0 ] ].flatMap(question);
        const packet = DNSPacket.decode(context, packetOf(PacketType.RESPONSE, [ 3, 1, 0, 1 ], [ ...questions, ...address("a"), ...address("b") ]));

        assert.deepEqual([...packet.questions.values()].map(({ name }) => name), ["q."]);
        assert.deepEqual(recordsIn(packet), [ ["a."], [], ["b."] ]);
      }
    });

    it("refuses a response with a question whose name ends nobody knows where, whatever stands ahead of it", () => {
      for (const ahead of [ [], question([ 0xff, 0xff ]) ]) {
        const packet = packetOf(PacketType.RESPONSE, [ ahead.length ? 2 : 1, 1, 0, 0 ], [ ...ahead, ...question([0x40]), ...address("a") ]);

        assert.throws(() => DNSPacket.decode(context, packet), /reserved label type 0x40/);
      }
    });

    it("loses a record whose data alone cannot be read, and no other, in a response as in a query", () => {
      const fiveOctets = [ 1, 0x78, 0, ...fields(RType.A, [ 192, 0, 2, 1, 0 ]) ];

      for (const type of [ PacketType.RESPONSE, PacketType.QUERY ]) {
        const packet = packetOf(type, [ 0, 3, 0, 1 ], [ ...address("a"), ...fiveOctets, ...address("b"), ...address("c") ]);

        assert.deepEqual(recordsIn(DNSPacket.decode(context, packet)), [ [ "a.", "b." ], [], ["c."] ]);
      }
    });

    it("asks a response for the name of a question past the limit no more often where other questions point at it", () => {
      const [ alone, pointedAt ] = [ 0, 2 ].map(others => {
        const questions = [ ...question(pastTheLimit), ...Array(others).fill(question([ 0xc0, 12 ])).flat() ];
        const packet = packetOf(PacketType.RESPONSE, [ 1 + others, 1, 0, 0 ], [ ...questions, ...address("a") ]);
        const read = mock.method(packet, "readUInt8");

        assert.deepEqual(recordsIn(DNSPacket.decode(context, packet)), [ ["a."], [], [] ]);

        const asked = read.mock.calls.map(call => call.arguments[0]!).filter(offset => offset >= 12 && offset < 12 + pastTheLimit.length).length;

        read.mock.restore();
        return asked;
      });

      assert.ok(alone > 0);
      assert.equal(pointedAt, alone);
    });

    // Decodes a packet with the debug output of the decoder on or off, and hands back the lines it leaves there.
    function linesOf(packet: Buffer, enabled: boolean): string[] {
      const lines: string[] = [];
      const namespaces = createDebug.disable();
      const log = mock.method(createDebug, "log", (...line: unknown[]) => lines.push(format(...line)));

      try {
        createDebug.enable(enabled ? "ciao:decoder" : "");
        DNSPacket.decode(context, packet);
      } finally {
        createDebug.enable(namespaces);
        log.mock.restore();
      }

      return lines;
    }

    it("is described in the debug output by its sender, the error and its octets, which are written out only where that output is on", () => {
      const packet = packetOf(PacketType.RESPONSE, [ 0, 1, 1, 2 ], [ ...addresses, 0 ]);
      const written = mock.method(packet, "toString");

      assert.deepEqual(linesOf(packet, false), []);
      assert.equal(written.mock.calls.filter(call => call.arguments[0] === "base64").length, 0);

      const lines = linesOf(packet, true);

      written.mock.restore();
      assert.equal(lines.length, 1);
      for (const part of [ "192.0.2.9:5353", "Didn't read the full buffer", packet.toString("base64") ]) {
        assert.ok(lines[0].includes(part));
      }
    });

    it("has the error of the first such part in the debug output, where a question and a part behind it cannot be read", () => {
      const lines = linesOf(packetOf(PacketType.RESPONSE, [ 1, 1, 0, 0 ], [ ...question([ 0xff, 0xff ]), ...address("a"), 0 ]), true);

      assert.equal(lines.length, 1);
      assert.deepEqual([ "MUST point to a prior location", "Didn't read the full buffer" ].map(part => lines[0].includes(part)), [ true, false ]);
    });
  });

  it("states in its header how many records each section of a response holds", () => {
    const records = (count: number): ARecord[] => Array.from({ length: count }, (_, index) => new ARecord("Kitchen.local.", "192.0.2." + (10 * count + index)));
    const buffer = new DNSPacket({
      additionals: records(4),
      answers: records(2),
      authorities: records(3),
      questions: [new Question("Kitchen.local.", QType.A)],
      type: PacketType.RESPONSE,
    }).encode();

    assert.deepEqual([ 4, 6, 8, 10 ].map(offset => buffer.readUInt16BE(offset)), [ 1, 2, 3, 4 ]);
  });

  // Every flag with its bit in the header, which RFC 6762 18 goes through one by one. A flag added to PacketFlags does not compile until it is listed here, which gives
  // it its cases below.
  const flagBits: Record<keyof PacketFlags, number> = {
    authenticData: 0x0020,
    authoritativeAnswer: 0x0400,
    checkingDisabled: 0x0010,
    recursionAvailable: 0x0080,
    recursionDesired: 0x0100,
    truncation: 0x0200,
    zero: 0x0040,
  };

  // The octets are given as numbers, as a packet that is written and read back tells nothing of where a bit stands.
  describe("the second 16 bits of the header", () => {
    for (const [ label, bits, definition ] of [
      ...Object.entries(flagBits).map(([ flag, bit ]) => [ "the flag " + flag, bit, { flags: { [flag]: true }, type: PacketType.QUERY } ]),
      [ "the opcode", 0x2800, { opcode: 5 as OpCode, type: PacketType.QUERY } ],
      [ "the response code", 0x0003, { rCode: 3 as RCode, type: PacketType.QUERY } ],
      // Every response is authoritative (RFC 6762 18.4).
      [ "the mark of a response", 0x8400, { flags: { authoritativeAnswer: true }, type: PacketType.RESPONSE } ],
    ] as [string, number, PacketDefinition][]) {
      it(`are written and read with ${label} in its place`, () => {
        const octets = Buffer.from([ 0, 0, bits >> 8, bits & 0xff, 0, 0, 0, 0, 0, 0, 0, 0 ]);
        const packet = new DNSPacket(definition);

        assert.deepEqual(packet.encode(), octets);

        const { flags, opcode, rcode, type } = DNSPacket.decode({ address: "192.0.2.9", family: "IPv4", port: 5353 }, octets);

        assert.deepEqual({ flags, opcode, rcode, type }, { flags: packet.flags, opcode: packet.opcode, rcode: packet.rcode, type: packet.type });
      });
    }
  });

  describe("canBeCombinedWith", () => {
    for (const flag of Object.keys(flagBits)) {
      it(`combines queries that both set ${flag}, and never one that sets it with one that does not`, () => {
        const plain = new DNSPacket({ type: PacketType.QUERY });
        const flagged = new DNSPacket({ flags: { [flag]: true }, type: PacketType.QUERY });

        assert.equal(plain.canBeCombinedWith(flagged), false);
        assert.equal(flagged.canBeCombinedWith(plain), false);
        assert.equal(flagged.canBeCombinedWith(new DNSPacket({ flags: { [flag]: true }, type: PacketType.QUERY })), true);
      });
    }

    it("never combines two queries that each set one flag, and not the same one", () => {
      const flagged = Object.keys(flagBits).map(flag => new DNSPacket({ flags: { [flag]: true }, type: PacketType.QUERY }));

      for (const packet of flagged) {
        assert.deepEqual(flagged.filter(other => packet.canBeCombinedWith(other)), [packet]);
      }
    });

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
