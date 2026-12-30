import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { PublishCallback, ServiceOptions, UnpublishCallback } from "./CiaoService.ts";
import { CiaoService, InternalServiceEvent, ServiceState } from "./CiaoService.ts";
import { DNSPacket, PacketType, QClass, QType, RType } from "./coder/DNSPacket.ts";
import { Question } from "./coder/Question.ts";
import { OPTRecord } from "./coder/records/OPTRecord.ts";
import type { ResourceRecord } from "./coder/ResourceRecord.ts";
import type { EndpointInfo } from "./MDNSServer.ts";
import { MDNSServer } from "./MDNSServer.ts";
import type { NetworkInterface, NetworkManager } from "./NetworkManager.ts";
import { Responder } from "./Responder.ts";
import { InterfaceNotFoundError } from "./util/errors.ts";
import { FakeClock } from "./fake-clock.helpers.ts";
import { reachedNetwork } from "./fake-sockets.helpers.ts";

let clock: FakeClock;

/* How the Responder sends its answers to a query (RFC 6762 6.): at once or after a random delay, by multicast or by unicast, alone or merged with an answer
 * already waiting. The Responder is built without its constructor, which would bind sockets, around a server that records what it is asked to send, and it
 * holds one announced service, "Kitchen", with an IPv4 address on en0.
 */

type SentResponse = [ packet: DNSPacket, destination: EndpointInfo | string ];

interface QueryResponder {
  announcedServices: Map<string, CiaoService>;
  delayedMulticastResponses: { getPacket(): DNSPacket }[];
  servicePointer: Map<string, string[]>;
  answerQuestion(...parameters: unknown[]): unknown[];
  handleQuery(packet: DNSPacket, endpoint: EndpointInfo): void;
  republishService(service: CiaoService, callback: PublishCallback): Promise<void>;
  unpublishService(service: CiaoService, callback: UnpublishCallback): Promise<void>;
}

const multicastQuerier: EndpointInfo = { address: "192.0.2.9", interface: "en0", port: MDNSServer.MDNS_PORT };
const legacyQuerier: EndpointInfo = { address: "192.0.2.9", interface: "en0", port: 49152 };

/* The interface en0 is handed back so a row can change its addresses, and announce adds a further service as an announcement does: its records are built, it is
 * wired to the Responder through the internal events Responder.createService binds, and the pointers name it. The server binds no interface to announce or
 * say goodbye on, so what is sent is the Responder's answers alone.
 */
function makeQueryResponder(options: Partial<ServiceOptions> = {}, addresses: Partial<NetworkInterface> = {}):
{ announce: (options: ServiceOptions) => CiaoService; en0: NetworkInterface; responder: QueryResponder; sent: SentResponse[]; service: CiaoService } {
  const en0: NetworkInterface = { name: "en0", loopback: false, mac: "00:00:5e:00:53:01", ipv4: "192.0.2.5", ...addresses };
  const manager = { getInterfaceMap: () => new Map([[ en0.name, en0 ]]) } as unknown as NetworkManager;
  const sent: SentResponse[] = [];
  const responder = Object.create(Responder.prototype) as QueryResponder;

  Object.assign(responder, {
    advertisements: new Map(),
    announcedServices: new Map(),
    bound: Promise.resolve(),
    delayedMulticastResponses: [],
    departures: 0,
    failedAttempts: new Map(),
    ignoreUnicastResponseFlag: undefined,
    pendingUpdates: new Map(),
    server: {
      reachedNetwork,
      send: async () => ({ interface: "en0", status: "fulfilled" }),
      sendQueryBroadcast: async () => [],
      sendResponse: (packet: DNSPacket, destination: EndpointInfo | string) => sent.push([ packet, destination ]),
      socketNamesFor: () => ["en0"],
    },
    servicePointer: new Map(),
    servicesWithRecordsOut: new Map(),
    truncatedQueries: new Map(),
  });

  const announce = (serviceOptions: ServiceOptions): CiaoService => {
    const service = new CiaoService(manager, serviceOptions);
    const point = (pointer: string, name: string): void => {
      responder.servicePointer.set(pointer, [ ...(responder.servicePointer.get(pointer) ?? []), name ]);
    };

    service.on(InternalServiceEvent.UNPUBLISH, (callback: UnpublishCallback) => responder.unpublishService(service, callback));
    service.on(InternalServiceEvent.REPUBLISH, (callback: PublishCallback) => responder.republishService(service, callback));
    service.rebuildServiceRecords();
    service.serviceState = ServiceState.ANNOUNCED;
    responder.announcedServices.set(service.getLowerCasedFQDN(), service);

    point(Responder.SERVICE_TYPE_ENUMERATION_NAME, service.getLowerCasedTypePTR());
    for (const pointer of [ service.getLowerCasedTypePTR(), ...(service.getLowerCasedSubtypePTRs() ?? []) ]) {
      point(pointer, service.getLowerCasedFQDN());
    }

    return service;
  };

  return { announce, en0, responder, sent, service: announce({ name: "Kitchen", port: 4711, txt: { a: "1" }, type: "hap", ...options }) };
}

function query(questions: Question[], knownAnswers: ResourceRecord[] = [], truncated = false): DNSPacket {
  return new DNSPacket({ answers: knownAnswers, flags: truncated? { truncation: true }: {}, id: 0x1234, questions, type: PacketType.QUERY });
}

// The types of a section's records, in the order the packet holds them.
function typesOf(records: Map<string, ResourceRecord>): RType[] {
  return [...records.values()].map(record => record.type);
}

describe("Responder.handleQuery", () => {
  beforeEach(() => {
    clock = new FakeClock();
    // Every random delay is its shortest: 20 ms for a delayed response.
    mock.method(Math, "random", () => 0);
  });

  afterEach(() => {
    mock.reset();
  });

  it("answers a question for a record it alone holds at once, by multicast on the interface asked on", () => {
    const { responder, sent, service } = makeQueryResponder();

    responder.handleQuery(query([new Question(service.getFQDN(), QType.SRV)]), multicastQuerier);

    assert.equal(sent.length, 1);
    assert.equal(sent[0][1], "en0");
    assert.deepEqual(typesOf(sent[0][0].answers), [RType.SRV]);
    assert.equal(sent[0][0].id, 0);
    assert.equal(sent[0][0].questions.size, 0);
  });

  it("delays the answer to a question for a shared record by 20 to 120 ms", () => {
    const { responder, sent, service } = makeQueryResponder();

    responder.handleQuery(query([new Question(service.getTypePTR(), QType.PTR)]), multicastQuerier);
    assert.equal(sent.length, 0);

    clock.advance(19);
    assert.equal(sent.length, 0);

    clock.advance(1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0][1], "en0");
    assert.deepEqual(typesOf(sent[0][0].answers), [RType.PTR]);
    // RFC 6763 12.1: the SRV, TXT and address records follow the PTR as additionals.
    assert.ok(typesOf(sent[0][0].additionals).includes(RType.SRV));
    assert.ok(typesOf(sent[0][0].additionals).includes(RType.TXT));
    assert.ok(typesOf(sent[0][0].additionals).includes(RType.A));
  });

  it("delays the answers to a query with more than one question, even when each record is uniquely held", () => {
    const { responder, sent, service } = makeQueryResponder();

    responder.handleQuery(query([ new Question(service.getFQDN(), QType.SRV), new Question(service.getFQDN(), QType.TXT) ]), multicastQuerier);
    assert.equal(sent.length, 0);

    clock.advance(20);
    assert.equal(sent.length, 1);
    assert.deepEqual(typesOf(sent[0][0].answers).sort(), [ RType.TXT, RType.SRV ].sort());
  });

  it("answers a probe query at once, whatever it asks", () => {
    const { responder, sent, service } = makeQueryResponder();
    const probe = new DNSPacket({ authorities: [service.srvRecord()], questions: [new Question(service.getTypePTR(), QType.PTR)], type: PacketType.QUERY });

    responder.handleQuery(probe, multicastQuerier);
    assert.equal(sent.length, 1);
  });

  it("merges two delayed answers for one interface into a single packet", () => {
    const { responder, sent, service } = makeQueryResponder();

    responder.handleQuery(query([new Question(service.getTypePTR(), QType.PTR)]), multicastQuerier);
    responder.handleQuery(query([new Question(Responder.SERVICE_TYPE_ENUMERATION_NAME, QType.PTR)]), multicastQuerier);

    clock.advance(200);
    assert.equal(sent.length, 1);
    assert.deepEqual([...sent[0][0].answers.values()].map(record => record.name).sort(), [ "_hap._tcp.local.", "_services._dns-sd._udp.local." ]);
  });

  it("sends a unique answer with a delayed answer already waiting for that interface, where both fit one packet", () => {
    const { responder, sent, service } = makeQueryResponder();

    responder.handleQuery(query([new Question(Responder.SERVICE_TYPE_ENUMERATION_NAME, QType.PTR)]), multicastQuerier);
    responder.handleQuery(query([new Question(service.getFQDN(), QType.TXT)]), multicastQuerier);
    assert.equal(sent.length, 0);

    clock.advance(20);
    assert.equal(sent.length, 1);
    assert.deepEqual(typesOf(sent[0][0].answers).sort(), [ RType.PTR, RType.TXT ].sort());
  });

  it("leaves out an answer the query lists as known, and sends nothing when every answer is known", () => {
    const { responder, sent, service } = makeQueryResponder();

    responder.handleQuery(query([new Question(service.getTypePTR(), QType.PTR)], [service.ptrRecord()]), multicastQuerier);
    clock.advance(200);

    assert.equal(sent.length, 0);
  });

  it("answers a question asking for a unicast response to the querier's address, at once", () => {
    const { responder, sent, service } = makeQueryResponder();

    responder.handleQuery(query([new Question(service.getTypePTR(), QType.PTR, true)]), multicastQuerier);

    assert.equal(sent.length, 1);
    assert.equal(sent[0][1], multicastQuerier);
    // A unicast response to a multicast querier keeps the id zero, the cache-flush bits and the full ttl.
    assert.equal(sent[0][0].id, 0);
    assert.equal([...sent[0][0].answers.values()][0].ttl, 4500);
  });

  it("answers a question by multicast as soon as one asking of it wants that", () => {
    for (const unicastFirst of [ true, false ]) {
      const { responder, sent, service } = makeQueryResponder();
      const questions = [ new Question(service.getTypePTR(), QType.PTR, unicastFirst), new Question("_HAP._tcp.local.", QType.PTR, !unicastFirst) ];

      responder.handleQuery(query(questions), multicastQuerier);
      clock.advance(200);

      assert.deepEqual(sent.map(([ packet, destination ]) => [ typesOf(packet.answers), destination ]), [[ [RType.PTR], "en0" ]]);
    }
  });

  it("answers a question for a record it alone holds at once, whatever the letter case of its name", () => {
    const { responder, sent, service } = makeQueryResponder();

    responder.handleQuery(query([ new Question(service.getFQDN(), QType.SRV), new Question(service.getLowerCasedFQDN(), QType.SRV) ]), multicastQuerier);

    assert.deepEqual(sent.map(([ packet, destination ]) => [ typesOf(packet.answers), destination ]), [[ [RType.SRV], "en0" ]]);
  });

  it("gives a legacy querier its question back as it was first asked", () => {
    const { responder, sent, service } = makeQueryResponder();

    responder.handleQuery(query([ new Question("KITCHEN._hap._tcp.local.", QType.SRV), new Question(service.getFQDN(), QType.SRV) ]), legacyQuerier);

    assert.equal(sent.length, 1);
    assert.deepEqual([...sent[0][0].questions.values()].map(question => question.name), ["KITCHEN._hap._tcp.local."]);
  });

  describe("a query whose questions share an answer", () => {
    // A TXT set large enough for a row to count its responses one by one.
    const txt = Object.fromEntries([ "a", "b", "c", "d" ].map(key => [ key, "x".repeat(240) ]));
    // A question of each type and class that the pointers under a name answer.
    const everyForm = (name: string, unicastResponse = false): Question[] =>
      [ QType.PTR, QType.ANY ].flatMap(type => [ QClass.IN, QClass.ANY ].map(qClass => new Question(name, type, unicastResponse, qClass)));
    // Each packet by where it went and the types of its answers.
    const layout = (sent: SentResponse[]): [ destination: EndpointInfo | string, answers: RType[] ][] =>
      sent.map(([ packet, destination ]) => [ destination, typesOf(packet.answers) ]);

    it("gives each answer of a query once by multicast", () => {
      const { responder, sent, service } = makeQueryResponder({ txt });

      responder.handleQuery(query(everyForm(service.getTypePTR())), multicastQuerier);
      clock.advance(200);

      assert.deepEqual(layout(sent), [[ "en0", [RType.PTR] ]]);
    });

    it("gives each answer of a query once by unicast", () => {
      for (const querier of [ multicastQuerier, legacyQuerier ]) {
        const { responder, sent, service } = makeQueryResponder({ txt });
        const questions = everyForm(service.getTypePTR(), true);

        responder.handleQuery(query(questions), querier);

        assert.deepEqual(layout(sent), [[ querier, [RType.PTR] ]]);
        // Nothing was left out for want of room, and a legacy answer gives every question back (RFC 6762 6.7).
        assert.ok(!sent[0][0].flags.truncation);
        assert.equal(sent[0][0].questions.size, querier === legacyQuerier ? questions.length : 0);
      }
    });

    it("gives a legacy querier each answer once, whichever of its questions has the unicast bit", () => {
      for (const unicastFirst of [ true, false ]) {
        const { responder, sent, service } = makeQueryResponder({ txt });
        const questions = [ new Question(service.getTypePTR(), QType.PTR, unicastFirst), new Question(service.getTypePTR(), QType.ANY, !unicastFirst) ];

        responder.handleQuery(query(questions), legacyQuerier);

        assert.deepEqual(layout(sent), [[ legacyQuerier, [RType.PTR] ]]);
        // The same answer given again would find no room in the packet, and the TC bit alone would tell of it.
        assert.ok(!sent[0][0].flags.truncation);
      }
    });

    it("gives each answer to a probe once", () => {
      const { responder, sent, service } = makeQueryResponder({ txt });
      const probe = new DNSPacket({ authorities: [service.srvRecord()], questions: everyForm(service.getTypePTR()), type: PacketType.QUERY });

      responder.handleQuery(probe, multicastQuerier);

      assert.deepEqual(layout(sent), [[ "en0", [RType.PTR] ]]);
    });

    it("gives an answer once by multicast and once by unicast where a query wants both", () => {
      const { responder, sent, service } = makeQueryResponder({ txt });

      responder.handleQuery(query([ new Question(service.getTypePTR(), QType.PTR), new Question(service.getTypePTR(), QType.ANY, true) ]), multicastQuerier);
      clock.advance(200);

      assert.deepEqual(layout(sent), [ [ multicastQuerier, [RType.PTR] ], [ "en0", [RType.PTR] ] ]);
    });

    it("answers a question whole where one of its answers is new", () => {
      const { responder, sent, service } = makeQueryResponder({ txt });

      responder.handleQuery(query([ new Question(service.getFQDN(), QType.TXT, true), new Question(service.getFQDN(), QType.ANY, true) ]), multicastQuerier);

      assert.deepEqual(layout(sent), [ [ multicastQuerier, [RType.TXT] ], [ multicastQuerier, [ RType.TXT, RType.SRV ] ] ]);
    });

    it("names each service type once in its answer to the service type enumeration", () => {
      const { announce, responder, sent } = makeQueryResponder();
      const names = [ "_services._dns-sd._udp.local.", "_SERVICES._dns-sd._udp.local.", "_services._DNS-SD._udp.local.", "_services._dns-sd._UDP.local." ];

      announce({ name: "Pantry", port: 4712, type: "http" });
      responder.handleQuery(query(names.map((name, index) => everyForm(name)[index])), multicastQuerier);
      clock.advance(200);

      const answers = sent.flatMap(([packet]) => [...packet.answers.values()]);

      assert.deepEqual(answers.map(record => record.dataAsString()), [ "_hap._tcp.local.", "_http._tcp.local." ]);
    });

    it("answers for the address of each hostname a query asks for, though two hostnames have the same one", () => {
      const { announce, responder, sent, service } = makeQueryResponder();
      const other = announce({ name: "Pantry", port: 4712, type: "hap" });

      responder.handleQuery(query([ service, other ].map(asked => new Question(asked.getHostname(), QType.A))), multicastQuerier);
      clock.advance(200);

      const answers = sent.flatMap(([packet]) => [...packet.answers.values()]);

      assert.deepEqual(answers.map(record => record.name), [ service.getHostname(), other.getHostname() ]);
    });

    it("answers a question for a record that an answer ahead of it told as an additional one", () => {
      const { responder, sent, service } = makeQueryResponder();

      responder.handleQuery(query([ new Question(service.getFQDN(), QType.SRV), new Question(service.getHostname(), QType.A) ]), multicastQuerier);
      clock.advance(200);

      assert.deepEqual(sent.flatMap(([packet]) => typesOf(packet.answers)), [ RType.SRV, RType.A ]);
    });

    it("gives the pointer of each service of a type once", () => {
      const { announce, responder, sent, service } = makeQueryResponder({ txt });
      const other = announce({ name: "Pantry", port: 4712, txt, type: "hap" });

      responder.handleQuery(query(everyForm(service.getTypePTR())), multicastQuerier);
      clock.advance(200);

      const answers = sent.flatMap(([packet]) => [...packet.answers.values()]);

      assert.deepEqual(answers.map(record => record.dataAsString()), [ service.getFQDN(), other.getFQDN() ]);
    });

    it("gives an answer once, whichever of the questions ahead was given it", () => {
      const { announce, responder, sent, service } = makeQueryResponder({ txt });
      const other = announce({ name: "Pantry", port: 4712, txt, type: "http" });
      const questions = [ QType.PTR, QType.ANY ].flatMap(type => [ service, other ].map(asked => new Question(asked.getTypePTR(), type)));

      responder.handleQuery(query(questions), multicastQuerier);
      clock.advance(200);

      const answers = sent.flatMap(([packet]) => [...packet.answers.values()]);

      assert.deepEqual(answers.map(record => record.dataAsString()), [ service.getFQDN(), other.getFQDN() ]);
    });

    it("answers a query whatever the one before it was given", () => {
      const { responder, sent, service } = makeQueryResponder();

      for (const count of [ 1, 2 ]) {
        responder.handleQuery(query([new Question(service.getFQDN(), QType.SRV)]), multicastQuerier);
        assert.deepEqual(layout(sent), Array(count).fill([ "en0", [RType.SRV] ]));
      }
    });
  });

  it("answers a legacy unicast query (RFC 6762 6.7) to its source port, with the id and question repeated, a ttl of 10 and no cache-flush bit", () => {
    const { responder, sent, service } = makeQueryResponder();

    responder.handleQuery(query([new Question(service.getFQDN(), QType.SRV)]), legacyQuerier);

    assert.equal(sent.length, 1);
    assert.equal(sent[0][1], legacyQuerier);

    const packet = sent[0][0];
    const records = [ ...packet.answers.values(), ...packet.additionals.values() ];

    assert.equal(packet.id, 0x1234);
    assert.deepEqual([...packet.questions.values()].map(question => question.name), [service.getFQDN()]);
    assert.equal(packet.legacyUnicastEncodingEnabled(), true);
    assert.ok(records.length > 1);
    assert.equal(records.every(record => record.ttl === 10 && !record.flushFlag), true);
  });

  describe("a browse for the type of twelve services, more answers than one packet holds,", () => {
    // Asks for the type with the payload size given stated in an OPT record (RFC 6891), or with no such record, and hands back the packets sent.
    function browse(querier: EndpointInfo, payloadSize?: number, unicastResponse = false): DNSPacket[] {
      const { announce, responder, sent, service } = makeQueryResponder({ name: "Kitchen 0" });
      const packet = query([new Question(service.getTypePTR(), QType.PTR, unicastResponse)]);

      for (let index = 1; index < 12; index++) {
        announce({ name: "Kitchen " + index, port: 4711 + index, txt: { a: "1" }, type: "hap" });
      }
      if (payloadSize !== undefined) {
        packet.addAdditionals(new OPTRecord(payloadSize));
      }
      responder.handleQuery(packet, querier);
      clock.advance(500);

      return sent.map(([packet]) => packet);
    }

    // The packets by the number of their answers, the octets they take and their TC bit.
    const measure = (packets: DNSPacket[]): [ answers: number, octets: number, truncated: boolean ][] =>
      packets.map(packet => [ packet.answers.size, packet.encode().length, !!packet.flags.truncation ]);
    const encode = (packets: DNSPacket[]): Buffer[] => packets.map(packet => packet.encode());

    for (const [ label, unicastResponse ] of [ [ "by multicast", false ], [ "by unicast to a querier on port 5353", true ] ] as const) {
      it(`is answered ${label} with every answer, in packets of our own payload size at most`, () => {
        assert.deepEqual(measure(browse(multicastQuerier, undefined, unicastResponse)), [ [ 8, 1339, false ], [ 4, 691, false ] ]);
      });

      for (const payloadSize of [ 100, 512, 1232, 4096, 65535 ]) {
        it(`is answered ${label} the same when it states a payload size of ${payloadSize} octets`, () => {
          assert.deepEqual(encode(browse(multicastQuerier, payloadSize, unicastResponse)), encode(browse(multicastQuerier, undefined, unicastResponse)));
        });
      }
    }

    it("is answered by legacy unicast in one packet of our own payload size at most, with the id and the question, and the TC bit set for the answers left out", () => {
      const packets = browse(legacyQuerier);

      assert.deepEqual(measure(packets), [[ 7, 1286, true ]]);
      assert.equal(packets[0].id, 0x1234);
      assert.deepEqual([...packets[0].questions.values()].map(question => question.name), ["_hap._tcp.local."]);
    });

    for (const [ payloadSize, answers, octets ] of [ [ 512, 2, 391 ], [ 1232, 6, 1107 ] ]) {
      it(`is answered by legacy unicast with what the payload size of ${payloadSize} octets it states holds, and the TC bit set`, () => {
        assert.deepEqual(measure(browse(legacyQuerier, payloadSize)), [[ answers, octets, true ]]);
      });
    }

    it("is answered by legacy unicast as one that states 512 octets when it states less (RFC 6891 6.2.3)", () => {
      assert.deepEqual(encode(browse(legacyQuerier, 100)), encode(browse(legacyQuerier, 512)));
    });

    for (const payloadSize of [ 4096, 65535 ]) {
      it(`is answered by legacy unicast as one that states no payload size when it states ${payloadSize} octets, more than our own`, () => {
        assert.deepEqual(encode(browse(legacyQuerier, payloadSize)), encode(browse(legacyQuerier)));
      });
    }
  });

  it("answers an A question on the bare label of a hostname, without its domain", () => {
    const { responder, sent } = makeQueryResponder();

    responder.handleQuery(query([new Question("Kitchen", QType.A)]), multicastQuerier);

    assert.equal(sent.length, 1);
    assert.deepEqual([...sent[0][0].answers.values()].map(record => [ record.type, record.name ]), [[ RType.A, "Kitchen.local." ]]);
  });

  it("answers no question of another class than IN or ANY", () => {
    const { responder, sent, service } = makeQueryResponder();

    // Class 3 is CH (Chaos), which a decoded question may carry though ciao names no such class.
    responder.handleQuery(query([new Question(service.getFQDN(), QType.SRV, false, 3 as QClass)]), multicastQuerier);
    clock.advance(200);

    assert.equal(sent.length, 0);
  });

  /* An answer waiting out its delay was gathered when the question arrived. By the time it is sent the services may have changed, and a response only holds
   * records we still answer for (RFC 6762 6.).
   */
  describe("a delayed answer whose service changes while it waits", () => {
    // The browse question for Kitchen's type, whose answer carries every record of the service.
    const browse = (service: CiaoService): DNSPacket => query([new Question(service.getTypePTR(), QType.PTR)]);

    for (const [ label, withdraw ] of [
      [ "end()", service => void service.end() ],
      [ "a network change, which has it probed again", service => service.handleNetworkInterfaceUpdate({ appeared: ["en1"], gained: [], lost: [] }) ],
    ] satisfies [string, (service: CiaoService) => void][]) {
      it(`is not sent after ${label}`, () => {
        const { responder, sent, service } = makeQueryResponder();

        responder.handleQuery(browse(service), multicastQuerier);
        withdraw(service);
        clock.advance(200);

        assert.equal(sent.length, 0);
      });
    }

    // Kitchen's records were built once, so one more build of Pantry's leaves the services that answer with as many builds between them as before.
    it("is not sent after end() when another service's updateTxt() follows it", () => {
      const { announce, responder, sent, service } = makeQueryResponder();
      const pantry = announce({ name: "Pantry", port: 4712, type: "http" });

      responder.handleQuery(browse(service), multicastQuerier);
      void service.end();
      pantry.updateTxt({ a: "2" }, true);
      clock.advance(200);

      assert.equal(sent.length, 0);
    });

    it("keeps what another service still answers with after end() of the first", () => {
      const { announce, responder, sent, service } = makeQueryResponder();
      const pantry = announce({ name: "Pantry", port: 4712, type: "hap" });

      responder.handleQuery(browse(service), multicastQuerier);
      void service.end();
      clock.advance(200);

      assert.equal(sent.length, 1);

      const names = [ ...sent[0][0].answers.values(), ...sent[0][0].additionals.values() ].map(record => record.name);

      assert.deepEqual([...sent[0][0].answers.keys()], [pantry.ptrRecord().asString()]);
      assert.deepEqual(new Set(names), new Set([ service.getTypePTR(), pantry.getFQDN(), pantry.getHostname() ]));
    });

    for (const silent of [ true, false ]) {
      it(`leaves out the TXT record an updateTxt() replaced (silent: ${silent}), and keeps the others`, () => {
        const { responder, sent, service } = makeQueryResponder();

        responder.handleQuery(browse(service), multicastQuerier);
        service.updateTxt({ a: "2" }, silent);
        clock.advance(20);

        assert.equal(sent.length, 1);
        assert.deepEqual(typesOf(sent[0][0].answers), [RType.PTR]);
        assert.deepEqual(typesOf(sent[0][0].additionals), [ RType.SRV, RType.A, RType.NSEC, RType.NSEC ]);
      });
    }

    it("is not sent when the TXT record an updateTxt() replaced was its only answer", () => {
      const { responder, sent, service } = makeQueryResponder();

      // The second question, for a name nobody here owns, is what has the answer to the first delayed.
      responder.handleQuery(query([ new Question(service.getFQDN(), QType.TXT), new Question("Pantry._hap._tcp.local.", QType.TXT) ]), multicastQuerier);
      service.updateTxt({ a: "2" }, true);
      clock.advance(200);

      assert.equal(sent.length, 0);
    });

    it("keeps the current TXT record when a question asked after an updateTxt() joins an answer queued before it", () => {
      const { responder, sent, service } = makeQueryResponder();

      // The browse answer is queued with the TXT record as it was. The answer to the later TXT question carries the record as it is and joins that packet, which
      // then holds the whole of the current set beside the stale record.
      responder.handleQuery(browse(service), multicastQuerier);
      service.updateTxt({ a: "2" }, true);
      responder.handleQuery(query([ new Question(service.getFQDN(), QType.TXT), new Question("Pantry._hap._tcp.local.", QType.TXT) ]), multicastQuerier);
      clock.advance(200);

      const txtRecords = sent.flatMap(([packet]) => [ ...packet.answers.values(), ...packet.additionals.values() ]).filter(record => record.type === RType.TXT);

      assert.deepEqual(txtRecords.map(record => record.dataAsString()), [service.txtRecord().dataAsString()]);
    });

    it("leaves out the address the interface no longer carries, and the NSEC listing its type", () => {
      const { en0, responder, sent, service } = makeQueryResponder({}, { ipv6: "fe80::1" });

      responder.handleQuery(browse(service), multicastQuerier);
      // A change that comes in during an announcement rebuilds the records of a service that goes on answering.
      en0.ipv4 = undefined;
      service.rebuildServiceRecords();
      clock.advance(200);

      assert.equal(sent.length, 1);
      assert.deepEqual(typesOf(sent[0][0].answers), [RType.PTR]);
      assert.deepEqual([...sent[0][0].additionals.values()].map(record => [ record.type, record.name ]), [
        [ RType.TXT, service.getFQDN() ], [ RType.SRV, service.getFQDN() ], [ RType.AAAA, service.getHostname() ], [ RType.NSEC, service.getFQDN() ],
      ]);
    });

    // The AAAA records of a hostname are a unique set, which a response carries whole or not at all (RFC 6762 10.2).
    it("leaves out every AAAA record of a hostname one of whose IPv6 addresses changed, and keeps the records of every other type and name", () => {
      const { announce, en0, responder, sent, service } = makeQueryResponder({}, { ipv6: "fe80::5", uniqueLocalIpv6: "fd00::5" });
      const pantry = announce({ name: "Pantry", port: 4712, type: "hap" });

      responder.handleQuery(browse(service), multicastQuerier);
      // Only Kitchen's records are built again, so Pantry goes on answering with the addresses it had.
      en0.uniqueLocalIpv6 = "fd00::6";
      service.rebuildServiceRecords();
      clock.advance(200);

      assert.equal(sent.length, 1);

      const records = [ ...sent[0][0].answers.values(), ...sent[0][0].additionals.values() ];
      const typesHeldFor = (name: string): RType[] => records.filter(record => record.name === name).map(record => record.type);

      assert.deepEqual(typesHeldFor(service.getHostname()), [ RType.A, RType.NSEC ]);
      assert.deepEqual(typesHeldFor(service.getFQDN()), [ RType.TXT, RType.SRV, RType.NSEC ]);
      assert.deepEqual(typesHeldFor(service.getTypePTR()), [ RType.PTR, RType.PTR ]);
      assert.deepEqual(typesHeldFor(pantry.getHostname()), [ RType.A, RType.AAAA, RType.AAAA, RType.NSEC ]);
      assert.deepEqual(typesHeldFor(pantry.getFQDN()), [ RType.TXT, RType.SRV, RType.NSEC ]);
    });
  });

  describe("a delayed answer whose records are all current", () => {
    // Every address family an interface can carry, and a subtype, so the answers between them hold a record of every type the Responder answers with.
    const addresses: Partial<NetworkInterface> = {
      globallyRoutableIpv6: "2001:db8::5", ipv4: "192.0.2.5", ipv6: "fe80::5", uniqueLocalIpv6: "fd00::5",
    };
    const everyQuestion = (service: CiaoService): Question[] => [
      new Question("_SERVICES._dns-sd._udp.local.", QType.PTR),
      new Question(service.getTypePTR(), QType.PTR),
      new Question(service.getLowerCasedSubtypePTRs()![0], QType.PTR),
      ...[ QType.SRV, QType.TXT, QType.NSEC ].map(type => new Question(service.getFQDN(), type)),
      ...[ QType.A, QType.AAAA, QType.NSEC ].map(type => new Question(service.getHostname(), type)),
    ];

    // Queues the answer to the questions, then runs the change, and hands back the bytes queued and the bytes sent.
    function queuedAndSent(responder: QueryResponder, sent: SentResponse[], questions: Question[], interfaceName: string, change: () => void): [ Buffer, Buffer ] {
      responder.handleQuery(query(questions), { ...multicastQuerier, interface: interfaceName });
      assert.equal(responder.delayedMulticastResponses.length, 1);

      const queued = responder.delayedMulticastResponses[0].getPacket().encode();

      change();
      clock.advance(20);
      assert.deepEqual(sent.map(([ , destination ]) => destination), [interfaceName]);

      return [ queued, sent[0][0].encode() ];
    }

    for (const interfaceName of [ "en0", "en0/6" ]) {
      it(`is sent byte for byte on ${interfaceName} after another service's updateTxt()`, () => {
        for (const questionsFor of [ everyQuestion, (kitchen: CiaoService) => [new Question(kitchen.getTypePTR(), QType.PTR)] ]) {
          const { announce, responder, sent, service } = makeQueryResponder({ subtypes: ["primary"] }, addresses);
          const other = announce({ hostname: "other", name: "Pantry", port: 4712, type: "http" });
          const [ queued, bytes ] = queuedAndSent(responder, sent, questionsFor(service), interfaceName, () => other.updateTxt({ a: "2" }, true));

          assert.deepEqual(bytes, queued);
          // The packet held a record of every type, or the row would show less than it says.
          assert.deepEqual(new Set([ ...typesOf(sent[0][0].answers), ...typesOf(sent[0][0].additionals) ]),
            new Set([ RType.PTR, RType.SRV, RType.TXT, RType.A, RType.AAAA, RType.NSEC ]));
        }
      });
    }

    it("is sent without asking a single question when nothing changed since it was queued", () => {
      const { announce, responder, sent, service } = makeQueryResponder({ subtypes: ["primary"] }, addresses);
      const answerQuestion = mock.method(responder, "answerQuestion");

      announce({ hostname: "other", name: "Pantry", port: 4712, type: "http" });

      const [ queued, bytes ] = queuedAndSent(responder, sent, everyQuestion(service), "en0", () => answerQuestion.mock.resetCalls());

      assert.deepEqual(bytes, queued);
      assert.equal(answerQuestion.mock.callCount(), 0);
    });

    it("is checked after another service's updateTxt(), each name and type in it asked for once, and keeps every record", () => {
      const { announce, responder, sent, service } = makeQueryResponder({ subtypes: ["primary"] }, addresses);
      const other = announce({ hostname: "other", name: "Pantry", port: 4712, type: "http" });
      const answerQuestion = mock.method(responder, "answerQuestion");
      const [ queued, bytes ] = queuedAndSent(responder, sent, everyQuestion(service), "en0", () => {
        other.updateTxt({ a: "2" }, true);
        answerQuestion.mock.resetCalls();
      });
      const records = [ ...sent[0][0].answers.values(), ...sent[0][0].additionals.values() ];
      const asked = answerQuestion.mock.calls.map(call => (call.arguments[0] as Question).asString());

      assert.deepEqual(bytes, queued);
      assert.ok(asked.length > 0);
      // The three IPv6 addresses are asked for with one question between them.
      assert.deepEqual(asked.sort(), [...new Set(records.map(record => new Question(record.name, record.type as number as QType).asString()))].sort());
    });

    it("is checked when it was merged with an answer queued on the other side of a change", () => {
      const { responder, sent, service } = makeQueryResponder();

      responder.handleQuery(query([new Question(service.getTypePTR(), QType.PTR)]), multicastQuerier);
      service.updateTxt({ a: "2" }, true);
      clock.advance(10);
      responder.handleQuery(query([new Question(Responder.SERVICE_TYPE_ENUMERATION_NAME, QType.PTR)]), multicastQuerier);
      assert.equal(responder.delayedMulticastResponses.length, 1);

      clock.advance(20);
      assert.equal(sent.length, 1);
      assert.deepEqual([...sent[0][0].answers.values()].map(record => record.name).sort(), [ "_hap._tcp.local.", "_services._dns-sd._udp.local." ]);
      // The merged answer went through the check: the TXT record of the first one was replaced after it was queued.
      assert.ok(!typesOf(sent[0][0].additionals).includes(RType.TXT));
      assert.ok(typesOf(sent[0][0].additionals).includes(RType.SRV));
    });
  });

  describe("a query sent in several packets (RFC 6762 7.2)", () => {
    it("waits for the last packet, and reads the known answers of every packet", () => {
      const { responder, sent, service } = makeQueryResponder();

      responder.handleQuery(query([new Question(service.getTypePTR(), QType.PTR)], [], true), multicastQuerier);
      clock.advance(200);
      assert.equal(sent.length, 0);

      // The second packet carries no question, only the known answer the first had no room for.
      responder.handleQuery(query([], [service.ptrRecord()]), multicastQuerier);
      clock.advance(200);
      assert.equal(sent.length, 0);
      assert.equal(clock.timerCount, 0);
    });

    it("answers the question once the last packet arrives without the answer among its known answers", () => {
      const { responder, sent, service } = makeQueryResponder();

      responder.handleQuery(query([new Question(service.getTypePTR(), QType.PTR)], [], true), multicastQuerier);
      responder.handleQuery(query([], [service.txtRecord()]), multicastQuerier);
      clock.advance(200);

      assert.equal(sent.length, 1);
      assert.deepEqual(typesOf(sent[0][0].answers), [RType.PTR]);
      // The TXT record the querier knows is left out of the additionals.
      assert.ok(!typesOf(sent[0][0].additionals).includes(RType.TXT));
    });

    it("answers a truncated query with what arrived when its next packet does not come within half a second", () => {
      const { responder, sent, service } = makeQueryResponder();

      responder.handleQuery(query([new Question(service.getTypePTR(), QType.PTR)], [], true), multicastQuerier);
      clock.advance(399);
      assert.equal(sent.length, 0);

      // The wait is 400 ms with Math.random at zero, then 20 ms for the delayed answer of a shared record.
      clock.advance(21);
      assert.equal(sent.length, 1);
      assert.deepEqual(typesOf(sent[0][0].answers), [RType.PTR]);

      // A packet arriving now starts a query of its own, and it carries no question to answer.
      responder.handleQuery(query([], [service.txtRecord()]), multicastQuerier);
      clock.advance(200);
      assert.equal(sent.length, 1);
    });

    it("leaves out the answers a timed-out truncated query listed as known", () => {
      const { responder, sent, service } = makeQueryResponder();

      responder.handleQuery(query([new Question(service.getTypePTR(), QType.PTR)], [service.ptrRecord()], true), multicastQuerier);
      clock.advance(1000);

      assert.equal(sent.length, 0);
    });

    // RFC 6762 6.7 has a querier on another port than 5353 answered as a conventional DNS server answers, and such a resolver sends no known answers behind its query.
    it("answers a legacy query at once though it is marked as truncated, and takes a packet that follows for a query of its own", () => {
      const { responder, sent, service } = makeQueryResponder();

      responder.handleQuery(query([new Question(service.getFQDN(), QType.SRV)], [], true), legacyQuerier);
      assert.deepEqual(sent.map(([ packet, endpoint ]) => [ endpoint, typesOf(packet.answers) ]), [[ legacyQuerier, [RType.SRV] ]]);
      assert.equal(clock.timerCount, 0);

      // The packet behind it asks nothing, so it draws nothing.
      responder.handleQuery(query([], [service.ptrRecord()]), legacyQuerier);
      assert.equal(sent.length, 1);
    });

    it("answers a query as soon as it holds the packets it takes, by the known answers of each, and nothing that follows them", () => {
      const { announce, responder, sent, service } = makeQueryResponder();
      const others = Array.from({ length: 8 }, (_, index) => announce({ name: "Pantry " + index, port: 4712 + index, type: "hap" }));

      // Each packet says that more follow, and between them they list the pointers of every service but Kitchen as known.
      for (const [ index, other ] of others.entries()) {
        assert.equal(sent.length, 0);
        responder.handleQuery(query(index === 0 ? [new Question(service.getTypePTR(), QType.PTR)] : [], [other.ptrRecord()], true), multicastQuerier);
      }
      clock.advance(20);

      assert.deepEqual(sent.map(([packet]) => [...packet.answers.keys()]), [[service.ptrRecord().asString()]]);

      // What the querier still sends is a query of its own, which holds no question.
      for (const truncated of [ true, false ]) {
        responder.handleQuery(query([], [service.ptrRecord()], truncated), multicastQuerier);
      }
      clock.advance(1000);
      assert.equal(sent.length, 1);
      assert.equal(clock.timerCount, 0);
    });

    it("joins a packet to its query while as many queries wait as may, and answers a further one at once", () => {
      const { responder, sent, service } = makeQueryResponder();
      const queriers: EndpointInfo[] = Array.from({ length: 10 }, (_, index) => ({ ...multicastQuerier, address: "192.0.2." + (10 + index) }));
      // Each asks for a unicast answer, so what is sent tells whose query it answers.
      const ask = (querier: EndpointInfo): void => responder.handleQuery(query([new Question(service.getTypePTR(), QType.PTR, true)], [], true), querier);
      const answered = (): (EndpointInfo | string)[] => sent.map(([ , destination ]) => destination);

      queriers.slice(0, 8).forEach(ask);
      // The last packet of the first query lists our record as known. With that query over there is room for one more to wait, and none for another.
      responder.handleQuery(query([], [service.ptrRecord()]), queriers[0]);
      ask(queriers[8]);
      assert.deepEqual(answered(), []);

      ask(queriers[9]);
      assert.deepEqual(answered(), [queriers[9]]);

      // Those that waited are answered once their time is up, all but the one whose querier knows the answer.
      clock.advance(1000);
      assert.deepEqual(answered(), [ queriers[9], ...queriers.slice(1, 9) ]);
      assert.equal(clock.timerCount, 0);
    });

    it("forgets a truncated query that is still waiting when the Responder shuts down", async () => {
      const { responder, sent, service } = makeQueryResponder();
      const shutdown = mock.fn();
      Object.assign(responder, {
        optionsString: "truncated-query-shutdown",
        refCount: 1,
        server: { sendResponse: (packet: DNSPacket, destination: EndpointInfo | string) => sent.push([ packet, destination ]), shutdown },
      });

      responder.handleQuery(query([new Question(service.getFQDN(), QType.SRV)], [], true), multicastQuerier);
      // No service is announced, so the shutdown sends no goodbye and only closes the server.
      responder.announcedServices.clear();
      await (responder as unknown as Responder).shutdown();

      assert.equal(shutdown.mock.callCount(), 1);
      // The query's timer is stopped, so the shut-down Responder answers nothing later.
      assert.equal(clock.timerCount, 0);
      assert.equal((responder as unknown as { truncatedQueries: Map<string, unknown> }).truncatedQueries.size, 0);
      clock.advance(1000);
      assert.equal(sent.length, 0);
    });

    it("drops the answer of a timed-out truncated query, without throwing out of the timer, when its interface has gone", () => {
      const { responder, service } = makeQueryResponder();
      const warn = mock.method(console, "warn", () => undefined);
      // The interface went away while the query waited for its next packet, so its socket is gone, and the send throws as MDNSServer.send does.
      (responder as unknown as { server: { sendResponse: () => void } }).server.sendResponse = () => {
        throw new InterfaceNotFoundError("Could not find socket for given network interface 'en0'");
      };

      // An SRV record is unique, so its answer goes out at once, from the timer of the truncated query.
      responder.handleQuery(query([new Question(service.getFQDN(), QType.SRV)], [], true), multicastQuerier);

      assert.doesNotThrow(() => clock.advance(500));
      assert.equal(warn.mock.callCount(), 0);
    });

    it("logs any other error answering a timed-out truncated query, without throwing out of the timer", () => {
      const { responder, service } = makeQueryResponder();
      const warn = mock.method(console, "warn", () => undefined);
      (responder as unknown as { server: { sendResponse: () => void } }).server.sendResponse = () => {
        throw new Error("encode failed");
      };

      responder.handleQuery(query([new Question(service.getFQDN(), QType.SRV)], [], true), multicastQuerier);

      assert.doesNotThrow(() => clock.advance(500));
      assert.equal(warn.mock.callCount(), 1);
      assert.ok(warn.mock.calls[0].arguments[0].includes("encode failed"));
    });
  });
});
