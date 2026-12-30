import assert from "node:assert/strict";
import type { Mock } from "node:test";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { PublishCallback, ServiceOptions, UnpublishCallback } from "./CiaoService.ts";
import { CiaoService, InternalServiceEvent, ServiceEvent, ServiceState } from "./CiaoService.ts";
import { dnsTypeToString } from "./coder/dns-string-utils.ts";
import { DNSPacket, PacketType, QType, RType } from "./coder/DNSPacket.ts";
import { Question } from "./coder/Question.ts";
import type { EndpointInfo, MDNSServerOptions, NetworkChange, TimedSendResult } from "./MDNSServer.ts";
import { MDNSServer } from "./MDNSServer.ts";
import type { NetworkInterface } from "./NetworkManager.ts";
import { NetworkManager } from "./NetworkManager.ts";
import { Responder } from "./Responder.ts";
import { Announcer } from "./responder/Announcer.ts";
import { ConflictRate } from "./responder/ConflictRate.ts";
import { Prober } from "./responder/Prober.ts";
import { QueryResponse } from "./responder/QueryResponse.ts";
import { ARecord } from "./coder/records/ARecord.ts";
import type { NSECRecord } from "./coder/records/NSECRecord.ts";
import { OPTRecord } from "./coder/records/OPTRecord.ts";
import { PTRRecord } from "./coder/records/PTRRecord.ts";
import { SRVRecord } from "./coder/records/SRVRecord.ts";
import { TXTRecord } from "./coder/records/TXTRecord.ts";
import type { ResourceRecord } from "./coder/ResourceRecord.ts";
import { FakeClock } from "./fake-clock.helpers.ts";
import { FakeKernel, reachedNetwork } from "./fake-sockets.helpers.ts";

let clock: FakeClock;

const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;

const sentPacket: TimedSendResult = { interface: "en0", status: "fulfilled" };
// The rejected send result the real server resolves for a socket error, which makes a probe query or a goodbye fail when every send carries it.
const failedSend: TimedSendResult = { interface: "en0", reason: new Error("The fake server fails this send."), status: "rejected" };

// What the server tells of when it has opened a socket on an interface, which has every service that is not restricted elsewhere published again.
const interfaceAppeared: NetworkChange = { appeared: ["en1"], gained: [], lost: [] };

/* The fake server the advertisement rows drive. It binds no socket: it reports one, that of en0, on which every probe query and every packet reads as sent unless
 * a row overrides it.
 */
function makeChainServer() {
  return {
    getNetworkManager: mock.fn(() => networkManager),
    reachedNetwork,
    send: mock.fn<(...parameters: [unknown, string]) => Promise<TimedSendResult>>(async () => sentPacket),
    sendQueryBroadcast: mock.fn<(...parameters: [unknown, CiaoService]) => Promise<TimedSendResult[]>>(async () => [sentPacket]),
    shutdown: mock.fn(),
    socketNamesFor: () => ["en0"],
  };
}

type ChainServer = ReturnType<typeof makeChainServer>;

// The services the fake server sent probe queries for, by instance name, in the order the queries went out.
function probedNames(server: ChainServer): string[] {
  return server.sendQueryBroadcast.mock.calls.map(call => call.arguments[1].getFQDN().split(".")[0]);
}

/** The Responder internals the advertisement and answer rows read or drive directly. */
interface ChainResponder {
  advertisements: Map<CiaoService, { prober?: Prober }>;
  announcedServices: Map<string, CiaoService>;
  bound: Promise<void>;
  refCount: number;
  server: ChainServer;
  servicePointer: Map<string, string[]>;
  servicesWithRecordsOut: Map<CiaoService, Set<string>>;
  advertiseService(service: CiaoService, callback: PublishCallback): void;
  announce(service: CiaoService): void;
  answerQuestion(question: Question, askedOn: string): QueryResponse[];
  attempt(service: CiaoService, advertisement: object): Promise<void>;
  enqueueDelayedMulticastResponse(packet: DNSPacket, interfaceName: string, time: number): void;
  handleQuery(packet: DNSPacket, endpoint: EndpointInfo): void;
  handleResponse(packet: DNSPacket, endpoint: EndpointInfo): void;
  handleServiceRecordUpdate(service: CiaoService): void;
  namesToWithdraw(service: CiaoService): Set<string>;
  probe(service: CiaoService): Promise<void>;
  republishService(service: CiaoService, callback: PublishCallback, delayAnnounce?: boolean): void;
  shutdown(): Promise<void>;
  unpublishService(service: CiaoService, callback?: UnpublishCallback): Promise<void>;
}

/* Builds a Responder without running its constructor, which would bind sockets, so every field the constructor initializes is set here by hand: a field
 * left out reads as undefined on the fake where the real Responder always holds a value. Its sockets count as bound.
 */
function makeChainResponder(): { internals: ChainResponder; server: ChainServer } {
  const server = makeChainServer();
  const responder = Object.create(Responder.prototype) as Responder;

  Object.assign(responder, {
    advertisements: new Map(),
    announcedServices: new Map(),
    bound: Promise.resolve(),
    broadcastInterval: undefined,
    conflictRate: new ConflictRate(),
    delayedMulticastResponses: [],
    departures: 0,
    failedAttempts: new Map(),
    ignoreUnicastResponseFlag: undefined,
    optionsString: "",
    pendingUpdates: new Map(),
    refCount: 1,
    server,
    servicePointer: new Map(),
    servicesWithRecordsOut: new Map(),
    truncatedQueries: new Map(),
    updateRates: new WeakMap(),
  });

  return { internals: responder as unknown as ChainResponder, server };
}

/* Creates a service wired to the fake Responder through the internal events Responder.createService binds, every callback a publish or a republish hands
 * the Responder wrapped in a spy first, so a row can count how often each advertisement settled and with what. Its records hold no address unless a row
 * hands it a network manager whose interfaces do.
 */
function makeChainService(internals: ChainResponder, name: string, options: Partial<ServiceOptions> = {}, manager = networkManager):
{ callbacks: Mock<PublishCallback>[]; service: CiaoService } {
  const service = new CiaoService(manager, { name, port: 4711, type: "http", ...options });
  const callbacks: Mock<PublishCallback>[] = [];
  const recorded = (callback: PublishCallback): PublishCallback => {
    const spy = mock.fn(callback);

    callbacks.push(spy);
    return spy;
  };

  service.on(InternalServiceEvent.PUBLISH, (callback: PublishCallback) => internals.advertiseService(service, recorded(callback)));
  service.on(InternalServiceEvent.UNPUBLISH, (callback: UnpublishCallback) => internals.unpublishService(service, callback));
  service.on(InternalServiceEvent.REPUBLISH, (callback: PublishCallback) => internals.republishService(service, recorded(callback)));
  service.on(InternalServiceEvent.RECORD_UPDATE, () => internals.handleServiceRecordUpdate(service));

  return { callbacks, service };
}

/* Records, in order, each packet the fake server is given to announce or withdraw a service, and its own shutdown. A
 * packet reads as an announcement or a goodbye by the ttl of its type PTR, which a goodbye sets to zero, then as the service's instance name, then as
 * "with addresses" when it carries an A record. The packet of an update carries no type PTR and reads as "update". The send of an announcement or a goodbye settles
 * once the promise given does, and that of an update at once, as every send does without one.
 */
function recordTraffic(server: ChainServer, held?: Promise<void>): string[] {
  const traffic: string[] = [];

  server.send.mock.mockImplementation(async packet => {
    const records = [...(packet as DNSPacket).answers.values()];
    const typePTR = records.find(record => record.type === RType.PTR) as PTRRecord | undefined;

    if (!typePTR) {
      traffic.push("update " + records[0].name.split(".")[0]);
      return { interface: "en0", status: "fulfilled" };
    }

    traffic.push((typePTR.ttl === 0 ? "goodbye " : "announcement ") + typePTR.ptrName.split(".")[0]
      + (records.some(record => record.type === RType.A) ? " with addresses" : ""));
    await held;
    return { interface: "en0", status: "fulfilled" };
  });
  server.shutdown.mock.mockImplementation(() => {
    traffic.push("server shut down");
  });

  return traffic;
}

// The Responder built by its own constructor, which the entry point keeps to itself.
const Constructed = Responder as unknown as new (options?: MDNSServerOptions) => {
  bound: Promise<void>;
  server: MDNSServer;
  createService: Responder["createService"];
  shutdown: Responder["shutdown"];
};

/* Stands in for every UDP socket a Responder built by its own constructor opens, and hands each datagram one is given to the function passed, decoded, with the
 * address that names the interface it goes out on. The send settles when that function calls back. A row has the sockets hear a packet through the kernel returned.
 */
function standInForSockets(send: (packet: DNSPacket, on: string, done: (error?: Error) => void) => void): FakeKernel {
  return new FakeKernel({
    send: ({ message, on }, done) => send(DNSPacket.decode({ address: "192.0.2.5", family: "IPv4", port: MDNSServer.MDNS_PORT }, message), on, done),
  });
}

interface Settlement {
  reason?: unknown;
  state: "pending" | "rejected" | "resolved";
}

// Records how a promise settles, so a row asserts the outcome without awaiting a promise that a defect would leave pending for good.
function track(promise: Promise<unknown>): Settlement {
  const settlement: Settlement = { state: "pending" };

  promise.then(() => {
    settlement.state = "resolved";
  }, reason => {
    settlement.reason = reason;
    settlement.state = "rejected";
  });

  return settlement;
}

// Has the server fail every packet of the announcement that comes next, so that fails with the last of them, 3 seconds after the first.
function failNextAnnouncement(server: ChainServer): void {
  const sent = server.send.mock.callCount();

  for (let packet = 0; packet < Announcer.STEP_REPETITIONS; packet++) {
    server.send.mock.mockImplementationOnce(async () => failedSend, sent + packet);
  }
}

// Runs the promise jobs already queued and the ones they queue in turn, firing no timer, as the event loop does before its next timer.
async function drainJobs(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await Promise.resolve();
  }
}

// Acts after the given number of promise jobs, and at once, in the caller's own job, for none.
async function afterJobs(jobs: number, act: () => void): Promise<void> {
  for (let i = 0; i < jobs; i++) {
    await Promise.resolve();
  }

  act();
}

// Runs the action in the call that settles the announcer's promise, right after it, and so ahead of every handler waiting on that promise.
function settleThen(announcer: Announcer, settling: "promiseReject" | "promiseResolve", act: () => void): void {
  const settlers = announcer as unknown as Record<typeof settling, (value?: unknown) => void>;
  const settle = settlers[settling];

  settlers[settling] = value => {
    settlers[settling] = settle;
    settle(value);
    act();
  };
}

// Moves the fake clock, running every timer that falls due and the promise jobs between them.
async function advance(milliseconds: number): Promise<void> {
  await clock.advanceWithJobs(milliseconds);
  await drainJobs();
}

/* A service announced on a Responder built without its constructor, as the answer rows read it: its records are built from an interface map holding en0
 * with the addresses given, and the Responder's pointers name the service and its subtype as announcing it records them. A question is asked on the
 * interface given, en0 unless a row names another, such as en0's IPv6 socket "en0/6".
 */
function makeAnsweringResponder(addresses: Partial<NetworkInterface>, askedOn = "en0"):
{ answer: (name: string, type: QType) => DNSPacket[]; internals: ChainResponder; service: CiaoService } {
  const en0: NetworkInterface = { name: "en0", loopback: false, mac: "00:00:5e:00:53:01", ...addresses };
  const manager = { getInterfaceMap: () => new Map([[ en0.name, en0 ]]) } as unknown as NetworkManager;
  const service = new CiaoService(manager, { name: "Kitchen", port: 4711, subtypes: ["primary"], type: "hap" });
  const { internals } = makeChainResponder();

  service.rebuildServiceRecords();
  internals.announcedServices.set(service.getLowerCasedFQDN(), service);
  internals.servicePointer.set(Responder.SERVICE_TYPE_ENUMERATION_NAME, [service.getLowerCasedTypePTR()]);
  internals.servicePointer.set(service.getLowerCasedTypePTR(), [service.getLowerCasedFQDN()]);

  for (const subtypePTR of service.getLowerCasedSubtypePTRs() ?? []) {
    internals.servicePointer.set(subtypePTR, [service.getLowerCasedFQDN()]);
  }

  const answer = (name: string, type: QType): DNSPacket[] => internals.answerQuestion(new Question(name, type, false), askedOn)
    .map(response => response.asPacket());

  return { answer, internals, service };
}

// The types of a section's records, in the order the response holds them.
function typesOf(records: Map<string, ResourceRecord>): RType[] {
  return [...records.values()].map(record => record.type);
}

// The types the bitmap of a section's NSEC record for the name lists, or undefined when the section holds no NSEC record for it.
function nsecTypesOf(records: Map<string, ResourceRecord>, name: string): RType[] | undefined {
  const record = [...records.values()].find(candidate => candidate.type === RType.NSEC && candidate.name === name) as NSECRecord | undefined;

  return record?.rrTypeWindows.flatMap(window => window.rrtypes);
}

// Advertises a service and runs the clock past its probing and its last announcement, so it ends ANNOUNCED. The packets sent so far count for nothing.
async function makeAnnouncedChainService(internals: ChainResponder, name: string): Promise<{ callbacks: Mock<PublishCallback>[]; service: CiaoService }> {
  const made = makeChainService(internals, name);

  void made.service.advertise();
  await advance(4000);
  assert.equal(made.service.serviceState, ServiceState.ANNOUNCED);
  internals.server.send.mock.resetCalls();

  return made;
}

describe("Responder", () => {
  describe("delayed multicast responses", () => {
    afterEach(() => {
      mock.reset();
    });

    it("logs a failed send instead of throwing out of the timer", () => {
      // The delayed send runs from a timer, so anything other than a missing interface used to be
      // re-thrown there - an uncaught exception, and the end of the host process
      const clock = new FakeClock();
      const warn = mock.method(console, "warn", () => { /* swallow */ });
      const { answer, internals, service } = makeAnsweringResponder({ ipv4: "192.0.2.1" });
      const [packet] = answer(service.getTypePTR(), QType.PTR);

      Object.assign(internals, {
        server: {
          sendResponse: () => {
            throw new Error("Cannot send packets before server is not bound!");
          },
        },
      });
      internals.enqueueDelayedMulticastResponse(packet, "en0", 0);

      assert.doesNotThrow(() => clock.advance(200));
      assert.equal(warn.mock.calls[0].arguments.length, 1);
      assert.match(warn.mock.calls[0].arguments[0], /Failed to send a delayed response on en0: Cannot send packets before server is not bound!/);
    });

    it("carry the answers for sixty services to a browse that states a payload size of 65535 octets, in packets that are each sent, with no warning", async () => {
      const en0: NetworkInterface = {
        name: "en0", loopback: false, mac: "00:00:5e:00:53:01", ip4Netmask: "255.255.255.0", ipv4: "192.0.2.5", ipv4Netaddress: "192.0.2.0",
      };
      const browse = new DNSPacket({ additionals: [new OPTRecord(65535)], questions: [new Question("_hap._tcp.local.", QType.PTR)], type: PacketType.QUERY });
      const sent: DNSPacket[] = [];
      const warn = mock.method(console, "warn", () => { /* swallow */ });

      clock = new FakeClock();
      mock.method(Math, "random", () => 0);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mock.method(NetworkManager.prototype as any, "getCurrentNetworkInterfaces", async () => new Map([[ en0.name, en0 ]]));

      // The server is the real one, as it is what refuses a packet past the 9000 octets of RFC 6762 17.
      const kernel = standInForSockets((packet, _on, done) => {
        sent.push(packet);
        done();
      });
      const responder = new Constructed();

      for (let index = 0; index < 60; index++) {
        void responder.createService({ name: "Kitchen " + index, port: 4711 + index, txt: { a: "1" }, type: "hap" }).advertise();
      }
      // The services are probed together for 750 ms and announced for three seconds more.
      await advance(4000);
      sent.length = 0;

      kernel.multicast(browse.encode(), { address: "192.0.2.9" }, en0.ipv4!);
      await advance(500);
      assert.equal(new Set(sent.flatMap(packet => [...packet.answers.keys()])).size, 60);
      assert.equal(warn.mock.callCount(), 0);
    });
  });

  describe("periodic broadcasts", () => {
    beforeEach(() => {
      clock = new FakeClock();
    });

    afterEach(() => {
      mock.reset();
    });

    // A responder whose server holds the named sockets of one dual-stack interface and answers each question with a fresh PTR response. A send
    // naming a socket the server does not hold throws, as the server's own send does.
    function broadcastOn(bound: string[], typePTRs = ["_hap._tcp.local."]) {
      const networkInterface = { name: "eth0", loopback: false, mac: "00:00:00:00:00:00", ipv4: "192.168.1.2", ipv4Netaddress: "192.168.1.0", ipv6: "fe80::1" };
      const sendResponse = mock.fn((packet: unknown, name: string) => {
        if (!bound.includes(name)) {
          throw new Error("Could not find socket for given network interface '" + name + "'");
        }
      });
      const responder = Object.create(Responder.prototype) as Responder;
      /* eslint-disable @typescript-eslint/no-explicit-any */
      (responder as any).server = {
        getNetworkManager: () => ({ getInterfaceMap: () => new Map([[networkInterface.name, networkInterface]]) }),
        getBoundInterfaceNames: () => bound.values(),
        sendResponse,
      };
      (responder as any).announcedServices = new Map(typePTRs.map((typePTR, index) => [ "service" + index, { getTypePTR: () => typePTR }]));
      const answerQuestion = mock.fn((question: Question) => {
        const response = new QueryResponse();
        response.addAnswer(new PTRRecord(question.name, "Test." + question.name));
        return [response];
      });
      (responder as any).answerQuestion = answerQuestion;
      const broadcast = () => (responder as any).handlePeriodicBroadcasts();
      const endResponder = () => {
        (responder as any).shutdownPromise = Promise.resolve();
      };
      /* eslint-enable @typescript-eslint/no-explicit-any */
      return { answerQuestion, broadcast, endResponder, sendResponse };
    }

    it("asks itself for every announced service type once, whatever the type", () => {
      const { answerQuestion, broadcast, sendResponse } = broadcastOn(["eth0"], [ "_http._tcp.local.", "_hap._tcp.local.", "_http._tcp.local." ]);

      broadcast();

      assert.deepEqual(answerQuestion.mock.calls.map(call => call.arguments[0].name), [ "_http._tcp.local.", "_hap._tcp.local." ]);
      assert.ok(sendResponse.mock.callCount() > 0);
    });

    it("sends nothing while no service is announced", () => {
      const { broadcast, sendResponse } = broadcastOn(["eth0"], []);

      broadcast();

      assert.equal(sendResponse.mock.callCount(), 0);
    });

    it("sends on the IPv6 socket of an interface whose IPv4 socket is not bound", () => {
      const { broadcast, sendResponse } = broadcastOn(["eth0/6"]);

      assert.doesNotThrow(broadcast);
      assert.ok(sendResponse.mock.callCount() > 0);
      assert.deepEqual(sendResponse.mock.calls.map(call => call.arguments[1]), sendResponse.mock.calls.map(() => "eth0/6"));
    });

    it("sends on the IPv4 socket of an interface whose IPv4 and IPv6 sockets are bound", () => {
      const { broadcast, sendResponse } = broadcastOn(["eth0", "eth0/6"]);

      assert.doesNotThrow(broadcast);
      assert.ok(sendResponse.mock.callCount() > 0);
      assert.deepEqual(sendResponse.mock.calls.map(call => call.arguments[1]), sendResponse.mock.calls.map(() => "eth0"));
    });

    it("contains a run that throws and arms the next one, until the Responder is shut down", () => {
      const { answerQuestion, broadcast, endResponder, sendResponse } = broadcastOn(["eth0"]);

      answerQuestion.mock.mockImplementationOnce(() => {
        throw new Error("The question could not be answered.");
      });

      assert.doesNotThrow(broadcast);
      assert.equal(sendResponse.mock.callCount(), 0);
      assert.equal(clock.timerCount, 1);

      // The next run comes within 30 seconds and goes through.
      clock.advance(30000);
      assert.equal(sendResponse.mock.callCount(), 1);

      clock.clear();
      endResponder();
      broadcast();
      assert.equal(clock.timerCount, 0);
    });
  });

  // The Responder built by its own constructor, over a network manager whose reads of the interfaces the row answers.
  describe("start-up", () => {
    const en0: NetworkInterface = {
      name: "en0", loopback: false, mac: "00:00:5e:00:53:01", ip4Netmask: "255.255.255.0", ipv4: "192.0.2.5", ipv4Netaddress: "192.0.2.0",
    };
    let readInterfaces: Mock<() => Promise<Map<string, NetworkInterface>>>;

    beforeEach(() => {
      clock = new FakeClock();
      mock.method(Math, "random", () => 0);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      readInterfaces = mock.method(NetworkManager.prototype as any, "getCurrentNetworkInterfaces", async () => new Map());
    });

    afterEach(() => {
      mock.reset();
    });

    it("ends the wait for the sockets when they cannot be bound, with one warning", async () => {
      const warn = mock.method(console, "warn", () => { /* swallow */ });

      mock.method(MDNSServer.prototype, "bind", async () => {
        throw new Error("The sockets were refused.");
      });

      const responder = new Constructed();
      const bound = track(responder.bound);

      await advance(0);
      assert.deepEqual(bound, { state: "resolved" });
      assert.equal(warn.mock.callCount(), 1);
      assert.equal(warn.mock.calls[0].arguments.length, 1);
      assert.match(warn.mock.calls[0].arguments[0], /The sockets were refused\./);

      await responder.shutdown();
    });

    for (const first of [ "finds no interface", "fails" ]) {
      it(`binds and advertises on the interfaces a later check finds, when the first read ${first}`, async () => {
        // Every datagram the one socket is given to send, by whether it is a query or a response.
        const sent: PacketType[] = [];

        mock.method(console, "warn", () => { /* swallow */ });
        standInForSockets((packet, _on, done) => {
          sent.push(packet.type);
          done();
        });

        if (first === "fails") {
          readInterfaces.mock.mockImplementationOnce(async () => {
            throw new Error("The interfaces could not be read.");
          });
        }

        const log = mock.method(console, "log", () => { /* the line on the service being advertised at last */ });
        const responder = new Constructed();
        const service = responder.createService({ name: "Kitchen", port: 4711, type: "http" });
        const advertised = track(service.advertise());

        await advance(5000);
        assert.deepEqual([ advertised.state, service.serviceState ], [ "pending", ServiceState.UNANNOUNCED ]);
        assert.deepEqual([...responder.server.getBoundInterfaceNames()], []);

        readInterfaces.mock.mockImplementation(async () => new Map([[ en0.name, en0 ]]));
        await advance(15000);
        assert.deepEqual([...responder.server.getBoundInterfaceNames()], ["en0"]);
        assert.deepEqual(sent, [
          PacketType.QUERY, PacketType.QUERY, PacketType.QUERY, PacketType.RESPONSE, PacketType.RESPONSE, PacketType.RESPONSE,
        ]);
        assert.deepEqual([ advertised.state, service.serviceState, log.mock.callCount() ], [ "resolved", ServiceState.ANNOUNCED, 1 ]);

        const shutdown = track(responder.shutdown());

        await advance(10);
        assert.equal(shutdown.state, "resolved");
      });
    }
  });

  /* What the network sees when the TXT set of an announced service changes: the announcing step again, for the record that changed (RFC 6762 8.4). The rows run a
   * Responder built by its own constructor over stand-in sockets, so each reads the datagrams themselves: when each was sent, on which socket and what it
   * carries. en0 holds an address of either family and a socket for each, and en1 an IPv4 address alone.
   *
   * A row counts from the service's last announcement. An update waits 50 ms for further ones, and the announcer's first timer has no delay, which the clock
   * makes a millisecond, so the first packet of an update made at once goes out at 51.
   */
  describe("an update of the TXT set", () => {
    type Sent = [ at: number, on: string, contents: string ];

    const en0: NetworkInterface = {
      name: "en0", loopback: false, mac: "00:00:5e:00:53:01", ip4Netmask: "255.255.255.0", ipv4: "192.0.2.5", ipv4Netaddress: "192.0.2.0", ipv6: "fe80::5",
    };
    const en1: NetworkInterface = {
      name: "en1", loopback: false, mac: "00:00:5e:00:53:02", ip4Netmask: "255.255.255.0", ipv4: "198.51.100.5", ipv4Netaddress: "198.51.100.0",
    };
    const en2: NetworkInterface = { ...en1, name: "en2", ipv4: "203.0.113.5", ipv4Netaddress: "203.0.113.0" };
    const socketNames: Record<string, string> = { "192.0.2.5": "en0", "198.51.100.5": "en1", "203.0.113.5": "en2", "fe80::5%en0": "en0/6" };
    const everySocket = [ "en0", "en0/6", "en1" ];

    // One packet of an update on each socket named, with the TXT record holding "a" with the value given.
    const update = (at: number, value: string, names = everySocket): Sent[] => names.map(name => [ at, name, "TXT(a=" + value + ") | NSEC" ]);
    // The announcing step of an update: its first packet at the time given, and the others 1 and 3 seconds after it.
    const step = (at: number, value: string, names = everySocket): Sent[] => [ at, at + 1000, at + 3000 ].flatMap(time => update(time, value, names));
    // One packet of every record of the service on each socket, each with the addresses of its interface.
    const everyRecord = (at: number, value: string, names = everySocket): Sent[] => names.map(name =>
      [ at, name, "PTR SRV TXT(a=" + value + ") PTR A " + (name.startsWith("en0") ? "AAAA " : "") + "| NSEC NSEC" ]);
    const goodbye = (at: number, value: string): Sent[] => everySocket.map(name =>
      [ at, name, "goodbye PTR SRV TXT(a=" + value + ") A " + (name === "en1" ? "" : "AAAA ") + "| NSEC NSEC" ]);

    // Every datagram since the time the row counts from.
    let datagrams: { at: number; on: string; packet: DNSPacket }[];
    let start: number;
    // Answers for a send where a row sets it. Without it each send goes through at once.
    let settleSend: ((done: (error?: Error) => void) => void) | undefined;
    let kernel: FakeKernel;
    let readInterfaces: Mock<() => Promise<Map<string, NetworkInterface>>>;

    // A packet by the types of its answers and of its additionals, a TXT record with its strings, and "goodbye" ahead of a packet whose every ttl is zero.
    function contentsOf(packet: DNSPacket): string {
      const records = [ ...packet.answers.values(), ...packet.additionals.values() ];
      const section = (held: Map<string, ResourceRecord>): string => [...held.values()]
        .map(record => dnsTypeToString(record.type) + (record instanceof TXTRecord ? "(" + record.txt.join(" ") + ")" : "")).join(" ");

      return (records.every(record => record.ttl === 0) ? "goodbye " : "") + section(packet.answers) + " | " + section(packet.additionals);
    }

    const sentQueries = (): number[] => datagrams.filter(({ on, packet }) => on === "en0" && packet.type === PacketType.QUERY).map(({ at }) => at);
    const sentResponses = (): Sent[] => datagrams.filter(({ packet }) => packet.type === PacketType.RESPONSE)
      .map(({ at, on, packet }) => [ at, on, contentsOf(packet) ]);

    function countFromNow(): void {
      datagrams.length = 0;
      start = Date.now();
    }

    beforeEach(() => {
      clock = new FakeClock();
      datagrams = [];
      start = Date.now();
      settleSend = undefined;
      mock.method(Math, "random", () => 0);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      readInterfaces = mock.method(NetworkManager.prototype as any, "getCurrentNetworkInterfaces", async () => new Map([[ en0.name, en0 ], [ en1.name, en1 ]]));
      kernel = standInForSockets((packet, address, done) => {
        datagrams.push({ at: Date.now() - start, on: socketNames[address], packet });
        if (settleSend) {
          settleSend(done);
        } else {
          done();
        }
      });
    });

    afterEach(() => {
      mock.reset();
    });

    // A service just told to advertise, with "a" at 1: its probes go out at 0, 250 and 500 ms, and its announcements at 751, 1751 and 3751.
    function advertising(options: Partial<ServiceOptions> = {}): { responder: InstanceType<typeof Constructed>; service: CiaoService } {
      const responder = new Constructed({ advertiseIpv6: true });
      const service = responder.createService({ name: "Kitchen", port: 4711, txt: { a: "1" }, type: "hap", ...options });

      void service.advertise();
      return { responder, service };
    }

    async function announced(options?: Partial<ServiceOptions>): Promise<{ responder: InstanceType<typeof Constructed>; service: CiaoService }> {
      const made = advertising(options);

      await advance(3751);
      assert.equal(made.service.serviceState, ServiceState.ANNOUNCED);
      countFromNow();
      return made;
    }

    // Has the IPv4 socket of en0 receive a response of another host.
    function hear(...answers: ResourceRecord[]): void {
      kernel.multicast(new DNSPacket({ answers, type: PacketType.RESPONSE }).encode(), { address: "192.0.2.9" }, "192.0.2.5");
    }

    // Has the service hear its own SRV record with a ttl under half its own, which it answers with one packet of every record to correct the ttl.
    const hearLowTTL = (service: CiaoService, ttl = 10): void => hear(new SRVRecord(service.getFQDN(), service.getHostname(), 4711, true, ttl));
    const change = (service: CiaoService): void => service.updateTxt({ a: "2" });

    it("goes out as the announcing step of the TXT record, at 0, 1 and 3 seconds, on every socket", async () => {
      const { service } = await announced();

      service.updateTxt({ a: "2" });
      await advance(3050);
      assert.equal(service.serviceState, ServiceState.ANNOUNCING);

      await advance(1);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);

      await advance(10000);
      assert.deepEqual(sentResponses(), step(51, "2"));
      assert.deepEqual(sentQueries(), []);
    });

    it("carries each record with its whole ttl and the cache-flush bit, in a response whose TC bit is clear", async () => {
      const { service } = await announced();

      service.updateTxt({ a: "2" });
      await advance(51);

      const [{ packet }] = datagrams;

      assert.deepEqual([ ...packet.answers.values(), ...packet.additionals.values() ].map(({ flushFlag, name, ttl, type }) => ({ flushFlag, name, ttl, type })), [
        { flushFlag: true, name: service.getFQDN(), ttl: 4500, type: RType.TXT }, { flushFlag: true, name: service.getFQDN(), ttl: 4500, type: RType.NSEC },
      ]);
      assert.deepEqual(packet.flags, { authoritativeAnswer: true });
    });

    it("goes out on the interfaces its service is restricted to and on no other", async () => {
      const { service } = await announced({ restrictedAddresses: ["en1"] });

      service.updateTxt({ a: "2" });
      await advance(10000);
      assert.deepEqual(sentResponses(), step(51, "2", ["en1"]));
    });

    for (const silent of [ false, true ]) {
      it(`made of several calls within 50 ms of the first is announced once, with the last of them (that one silent: ${silent})`, async () => {
        const { service } = await announced();

        for (const value of [ "2", "3", "4" ]) {
          service.updateTxt({ a: value }, silent && value === "4");
          await advance(20);
        }
        await advance(10000);
        assert.deepEqual(sentResponses(), step(51, "4"));
      });
    }

    it("that changes nothing announces nothing, and neither does the set of an update already announced", async () => {
      const { service } = await announced();

      service.updateTxt({ a: "1" });
      await advance(1000);
      assert.deepEqual(sentResponses(), []);

      service.updateTxt({ a: "2" });
      await advance(1000);
      // The step is under way, and passing its set again neither starts it over nor adds to it.
      service.updateTxt({ a: "2" });
      await advance(5000);
      service.updateTxt({ a: "2" });
      await advance(5000);
      assert.deepEqual(sentResponses(), step(1051, "2"));
    });

    it("that holds the same entries in another order is announced", async () => {
      const { service } = await announced({ txt: { a: "1", b: "2" } });

      service.updateTxt({ b: "2", a: "1" });
      await advance(51);
      assert.deepEqual(sentResponses(), everySocket.map(name => [ 51, name, "TXT(b=2 a=1) | NSEC" ]));
    });

    it("made silently sends nothing, and the next call that is not silent announces the set, though it changes nothing", async () => {
      const { service } = await announced();

      service.updateTxt({ a: "2" }, true);
      await advance(1000);
      assert.deepEqual(sentResponses(), []);
      assert.deepEqual(service.txtRecord().txt.map(String), ["a=2"]);

      service.updateTxt({ a: "2" });
      await advance(10000);
      assert.deepEqual(sentResponses(), step(1051, "2"));
    });

    it("to a set that takes a packet to itself is sent alone in it, without the NSEC record", async () => {
      const { service } = await announced();

      service.updateTxt(Object.fromEntries(Array.from({ length: 9 }, (_, index) => [ "key" + index, "x".repeat(195) ])));
      await advance(10000);
      assert.deepEqual(sentResponses().map(([ at, on, contents ]) => [ at, on, contents.replace(/\(.*\)/, "") ]),
        [ 51, 1051, 3051 ].flatMap(at => everySocket.map(name => [ at, name, "TXT | " ])));
    });

    // Questions are answered with a set from the call that brings it, so other hosts can hold it though it was never announced.
    for (const silent of [ true, false ]) {
      it(`that puts back the announced set after another one stood in its place is announced (the other silent: ${silent})`, async () => {
        const { service } = await announced();

        service.updateTxt({ a: "2" }, silent);
        service.updateTxt({ a: "1" });
        await advance(10000);
        assert.deepEqual(sentResponses(), step(51, "1"));
      });
    }

    it("that arrives while the step of an older one is under way starts the step again, and the older one sends nothing more", async () => {
      const { service } = await announced();

      service.updateTxt({ a: "2" });
      await advance(500);
      service.updateTxt({ a: "3" });
      await advance(10000);
      assert.deepEqual(sentResponses(), [ ...update(51, "2"), ...step(551, "3") ]);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
    });

    for (const [ outcome, error ] of [ [ "go out", undefined ], [ "all fail", new Error("The send failed.") ] ] satisfies [string, Error | undefined][]) {
      it(`that arrives while the first packets of an older one are being sent has a whole step of its own, whether they ${outcome}`, async () => {
        const log = mock.method(console, "log", () => { /* swallow */ });
        const held: ((error?: Error) => void)[] = [];
        const { service } = await announced();

        settleSend = done => held.push(done);
        service.updateTxt({ a: "2" });
        await advance(60);
        service.updateTxt({ a: "3" });
        await advance(20);

        settleSend = undefined;
        for (const done of held) {
          done(error);
        }
        await advance(10000);
        assert.deepEqual(sentResponses(), [ ...update(51, "2"), ...step(111, "3") ]);
        // The older step had not failed when it was taken over, as its next packet could have got through.
        assert.equal(log.mock.callCount(), 0);
      });
    }

    it("carries a silent change made while its step is under way in the packets that follow, and the change is owed its own step after that", async () => {
      const { service } = await announced();

      service.updateTxt({ a: "2" });
      await advance(500);
      service.updateTxt({ a: "3" }, true);
      await advance(9500);
      assert.deepEqual(sentResponses(), [ ...update(51, "2"), ...update(1051, "3"), ...update(3051, "3") ]);

      countFromNow();
      service.updateTxt({ a: "3" });
      await advance(10000);
      assert.deepEqual(sentResponses(), step(51, "3"));
    });

    it("arms no timer that holds the process open, from its wait to its last packet", async () => {
      const { service } = await announced();
      const arm = globalThis.setTimeout as unknown as Mock<typeof setTimeout>;
      const armedBefore = arm.mock.callCount();

      service.updateTxt({ a: "2" });
      await advance(5000);

      const armed = arm.mock.calls.slice(armedBefore).map(call => call.result!);

      assert.ok(armed.length > 0);
      assert.deepEqual(armed.filter(timer => timer.hasRef()), []);
    });

    for (const [ label, at ] of [ [ "being probed", 100 ], [ "about to send its first announcement", 750 ] ] satisfies [string, number][]) {
      it(`of a service ${label} is carried by that announcement, and has no step of its own`, async () => {
        const { service } = advertising();

        await advance(at);
        service.updateTxt({ a: "2" });
        await advance(15000);
        assert.deepEqual(sentResponses(), [ 751, 1751, 3751 ].flatMap(time => everyRecord(time, "2")));
      });
    }

    it("that arrives after the first packet of the service's announcement is carried by the rest of it, and has its own step a second after that has "
      + "settled", async () => {
      const { service } = advertising();

      await advance(1000);
      service.updateTxt({ a: "2" });
      // Another one joins the wait for the announcement rather than adding a step.
      await advance(1000);
      service.updateTxt({ a: "3" });
      await advance(15000);
      assert.deepEqual(sentResponses(), [ ...everyRecord(751, "1"), ...everyRecord(1751, "2"), ...everyRecord(3751, "3"), ...step(4752, "3") ]);
    });

    it("that waits for the service's announcement is carried by the next one when that announcement fails", async () => {
      const { service } = advertising();

      await advance(750);
      settleSend = done => done(new Error("The send failed."));
      await advance(250);
      service.updateTxt({ a: "2" });
      await advance(3000);
      settleSend = undefined;
      await advance(15000);
      // The announcement fails with its last packet, and the service is probed again 2 seconds after it.
      assert.deepEqual(sentResponses(), [ ...everyRecord(751, "1"), ...[ 1751, 3751, 6503, 7503, 9503 ].flatMap(at => everyRecord(at, "2")) ]);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
    });

    it("that waits for the service's announcement to settle sends nothing when the service is withdrawn first", async () => {
      const { service } = advertising();

      await advance(1000);
      service.updateTxt({ a: "2" });
      await advance(100);
      void service.end();
      await advance(10000);
      assert.deepEqual(sentResponses(), [ ...everyRecord(751, "1"), ...goodbye(1100, "2") ]);
      assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
    });

    for (const first of [ "ttl", "update" ]) {
      it(`takes over the packet correcting a ttl that waits, whose place the first of its own takes (the first of them: the ${first})`, async () => {
        const { service } = await announced();

        for (const act of first === "ttl" ? [ hearLowTTL, change ] : [ change, hearLowTTL ]) {
          act(service);
        }
        await advance(10000);
        // It leaves once the last packet that announced the service is a second old, as the one correcting the ttl would have.
        assert.deepEqual(sentResponses(), [ ...everyRecord(1000, "2"), ...update(2000, "2"), ...update(4000, "2") ]);
      });
    }

    it("that the packet correcting a ttl carries while it still waits for further ones has its own step all the same", async () => {
      const { service } = await announced();

      hearLowTTL(service);
      await advance(970);
      change(service);
      await advance(10000);
      assert.deepEqual(sentResponses(), [ ...everyRecord(1000, "2"), ...step(1021, "2") ]);
    });

    for (const [ outcome, error ] of [ [ "has gone out", undefined ], [ "has failed", new Error("The send failed.") ] ] satisfies [string, Error | undefined][]) {
      it(`that arrives while a packet correcting a ttl is being sent goes out a second after that packet ${outcome}`, async () => {
        const warn = mock.method(console, "warn", () => { /* swallow */ });
        const held: ((error?: Error) => void)[] = [];
        const { service } = await announced();

        settleSend = done => held.push(done);
        hearLowTTL(service);
        await advance(1000);
        service.updateTxt({ a: "2" });
        await advance(100);
        assert.deepEqual(sentResponses(), everyRecord(1000, "1"));

        settleSend = undefined;
        for (const done of held) {
          done(error);
        }
        await advance(10000);
        assert.deepEqual(sentResponses(), [ ...everyRecord(1000, "1"), ...step(2101, "2") ]);
        assert.equal(warn.mock.callCount(), error ? 1 : 0);
      });
    }

    it("whose every send fails is reported once and not tried again, and the next call announces the set, though it changes nothing", async () => {
      const log = mock.method(console, "log", () => { /* swallow */ });
      const { service } = await announced();

      settleSend = done => done(new Error("The send failed."));
      service.updateTxt({ a: "2" });
      await advance(10000);
      assert.deepEqual(sentResponses(), step(51, "2"));
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
      assert.deepEqual(log.mock.calls.map(call => call.arguments), [[
        "[Kitchen._hap._tcp.local.] failed to broadcast records update: The announcement reached no network:"
          + everySocket.map(name => "\n- Failed to send packet on interface " + name + ": The send failed.").join(""),
      ]]);

      settleSend = undefined;
      countFromNow();
      service.updateTxt({ a: "2" });
      await advance(10000);
      assert.deepEqual(sentResponses(), step(51, "2"));
    });

    it("that fails on one socket alone sends the rest of its step", async () => {
      const { service } = await announced();
      let sends = 0;

      settleSend = done => done(sends++ === 0 ? new Error("The send failed.") : undefined);
      service.updateTxt({ a: "2" });
      await advance(10000);
      assert.deepEqual(sentResponses(), step(51, "2"));
    });

    it("whose packet cannot be built is reported and leaves the service announced, without throwing out of the timer", async () => {
      const log = mock.method(console, "log", () => { /* swallow */ });
      const { service } = await announced();

      mock.method(DNSPacket, "createDNSResponsePacketsFromRRSet", () => {
        throw new Error("The packet could not be built.");
      });
      service.updateTxt({ a: "2" });
      await advance(10000);
      assert.deepEqual(log.mock.calls.map(call => call.arguments), [["[Kitchen._hap._tcp.local.] failed to broadcast records update: The packet could not be built."]]);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
      assert.deepEqual(sentResponses(), []);
    });

    // Announces ten updates 100 ms apart, the last with "a" at 9, and leaves the row half a second into the step of the last.
    async function spendEveryCredit(service: CiaoService): Promise<void> {
      for (let value = 0; value < 10; value++) {
        service.updateTxt({ a: String(value) });
        await advance(100);
      }
      await advance(451);
    }

    it("past ten in a minute waits for up to six seconds and goes out once, with the newest set, which questions are answered with meanwhile", async () => {
      const { service } = await announced();

      await spendEveryCredit(service);
      assert.deepEqual(sentResponses(), Array.from({ length: 10 }, (_, value) => update(value * 100 + 51, String(value))).flat());

      // The step under way for the last set announced goes on, and carries what the service holds by then.
      service.updateTxt({ a: "10" });
      await advance(1000);
      service.updateTxt({ a: "11" });
      kernel.multicast(new DNSPacket({ questions: [new Question(service.getFQDN(), QType.TXT)], type: PacketType.QUERY }).encode(),
        { address: "192.0.2.9" }, "192.0.2.5");
      await advance(20000);

      // The first credit was spent at 50, so the next one is there at 6050.
      assert.deepEqual(sentResponses().slice(30), [ ...update(1951, "10"), [ 2451, "en0", "TXT(a=11) | NSEC" ], ...update(3951, "11"), ...step(6051, "11") ]);
    });

    it("that the service's announcement carried counts for nothing towards the rate, so the ten after it go out at once", async () => {
      const { service } = advertising();

      // The service is ANNOUNCING by now, and its first announcement goes out a millisecond later.
      await advance(750);
      service.updateTxt({ a: "2" });
      await advance(3001);
      countFromNow();

      await spendEveryCredit(service);
      assert.deepEqual(sentResponses(), Array.from({ length: 10 }, (_, value) => update(value * 100 + 51, String(value))).flat());
    });

    it("past the rate leaves the updates of another service alone", async () => {
      const { responder, service } = await announced();
      const other = responder.createService({ name: "Pantry", port: 4712, txt: { a: "1" }, type: "hap" });

      void other.advertise();
      await advance(5000);
      await spendEveryCredit(service);
      service.updateTxt({ a: "10" });
      await advance(100);
      countFromNow();

      other.updateTxt({ b: "1" });
      await advance(51);
      assert.deepEqual(sentResponses().map(([ , , contents ]) => contents), everySocket.map(() => "TXT(b=1) | NSEC"));
    });

    it("waiting for its turn is dropped when the service is withdrawn, and advertising it again brings no further updates at once", async () => {
      const { service } = await announced();

      await spendEveryCredit(service);
      service.updateTxt({ a: "10" });
      await advance(100);
      countFromNow();

      const ended = track(service.end());

      await advance(1);
      assert.equal(ended.state, "resolved");
      assert.equal(clock.timerCount, 2);

      void service.advertise();
      await advance(3752);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
      // The first credit was spent 1501 ms before the end, so the next one is there 4499 ms after it, 746 ms into the count that begins here.
      countFromNow();
      service.updateTxt({ a: "11" });
      await advance(5000);
      assert.deepEqual(sentResponses(), step(747, "11"));
    });

    // A ttl of zero says that a record is given up (RFC 6762 10.1), and any host can say so of one of ours.
    for (const ttl of [ 10, 0 ]) {
      it("has the next packet of its step carry every record when a ttl of " + ttl + " is heard for one of them, and sends no packet more", async () => {
        const { service } = await announced();

        service.updateTxt({ a: "2" });
        await advance(500);
        hearLowTTL(service, ttl);
        hearLowTTL(service, ttl);
        await advance(1000);
        hearLowTTL(service, ttl);
        await advance(10000);
        assert.deepEqual(sentResponses(), [ ...update(51, "2"), ...everyRecord(1051, "2"), ...everyRecord(3051, "2") ]);
      });
    }

    // The last packet of every record is 51 ms old as the step begins, and another one that soon would multicast each record twice within a second (RFC 6762 6).
    it("begins its step with the set alone when a ttl is heard too low as its first packet is about to leave, and has the second carry every record", async () => {
      const { service } = await announced();

      service.updateTxt({ a: "2" });
      await advance(50);
      hearLowTTL(service);
      await advance(10000);
      assert.deepEqual(sentResponses(), [ ...update(51, "2"), ...everyRecord(1051, "2"), ...update(3051, "2") ]);
    });

    it("takes over a step that has a ttl to correct with a packet of every record, a second after the last packet of that step", async () => {
      const { service } = await announced();

      service.updateTxt({ a: "2" });
      await advance(100);
      hearLowTTL(service);
      await advance(100);
      service.updateTxt({ a: "3" });
      await advance(10000);
      assert.deepEqual(sentResponses(), [ ...update(51, "2"), ...everyRecord(1051, "3"), ...update(2051, "3"), ...update(4051, "3") ]);
    });

    it("leaves advertise() refused as on any announced service, and its step goes on", async () => {
      const { service } = await announced();

      service.updateTxt({ a: "2" });
      await advance(500);

      const advertised = track(service.advertise());

      await advance(10000);
      assert.equal(advertised.state, "rejected");
      assert.match(String(advertised.reason), /Can't publish a service that is already announced/);
      assert.deepEqual(sentResponses(), step(51, "2"));
    });

    for (const [ label, withdraw ] of [
      [ "end()", service => service.end() ],
      [ "destroy()", service => service.destroy() ],
      [ "shutdown()", (_, responder) => responder.shutdown() ],
    ] satisfies [string, (service: CiaoService, responder: InstanceType<typeof Constructed>) => Promise<void>][]) {
      for (const [ moment, at, before ] of [ [ "waiting", 20, [] ], [ "under way", 500, update(51, "2") ] ] satisfies [string, number, Sent[]][]) {
        it(`that is ${moment} when ${label} withdraws the service sends nothing after the goodbye, and leaves no timer`, async () => {
          const { responder, service } = await announced();

          // The second call joins the wait of the first.
          service.updateTxt({ a: "0" });
          await advance(10);
          service.updateTxt({ a: "2" });
          await advance(at - 10);

          const withdrawn = track(withdraw(service, responder));

          await advance(1);
          assert.equal(withdrawn.state, "resolved");
          // What is left is the check of the interfaces and the clean-up of the packets sent, which end with the server.
          assert.equal(clock.timerCount, label === "shutdown()" ? 0 : 2);

          await advance(10000);
          assert.deepEqual(sentResponses(), [ ...before, ...goodbye(at, "2") ]);
          assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
        });
      }
    }

    // The announcement leaves once the probe is over, and once the last packet that announced the service is a second old, for which the goodbye does not count.
    for (const [ moment, at, before, first ] of [ [ "waiting", 20, [], 1000 ], [ "under way", 500, update(51, "2"), 1251 ] ] satisfies
      [string, number, Sent[], number][]) {
      it(`that is ${moment} when the service is withdrawn and advertised again is carried by that announcement alone`, async () => {
        const { service } = await announced();

        service.updateTxt({ a: "2" });
        await advance(at);
        void service.end();
        void service.advertise();
        await advance(15000);
        assert.deepEqual(sentQueries(), [ at, at + 250, at + 500 ]);
        assert.deepEqual(sentResponses(), [ ...before, ...goodbye(at, "2"), ...[ first, first + 1000, first + 3000 ].flatMap(time => everyRecord(time, "2")) ]);
      });
    }

    it("that arrives while the goodbye is being sent waits for the next announcement of the service", async () => {
      const held: (() => void)[] = [];
      const { service } = await announced();

      settleSend = done => held.push(done);
      void service.end();
      await advance(0);
      service.updateTxt({ a: "2" });
      await advance(100);

      settleSend = undefined;
      for (const done of held) {
        done();
      }
      await advance(900);
      assert.deepEqual(sentResponses(), goodbye(0, "1"));

      countFromNow();
      void service.advertise();
      await advance(15000);
      assert.deepEqual(sentResponses(), [ 751, 1751, 3751 ].flatMap(time => everyRecord(time, "2")));
    });

    // The interfaces are read every 15 seconds, the next time 11249 ms after the last announcement. The one that follows leaves once the probe is over, and once the
    // packet of the update is a second old.
    for (const [ moment, at, before, first ] of [ [ "waiting", 11230, [], 12001 ], [ "under way", 11000, update(11051, "2"), 12051 ] ] satisfies
      [string, number, Sent[], number][]) {
      it(`that is ${moment} when an interface appears gives way to the service being probed and announced again, which carries its set`, async () => {
        const { service } = await announced();

        await advance(at);
        readInterfaces.mock.mockImplementation(async () => new Map([[ en0.name, en0 ], [ en1.name, en1 ], [ en2.name, en2 ]]));
        service.updateTxt({ a: "2" });
        await advance(15000);
        assert.deepEqual(sentQueries(), [ 11250, 11500, 11750 ]);
        assert.deepEqual(sentResponses(), [ ...before, ...[ first, first + 1000, first + 3000 ].flatMap(time => everyRecord(time, "2", [ ...everySocket, "en2" ])) ]);
        assert.equal(service.serviceState, ServiceState.ANNOUNCED);
      });
    }

    it("goes on over the sockets left when an interface disappears during its step", async () => {
      const { service } = await announced();

      await advance(11000);
      readInterfaces.mock.mockImplementation(async () => new Map([[ en0.name, en0 ]]));
      service.updateTxt({ a: "2" });
      await advance(10000);
      assert.deepEqual(sentResponses(), [ ...update(11051, "2"), ...update(12051, "2", [ "en0", "en0/6" ]), ...update(14051, "2", [ "en0", "en0/6" ]) ]);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
    });

    for (const [ moment, at, before ] of [ [ "waiting", 20, [] ], [ "under way", 500, update(51, "2") ] ] satisfies [string, number, Sent[]][]) {
      it(`that is ${moment} when another host claims the name gives way to the service being probed and announced again, with no goodbye`, async () => {
        const { service } = await announced();

        service.updateTxt({ a: "2" });
        await advance(at);
        hear(new SRVRecord(service.getFQDN(), "other.local.", 9999, true));
        await advance(10000);
        assert.deepEqual(sentQueries(), [ at + 1001, at + 1251, at + 1501 ]);
        assert.deepEqual(sentResponses(), [ ...before, ...[ 1752, 2752, 4752 ].flatMap(time => everyRecord(at + time, "2")) ]);
      });
    }
  });

  // What the listeners createService registers do with the outcome of the Responder's own handlers, which these rows replace before the service is created.
  describe("a service's listeners", () => {
    const failure = new Error("The handler failed.");

    function serviceWith(handlers: { advertiseService?: () => void; unpublishService?: () => Promise<void> }): CiaoService {
      const { internals } = makeChainResponder();

      Object.assign(internals, handlers);
      return (internals as unknown as Responder).createService({ name: "Kitchen", port: 4711, type: "http" });
    }

    it("reject end() when the withdrawal rejects", async () => {
      await assert.rejects(serviceWith({ unpublishService: () => Promise.reject(failure) }).end(), error => error === failure);
    });

    it("reject end() with an Error when the withdrawal rejects with a reason that is none", async () => {
      await assert.rejects(serviceWith({ unpublishService: () => Promise.reject("no error") }).end(), new Error("no error"));
    });

    it("run the handler in the call that emits, and let what it throws through", async () => {
      const advertiseService = mock.fn(() => {
        throw failure;
      });
      const advertised = track(serviceWith({ advertiseService }).advertise());

      assert.equal(advertiseService.mock.callCount(), 1);
      await drainJobs();
      assert.deepEqual(advertised, { reason: failure, state: "rejected" });
    });
  });

  describe("goodbye for a hostname shared with another service (#20)", () => {
    function makeService(options: Partial<ServiceOptions>): CiaoService {
      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      return new CiaoService(networkManager, { name: "Living Room", type: "http", port: 4711, ...options });
    }

    /** Whether the goodbye for `leaving` withdraws its address records, while `remaining` has records out under the names given, or under both of its own. */
    function goodbyeWithdrawsAddressRecords(leaving: CiaoService, remaining?: CiaoService, names?: string[]): boolean {
      const { internals } = makeChainResponder();
      const bothNames = (service: CiaoService): string[] => [ service.getLowerCasedFQDN(), service.getLowerCasedHostname() ];

      internals.servicesWithRecordsOut.set(leaving, new Set(bothNames(leaving)));
      if (remaining) {
        internals.servicesWithRecordsOut.set(remaining, new Set(names ?? bothNames(remaining)));
      }
      return internals.namesToWithdraw(leaving).has(leaving.getLowerCasedHostname());
    }

    it("keeps the address records while another service still uses the hostname", () => {
      assert.equal(goodbyeWithdrawsAddressRecords(makeService({ type: "http" }), makeService({ type: "ipp" })), false);
    });

    it("keeps the address records while another service that another host claimed the instance name of still uses the hostname", () => {
      assert.equal(goodbyeWithdrawsAddressRecords(makeService({ type: "http" }), makeService({ type: "ipp" }), ["living-room.local."]), false);
    });

    it("withdraws the address records once the last service using the hostname leaves", () => {
      assert.equal(goodbyeWithdrawsAddressRecords(makeService({ type: "http" })), true);
    });

    it("withdraws the address records when the other service has another hostname", () => {
      assert.equal(goodbyeWithdrawsAddressRecords(makeService({ type: "http" }), makeService({ type: "ipp", hostname: "Kitchen" })), true);
    });

    it("withdraws the address records when the other service has nothing out under the hostname it carries", () => {
      assert.equal(goodbyeWithdrawsAddressRecords(makeService({ type: "http" }), makeService({ type: "ipp" }), ["living room._ipp._tcp.local."]), true);
    });
  });

  /* Every service a process advertises shares one Responder. These rows hold several services on one fake Responder and drive the real probe step and Prober, unless
   * a row says otherwise, so each reads what one advertisement's outcome leaves the ones beside it. Probing a service takes 750 ms on the fake clock, the three
   * queries RFC 6762 8.1 sets going out 250 ms apart with the first sent at once, and the announcements that follow run a few seconds more, which a row advances
   * past where it needs the service ANNOUNCED.
   */
  describe("advertisements on a shared Responder", () => {
    let announceSpy: Mock<Announcer["announce"]>;

    beforeEach(() => {
      clock = new FakeClock();
      announceSpy = mock.method(Announcer.prototype, "announce");
      mock.method(Math, "random", () => 0);
    });

    afterEach(() => {
      mock.reset();
    });

    it("a service destroyed before it is probed leaves the next service probed and announced", async () => {
      const { internals } = makeChainResponder();
      const probe = mock.fn(async (service: CiaoService) => {
        service.serviceState = ServiceState.PROBING;
        service.serviceState = ServiceState.PROBED;
      });

      internals.probe = probe;

      const destroyed = makeChainService(internals, "Destroyed").service;
      const advertiseDestroyed = track(destroyed.advertise());

      await destroyed.destroy();
      await drainJobs();
      assert.equal(advertiseDestroyed.state, "resolved");
      assert.equal(probe.mock.callCount(), 0);

      const next = makeChainService(internals, "Next").service;
      const advertiseNext = track(next.advertise());

      await drainJobs();

      assert.deepEqual({
        advertiseNext: advertiseNext.state,
        announcedNext: announceSpy.mock.callCount() > 0,
        probedNext: probe.mock.calls.some(call => call.arguments[0] === next),
        stateNext: next.serviceState,
      }, { advertiseNext: "resolved", announcedNext: true, probedNext: true, stateNext: ServiceState.ANNOUNCING });
    });

    it("end() during real probing cancels the Prober, resolves advertise() without announcing, and the next service is probed and announced", async () => {
      const { internals, server } = makeChainResponder();
      const cancelSpy = mock.method(Prober.prototype, "cancel");
      const ending = makeChainService(internals, "Ending").service;
      const next = makeChainService(internals, "Next").service;
      const advertiseEnding = track(ending.advertise());
      const advertiseNext = track(next.advertise());

      await advance(0);
      assert.equal(ending.serviceState, ServiceState.PROBING);

      await ending.end();
      await drainJobs();

      assert.equal(cancelSpy.mock.callCount(), 1);
      assert.equal(advertiseEnding.state, "resolved");
      assert.equal(ending.serviceState, ServiceState.UNANNOUNCED);

      await advance(1000);

      assert.equal(advertiseNext.state, "resolved");
      assert.equal(next.serviceState, ServiceState.ANNOUNCING);
      assert.deepEqual(Array.from(internals.announcedServices.values()), [next]);
      assert.equal(announceSpy.mock.callCount(), 1);
      assert.deepEqual(probedNames(server), [ "Ending", "Next", "Next", "Next" ]);
    });

    it("a probe whose sends all fail is tried again after 2 s and holds up no other service, and each announces", async () => {
      const { internals, server } = makeChainResponder();
      const failing = makeChainService(internals, "Failing");
      const other = makeChainService(internals, "Other").service;

      server.sendQueryBroadcast.mock.mockImplementationOnce(async () => [failedSend]);

      const advertised = [ track(failing.service.advertise()), track(other.advertise()) ];

      await advance(750);
      assert.deepEqual(probedNames(server), [ "Failing", "Other", "Other", "Other" ]);
      assert.deepEqual([ failing.service.serviceState, other.serviceState ], [ ServiceState.UNANNOUNCED, ServiceState.ANNOUNCING ]);

      await advance(2001);
      assert.deepEqual(probedNames(server).slice(4), [ "Failing", "Failing", "Failing" ]);
      assert.deepEqual(advertised, [ { state: "resolved" }, { state: "resolved" } ]);
      assert.deepEqual(failing.callbacks.map(callback => callback.mock.calls.map(call => call.arguments)), [[[]]]);
      assert.equal(failing.service.serviceState, ServiceState.ANNOUNCING);
    });

    it("a probe whose sends all fail is tried again at 2 s, and not a millisecond sooner", async () => {
      const { internals, server } = makeChainResponder();
      const { service } = makeChainService(internals, "Failing");

      server.sendQueryBroadcast.mock.mockImplementationOnce(async () => [failedSend]);
      void service.advertise();

      // The first query goes out at once and fails, which starts the wait.
      await advance(0);
      assert.deepEqual(probedNames(server), ["Failing"]);
      assert.equal(service.serviceState, ServiceState.UNANNOUNCED);

      await advance(1999);
      assert.equal(service.serviceState, ServiceState.UNANNOUNCED);

      await advance(1);
      assert.equal(service.serviceState, ServiceState.PROBING);
    });

    it("an announcement whose every send fails ends with the last and is tried again at 2 s, and not a millisecond sooner", async () => {
      const { internals, server } = makeChainResponder();
      const { service } = makeChainService(internals, "Failing");

      // The last packet of the announcement starts the wait. Probing takes 750 ms, the announcer's first timer has no delay, which the clock makes a millisecond,
      // and the last packet follows the first by 3 seconds.
      failNextAnnouncement(server);
      void service.advertise();
      await advance(3750);
      assert.equal(service.serviceState, ServiceState.ANNOUNCING);

      await advance(1);
      assert.equal(server.send.mock.callCount(), 3);
      assert.equal(service.serviceState, ServiceState.UNANNOUNCED);

      await advance(1999);
      assert.equal(service.serviceState, ServiceState.UNANNOUNCED);

      await advance(1);
      assert.equal(service.serviceState, ServiceState.PROBING);
    });

    for (const probeFails of [ false, true ]) {
      it("an error that ends the retry of a failed announcement is told, " + (probeFails ? "after a probe that failed as well" : "at the first retry"), async () => {
        const { internals, server } = makeChainResponder();
        const { service } = makeChainService(internals, "Failing");
        const told = mock.method(console, "error", () => undefined);

        failNextAnnouncement(server);
        void service.advertise();
        await advance(4000);
        assert.equal(service.serviceState, ServiceState.UNANNOUNCED);

        if (probeFails) {
          server.sendQueryBroadcast.mock.mockImplementationOnce(async () => [failedSend]);
        }
        mock.method(internals, "announce", () => {
          throw new Error("The announcement cannot begin.");
        });
        await advance(10000);
        assert.deepEqual(told.mock.calls.map(call => call.arguments),
          [["[Failing._http._tcp.local.] giving up advertising after retry: The announcement cannot begin."]]);
      });
    }

    it("a probe that keeps failing warns on the console once, at the fifth failure in a row, and again only after an announcement got through, which it "
      + "tells", async () => {
      const { internals, server } = makeChainResponder();
      const { service } = makeChainService(internals, "Failing");
      const log = mock.method(console, "log", () => undefined);
      const warn = mock.method(console, "warn", () => undefined);

      server.sendQueryBroadcast.mock.mockImplementation(async () => [failedSend]);
      void service.advertise();

      // Four failed attempts: at 0, 2, 4 and 6 seconds.
      await advance(7000);
      assert.equal(warn.mock.callCount(), 0);

      await advance(2000);
      assert.equal(warn.mock.callCount(), 1);
      assert.equal(warn.mock.calls[0].arguments.length, 1);
      assert.match(warn.mock.calls[0].arguments[0], /\[Failing\._http\._tcp\.local\.\] Failed probing 5 times in a row/);
      assert.match(warn.mock.calls[0].arguments[0],
        /Last reason: The probe reached no network:\n- Failed to send packet on interface en0: The fake server fails this send\./);

      await advance(20000);
      assert.equal(warn.mock.callCount(), 1);

      // The sends work again: the service is announced, and the count starts over.
      server.sendQueryBroadcast.mock.mockImplementation(async () => [sentPacket]);
      await advance(6000);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
      assert.deepEqual(log.mock.calls.map(call => call.arguments), [["CIAO: [Failing._http._tcp.local.] The service is advertised now."]]);

      // The service is probed again with no withdrawal between, which would end the count as well.
      server.sendQueryBroadcast.mock.mockImplementation(async () => [failedSend]);
      service.handleNetworkInterfaceUpdate(interfaceAppeared);
      await advance(9000);
      assert.equal(warn.mock.callCount(), 2);
    });

    it("an attempt that failed settles and leaves its caller to the next one, so nothing holds it once that has begun", async () => {
      const { internals, server } = makeChainResponder();
      const { service } = makeChainService(internals, "Failing");
      const attempts = mock.method(internals, "attempt");

      server.sendQueryBroadcast.mock.mockImplementation(async () => [failedSend]);

      const advertised = track(service.advertise());

      await advance(0);

      const attempt = track(attempts.mock.calls[0].result!);

      await drainJobs();
      assert.deepEqual([ attempt.state, advertised.state ], [ "resolved", "pending" ]);

      server.sendQueryBroadcast.mock.mockImplementation(async () => [sentPacket]);
      await advance(5000);
      assert.deepEqual([ attempts.mock.callCount(), advertised.state ], [ 2, "resolved" ]);
    });

    it("a warned-of service whose announcement gives way to a republish is told to be advertised once that one got through, and not one that is withdrawn", async () => {
      const { internals, server } = makeChainResponder();
      const log = mock.method(console, "log", () => undefined);
      const services = [ "Republished", "Withdrawn" ].map(name => makeChainService(internals, name).service);

      mock.method(console, "warn", () => undefined);
      server.sendQueryBroadcast.mock.mockImplementation(async () => [failedSend]);
      services.forEach(service => void service.advertise());
      await advance(9000);
      server.sendQueryBroadcast.mock.mockImplementation(async () => [sentPacket]);
      await advance(2700);
      assert.deepEqual(services.map(({ serviceState }) => serviceState), [ ServiceState.ANNOUNCING, ServiceState.ANNOUNCING ]);

      services[0].handleNetworkInterfaceUpdate(interfaceAppeared);
      void services[1].end();
      await advance(10);
      assert.equal(log.mock.callCount(), 0);
      await advance(10000);
      assert.deepEqual(log.mock.calls.map(call => call.arguments), [["CIAO: [Republished._http._tcp.local.] The service is advertised now."]]);
    });

    it("a probe failure count starts over when end() withdraws the advertisement", async () => {
      const { internals, server } = makeChainResponder();
      const { service } = makeChainService(internals, "Failing");
      const warn = mock.method(console, "warn", () => undefined);

      server.sendQueryBroadcast.mock.mockImplementation(async () => [failedSend]);
      void service.advertise();

      // Four failed attempts: at 0, 2, 4 and 6 seconds. end() withdraws the advertisement before the fifth.
      await advance(7000);
      void service.end();
      await advance(3000);
      assert.equal(warn.mock.callCount(), 0);

      // A new advertisement that fails once has failed once in a row, not five times.
      void service.advertise();
      await advance(1000);
      assert.equal(warn.mock.callCount(), 0);
    });

    it("end() while the sockets bind resolves the advertisement in the same call and has nothing probed for it, and the service beside it is unaffected", async () => {
      const { internals, server } = makeChainResponder();
      let endBind = (): void => undefined;

      internals.bound = new Promise(resolve => {
        endBind = resolve;
      });

      const [ ended, other ] = [ "Ended", "Other" ].map(name => makeChainService(internals, name));
      const advertised = [ ended, other ].map(({ service }) => track(service.advertise()));

      await advance(100);
      void ended.service.end();
      assert.equal(ended.callbacks[0].mock.callCount(), 1);

      endBind();
      await advance(1000);
      assert.deepEqual(probedNames(server), [ "Other", "Other", "Other" ]);
      assert.deepEqual(advertised, [ { state: "resolved" }, { state: "resolved" } ]);
      assert.deepEqual([ ended.service.serviceState, other.service.serviceState ], [ ServiceState.UNANNOUNCED, ServiceState.ANNOUNCING ]);
    });

    describe("a second advertise() of the same service", () => {
      it("while probing settles when the attempt it joined succeeds, each callback firing once", async () => {
        const { internals, server } = makeChainResponder();
        const { callbacks, service } = makeChainService(internals, "Twice");
        const firstCall = track(service.advertise());

        await advance(0);
        assert.equal(service.serviceState, ServiceState.PROBING);

        const secondCall = track(service.advertise());

        await advance(1000);
        await advance(5000);

        assert.equal(firstCall.state, "resolved");
        assert.equal(secondCall.state, "resolved");
        assert.deepEqual(callbacks.map(callback => callback.mock.calls.map(call => call.arguments)), [ [[]], [[]] ]);
        assert.equal(server.sendQueryBroadcast.mock.callCount(), 3);
      });

      it("while probing waits on past an attempt that fails, and settles with the first, each callback firing once", async () => {
        const { internals, server } = makeChainResponder();
        const { callbacks, service } = makeChainService(internals, "Twice");
        let failFirstSend: (results: TimedSendResult[]) => void = () => {
          throw new Error("No probe query was sent.");
        };

        server.sendQueryBroadcast.mock.mockImplementationOnce(() => new Promise(resolve => {
          failFirstSend = resolve;
        }));

        const calls = [track(service.advertise())];

        await drainJobs();
        assert.equal(service.serviceState, ServiceState.PROBING);
        calls.push(track(service.advertise()));

        await advance(0);
        failFirstSend([failedSend]);
        // The next attempt comes after two seconds. The clock makes its random wait of no length a millisecond, and the probe takes 750 ms.
        await advance(2750);
        assert.deepEqual(calls, [ { state: "pending" }, { state: "pending" } ]);

        await advance(1);
        assert.deepEqual(calls, [ { state: "resolved" }, { state: "resolved" } ]);
        assert.deepEqual(callbacks.map(callback => callback.mock.calls.map(call => call.arguments)), [ [[]], [[]] ]);
        assert.equal(service.serviceState, ServiceState.ANNOUNCING);
      });

      it("while probing settles with the first when the service is withdrawn, each callback firing once", async () => {
        const { internals } = makeChainResponder();
        const { callbacks, service } = makeChainService(internals, "Twice");
        const calls = [track(service.advertise())];

        await advance(0);
        assert.equal(service.serviceState, ServiceState.PROBING);
        calls.push(track(service.advertise()));

        await advance(100);
        void service.end();
        await drainJobs();
        assert.deepEqual(calls, [ { state: "resolved" }, { state: "resolved" } ]);
        assert.deepEqual(callbacks.map(callback => callback.mock.calls.map(call => call.arguments)), [ [[]], [[]] ]);
        assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
      });

      it("made before the first is probed settles without a probe of its own, each callback firing once", async () => {
        const { internals, server } = makeChainResponder();
        const { callbacks, service } = makeChainService(internals, "Twice");
        const firstCall = track(service.advertise());
        const secondCall = track(service.advertise());

        await advance(1000);
        await advance(5000);

        assert.equal(firstCall.state, "resolved");
        assert.equal(secondCall.state, "resolved");
        assert.deepEqual(callbacks.map(callback => callback.mock.calls.map(call => call.arguments)), [ [[]], [[]] ]);
        assert.equal(server.sendQueryBroadcast.mock.callCount(), 3);
        assert.equal(announceSpy.mock.callCount(), 1);
      });

      it("during the first announcement has the service probed and announced again at once", async () => {
        const { internals, server } = makeChainResponder();
        const { callbacks, service } = makeChainService(internals, "Twice");

        void service.advertise();
        await advance(800);
        assert.equal(service.serviceState, ServiceState.ANNOUNCING);

        const secondCall = track(service.advertise());

        await advance(750);
        assert.deepEqual([ secondCall.state, server.sendQueryBroadcast.mock.callCount(), service.serviceState ], [ "resolved", 6, ServiceState.ANNOUNCING ]);
        assert.deepEqual(callbacks.map(callback => callback.mock.calls.map(call => call.arguments)), [ [[]], [[]] ]);
      });

      /* The waits between two attempts, each with how it is brought about, how long it lasts and how many queries went out by its end. A call made meanwhile joins the
       * wait and does not cut it short, as the second after a conflict (RFC 6762 9) and the pace of the retries hold whoever asks.
       */
      for (const [ label, begin, wait, queries ] of [
        [ "after a probe that failed", async ({ server }, service) => {
          server.sendQueryBroadcast.mock.mockImplementationOnce(async () => [failedSend]);
          void service.advertise();
          await advance(0);
        }, 2000, 1 ],
        [ "after an announcement that failed", async ({ server }, service) => {
          failNextAnnouncement(server);
          void service.advertise();
          await advance(3751);
        }, 2000, 3 ],
        [ "after a conflict", async (internals, service) => {
          void service.advertise();
          await advance(4000);
          internals.republishService(service, () => undefined, true);
        }, 1000, 3 ],
      ] satisfies [string, (internals: ChainResponder, service: CiaoService) => Promise<void>, number, number][]) {
        it("during the wait " + label + " joins that wait and settles with the attempt after it", async () => {
          const { internals, server } = makeChainResponder();
          const { callbacks, service } = makeChainService(internals, "Twice");

          await begin(internals, service);
          assert.equal(service.serviceState, ServiceState.UNANNOUNCED);

          const secondCall = track(service.advertise());

          await advance(wait - 1);
          assert.deepEqual([ secondCall.state, server.sendQueryBroadcast.mock.callCount() ], [ "pending", queries ]);

          await advance(1);
          assert.equal(service.serviceState, ServiceState.PROBING);

          await advance(751);
          assert.deepEqual([ secondCall.state, server.sendQueryBroadcast.mock.callCount() ], [ "resolved", queries + 3 ]);
          assert.deepEqual(callbacks.map(callback => callback.mock.calls.map(call => call.arguments)), [ [[]], [[]] ]);
          assert.equal(service.serviceState, ServiceState.ANNOUNCING);
        });
      }
    });

    it("end() and advertise() in turn while no send gets through leave one advertisement, tried every two seconds, and settle each call withdrawn at once", async () => {
      const { internals, server } = makeChainResponder();
      const { service } = makeChainService(internals, "Turning");
      const calls = [track(service.advertise())];

      server.sendQueryBroadcast.mock.mockImplementation(async () => [failedSend]);
      for (let turn = 0; turn < 3; turn++) {
        await advance(300);
        void service.end();
        await drainJobs();
        assert.equal(calls.at(-1)!.state, "resolved");
        calls.push(track(service.advertise()));
      }
      // One attempt in each turn, and one every two seconds from the last of them on, each a millisecond later for its random wait of no length.
      await advance(20000);
      assert.deepEqual([ calls.at(-1)!.state, server.sendQueryBroadcast.mock.callCount(), clock.timerCount ], [ "pending", 3 + 10, 1 ]);
    });

    it("advertise() after shutdown() resolves, sends nothing and leaves no timer", async () => {
      const { internals, server } = makeChainResponder();
      const { service } = makeChainService(internals, "Late");

      void internals.shutdown();

      const advertised = track(service.advertise());

      await advance(5000);
      assert.deepEqual([ advertised.state, server.sendQueryBroadcast.mock.callCount(), clock.timerCount ], [ "resolved", 0, 0 ]);
      assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
    });

    describe("end() while a goodbye is in progress", () => {
      let releaseGoodbye: (result: TimedSendResult) => void;

      // The service is announced, then its goodbye goes out on one bound interface and is held until the row releases it.
      async function sendingGoodbye(): Promise<{ firstEnd: Settlement; secondEnd: Settlement }> {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");

        server.send.mock.mockImplementationOnce(() => new Promise(resolve => {
          releaseGoodbye = resolve;
        }));

        const firstEnd = track(service.end());
        const secondEnd = track(service.end());

        await advance(0);
        assert.equal(server.send.mock.callCount(), 1);
        assert.equal(firstEnd.state, "pending");
        assert.equal(secondEnd.state, "pending");

        return { firstEnd, secondEnd };
      }

      it("settles when the goodbye is sent", async () => {
        const { firstEnd, secondEnd } = await sendingGoodbye();

        releaseGoodbye({ interface: "en0", status: "fulfilled" });
        await drainJobs();

        assert.equal(firstEnd.state, "resolved");
        assert.equal(secondEnd.state, "resolved");
      });

      it("settles when the goodbye fails, the failure logged", async () => {
        const logSpy = mock.method(console, "log", () => { /* swallow */ });
        const { firstEnd, secondEnd } = await sendingGoodbye();

        releaseGoodbye(failedSend);
        await drainJobs();

        assert.equal(firstEnd.state, "resolved");
        assert.equal(secondEnd.state, "resolved");
        assert.equal(logSpy.mock.calls[0].arguments.length, 1);
        assert.match(logSpy.mock.calls[0].arguments[0], /failed goodbye/);
      });
    });

    it("end() with an announcement packet in flight sends the goodbye last, and the cancelled announcement sends nothing after it", async () => {
      const { internals, server } = makeChainResponder();
      const { service } = makeChainService(internals, "Leaving");
      const releases: Array<(result: TimedSendResult) => void> = [];
      // The ttl of the type PTR tells an announcement, which carries the record's ttl, from a goodbye, which carries zero.
      const sent: string[] = [];

      server.send.mock.mockImplementation(packet => {
        const ptr = [...(packet as DNSPacket).answers.values()].find(record => record.type === RType.PTR)!;

        sent.push(ptr.ttl === 0 ? "goodbye" : "announcement");
        return new Promise(resolve => releases.push(resolve));
      });

      // Probing ends at 750 ms, and the announcer's first packet goes out on the timer after it.
      void service.advertise();
      await advance(760);
      assert.deepEqual(sent, ["announcement"]);

      // The first announcement is still being sent when end() cancels the announcer and starts the goodbye.
      const ended = track(service.end());

      await advance(0);
      assert.deepEqual(sent, [ "announcement", "goodbye" ]);

      // The cancelled announcement's send completes while the goodbye is in flight, so it finds the service ANNOUNCING, under the goodbye's announcer.
      releases[0]({ interface: "en0", status: "fulfilled" });
      await drainJobs();
      releases[1]({ interface: "en0", status: "fulfilled" });
      await drainJobs();
      assert.equal(ended.state, "resolved");

      await advance(10000);
      assert.deepEqual(sent, [ "announcement", "goodbye" ]);
      assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
      assert.equal(clock.timerCount, 0);
    });

    it("end() of one of two services of a type keeps the type in the service type enumeration until the last one ends", async () => {
      const { internals } = makeChainResponder();
      const first = await makeAnnouncedChainService(internals, "First");
      const second = await makeAnnouncedChainService(internals, "Second");
      // The types the responder answers a service type enumeration question (RFC 6763 9.) with.
      const enumeratedTypes = (): string[] => internals.answerQuestion(new Question(Responder.SERVICE_TYPE_ENUMERATION_NAME, QType.PTR, false), "en0")
        .flatMap(response => [...response.asPacket().answers.values()])
        .map(record => (record as PTRRecord).ptrName);

      assert.deepEqual(enumeratedTypes(), ["_http._tcp.local."]);

      void first.service.end();
      await advance(10);
      assert.equal(first.service.serviceState, ServiceState.UNANNOUNCED);
      assert.deepEqual(enumeratedTypes(), ["_http._tcp.local."]);

      void second.service.end();
      await advance(10);
      assert.deepEqual(enumeratedTypes(), []);
      assert.equal(internals.servicePointer.size, 0);
    });

    describe("while the packet correcting a ttl is being sent", () => {
      const endpoint: EndpointInfo = { address: "192.0.2.9", interface: "en0", port: MDNSServer.MDNS_PORT };
      const hearLowTTL = (internals: ChainResponder, service: CiaoService): void => internals.handleResponse(
        new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), service.getHostname(), 4711, true, 10)], type: PacketType.RESPONSE }), endpoint);

      /* An announced service hears its own SRV record with a ttl under half its own, and answers with one packet to correct the neighbouring caches
       * (RFC 6762 10.), which is held in flight. Until that packet is sent the service is ANNOUNCING again, under an announcer whose cancellation leaves
       * it ANNOUNCED, as an update's does, where the service's first announcement leaves it UNANNOUNCED.
       */
      async function correctingTTL(): Promise<{ internals: ChainResponder; release: () => void; server: ChainServer; service: CiaoService }> {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Kitchen");
        let release = (): void => undefined;

        // The last packet that announced the service left 249 ms ago, and the one that corrects a ttl waits until that is a second old.
        await advance(751);
        server.send.mock.mockImplementationOnce(() => new Promise(resolve => {
          release = () => resolve({ interface: "en0", status: "fulfilled" });
        }));

        hearLowTTL(internals, service);
        await advance(0);
        assert.equal(server.send.mock.callCount(), 1);
        assert.equal(service.serviceState, ServiceState.ANNOUNCING);

        return { internals, release: () => release(), server, service };
      }

      it("a conflicting record is still resolved: the service probes again and is announced again", async () => {
        const warnSpy = mock.method(console, "warn", () => { /* swallow */ });
        const { internals, release, server, service } = await correctingTTL();

        assert.equal(server.sendQueryBroadcast.mock.callCount(), 3);

        // Another host claims the service's name with an SRV record of its own.
        internals.handleResponse(new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), "other.local.", 9999, true)], type: PacketType.RESPONSE }), endpoint);
        await drainJobs();
        release();

        // The republish waits a second, then probes for 750 ms and announces.
        await advance(6000);
        assert.equal(server.sendQueryBroadcast.mock.callCount(), 6);
        assert.equal(service.serviceState, ServiceState.ANNOUNCED);
        assert.equal(warnSpy.mock.callCount(), 0);
      });

      // The update that waited on the packet waits out the second after it, and the republish comes first.
      it("a network change in the call that ends the packet is still resolved when an update waits on it, whose set the repeated announcement carries", async () => {
        const { release, server, service } = await correctingTTL();
        const traffic = recordTraffic(server);

        service.updateTxt({ a: "2" });
        await advance(60);
        settleThen(service.currentAnnouncer!, "promiseResolve", () => service.handleNetworkInterfaceUpdate(interfaceAppeared));
        release();
        await advance(10000);

        assert.equal(server.sendQueryBroadcast.mock.callCount(), 6);
        assert.deepEqual(traffic, [ "announcement Kitchen", "announcement Kitchen", "announcement Kitchen" ]);
        assert.equal(service.serviceState, ServiceState.ANNOUNCED);
      });

      it("advertise() rejects as for any announced service, where it stayed pending", async () => {
        const { release, service } = await correctingTTL();
        const advertised = track(service.advertise());

        await drainJobs();
        release();
        await advance(6000);

        assert.equal(advertised.state, "rejected");
        assert.ok(String(advertised.reason).includes("Can't publish a service that is already announced"));
        assert.equal(service.serviceState, ServiceState.ANNOUNCED);
      });

      it("advertise() in the call that heard the ttl rejects too, and the packet goes out all the same", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Kitchen");
        const traffic = recordTraffic(server);

        hearLowTTL(internals, service);

        const advertised = track(service.advertise());

        await advance(6000);
        assert.equal(advertised.state, "rejected");
        assert.deepEqual(traffic, ["announcement Kitchen"]);
      });
    });

    /* A service is withdrawn by end(), by destroy() and by shutdown(), in whatever state it is caught, and by more than one of them at once. These rows read
     * what goes out on the fake server's one bound interface, so each asserts how many goodbyes a withdrawal costs and that nothing follows them.
     */
    describe("a withdrawal", () => {
      const endpoint: EndpointInfo = { address: "192.0.2.9", interface: "en0", port: MDNSServer.MDNS_PORT };
      // For the services whose records hold an address.
      const en0: NetworkInterface = { name: "en0", loopback: false, mac: "00:00:5e:00:53:01", ipv4: "192.0.2.5" };
      const addressed = { getInterfaceMap: () => new Map([[ en0.name, en0 ]]) } as unknown as NetworkManager;

      // The packet in which another host claims the service's name with an SRV record of its own, among the answers unless a row names another section.
      const conflictFor = (service: CiaoService, section: "additionals" | "answers" | "authorities" = "answers"): DNSPacket =>
        new DNSPacket({ [section]: [new SRVRecord(service.getFQDN(), "other.local.", 9999, true)], type: PacketType.RESPONSE });

      // The probe query of another host for the service's name. Its one proposed record sorts after our SRV record, so that host wins the tiebreak (RFC 6762 8.2).
      const winningProbeFor = (service: CiaoService): DNSPacket => new DNSPacket({
        authorities: [new SRVRecord(service.getFQDN(), "other.local.", 9999)], questions: [new Question(service.getFQDN(), QType.ANY, true)], type: PacketType.QUERY,
      });

      // The packet carrying the service's own SRV record with a ttl under half its own, which the Responder answers with one packet to correct it.
      const lowTTLFor = (service: CiaoService): DNSPacket =>
        new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), service.getHostname(), 4711, true, 10)], type: PacketType.RESPONSE });

      for (const [ label, withdraw ] of [
        [ "end() twice", service => [ service.end(), service.end() ] ],
        [ "end() then destroy()", service => [ service.end(), service.destroy() ] ],
        [ "end() twice, then shutdown()", (service, internals) => [ service.end(), service.end(), internals.shutdown() ] ],
        [ "end() then destroy(), then shutdown()", (service, internals) => [ service.end(), service.destroy(), internals.shutdown() ] ],
      ] satisfies [string, (service: CiaoService, internals: ChainResponder) => Promise<void>[]][]) {
        it(`by ${label} in one tick while announcing settles every call with one goodbye`, async () => {
          const { internals, server } = makeChainResponder();
          const traffic = recordTraffic(server);
          const { service } = makeChainService(internals, "Leaving");

          void service.advertise();
          await advance(800);
          assert.equal(service.serviceState, ServiceState.ANNOUNCING);

          const calls = withdraw(service, internals).map(track);

          await advance(10);
          assert.deepEqual(calls.map(call => call.state), calls.map(() => "resolved"));

          await advance(10000);
          assert.deepEqual(traffic.filter(entry => entry.startsWith("goodbye")), ["goodbye Leaving"]);
          assert.deepEqual(traffic.filter(entry => entry.startsWith("announcement")), ["announcement Leaving"]);
          assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
          assert.equal(internals.announcedServices.size, 0);
        });
      }

      it("by end() twice in one tick while announcing leaves the service ready to be advertised again", async () => {
        const { internals, server } = makeChainResponder();
        const traffic = recordTraffic(server);
        const { service } = makeChainService(internals, "Returning");

        void service.advertise();
        await advance(800);
        void service.end();
        void service.end();
        await advance(10);

        const advertised = track(service.advertise());

        await advance(5000);
        assert.equal(advertised.state, "resolved");
        assert.equal(service.serviceState, ServiceState.ANNOUNCED);
        assert.deepEqual(traffic, [ "announcement Returning", "goodbye Returning", "announcement Returning", "announcement Returning", "announcement Returning" ]);
      });

      it("by end() then shutdown() on an announced service sends the goodbye before the server shuts down", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);
        const calls = [ track(service.end()), track(internals.shutdown()) ];

        await advance(10);
        assert.deepEqual(traffic, [ "goodbye Leaving", "server shut down" ]);
        assert.deepEqual(calls.map(call => call.state), [ "resolved", "resolved" ]);
      });

      it("by destroy() on an announced service sends one goodbye", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);
        const destroyed = track(service.destroy());

        await advance(10000);
        assert.equal(destroyed.state, "resolved");
        assert.deepEqual(traffic, ["goodbye Leaving"]);
        assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
      });

      it("by end() whose goodbye fails on every socket leaves nothing for a later shutdown() to withdraw", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);

        mock.method(console, "log", () => { /* swallow */ });
        server.send.mock.mockImplementationOnce(async () => failedSend);

        const ended = track(service.end());

        await advance(10);
        assert.equal(ended.state, "resolved");
        assert.equal(internals.servicesWithRecordsOut.size, 0);

        const shutdown = track(internals.shutdown());

        await advance(10);
        assert.equal(shutdown.state, "resolved");
        assert.equal(server.send.mock.callCount(), 1);
        assert.deepEqual(traffic, ["server shut down"]);
      });

      it("by shutdown() waits until every reference to the Responder is released", async () => {
        const { internals, server } = makeChainResponder();

        await makeAnnouncedChainService(internals, "Shared");
        const traffic = recordTraffic(server);

        internals.refCount = 2;

        const first = track(internals.shutdown());

        await advance(10);
        assert.equal(first.state, "resolved");
        assert.deepEqual(traffic, []);

        const second = track(internals.shutdown());

        await advance(10);
        assert.equal(second.state, "resolved");
        assert.deepEqual(traffic, [ "goodbye Shared", "server shut down" ]);
      });

      // Takes an announced service off the network by a network change whose probe fails, so the service waits to be probed again.
      async function failToProbeAgain(server: ChainServer, service: CiaoService): Promise<void> {
        server.sendQueryBroadcast.mock.mockImplementationOnce(async () => [failedSend]);
        service.handleNetworkInterfaceUpdate(interfaceAppeared);
        await advance(0);
        assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
      }

      /* The places an announced service is caught in between a network change and its next announcement, its records out all the while. A network change takes
       * it off the announced services to be probed and announced again, and a probe or an announcement that fails there is tried again after 2 seconds.
       */
      const placesWithRecordsOut: [string, (internals: ChainResponder, server: ChainServer, service: CiaoService) => Promise<ServiceState>][] = [
        [ "waiting to be probed again after a probe that failed", async (internals, server, service) => {
          await failToProbeAgain(server, service);
          return ServiceState.UNANNOUNCED;
        } ],
        [ "being probed again", async (internals, server, service) => {
          service.handleNetworkInterfaceUpdate(interfaceAppeared);
          await advance(300);
          return ServiceState.PROBING;
        } ],
        [ "waiting to retry its announcement", async (internals, server, service) => {
          failNextAnnouncement(server);
          service.handleNetworkInterfaceUpdate(interfaceAppeared);
          await advance(3800);
          return ServiceState.UNANNOUNCED;
        } ],
      ];

      for (const [ label, place ] of placesWithRecordsOut) {
        it(`by end() while the service is ${label} sends one goodbye, which a second end() joins`, async () => {
          const { internals, server } = makeChainResponder();
          const { service } = await makeAnnouncedChainService(internals, "Leaving");
          const { promise: held, resolve: release } = Promise.withResolvers<void>();
          const traffic = recordTraffic(server, held);

          assert.equal(await place(internals, server, service), service.serviceState);

          const first = track(service.end());

          // The handlers of whatever the first call canceled run before the second, which finds the goodbye still being sent.
          await drainJobs();
          assert.equal(service.serviceState, ServiceState.ANNOUNCING);

          const second = track(service.end());

          await drainJobs();
          assert.deepEqual([ first.state, second.state ], [ "pending", "pending" ]);
          release();
          await advance(10);
          assert.deepEqual([ first.state, second.state ], [ "resolved", "resolved" ]);

          await advance(10000);
          assert.deepEqual(traffic.filter(entry => entry.endsWith("Leaving")), ["goodbye Leaving"]);
          assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
          assert.equal(internals.servicesWithRecordsOut.has(service), false);
        });
      }

      for (const [ label, place ] of placesWithRecordsOut) {
        it(`by shutdown() while the service is ${label} sends the goodbye before the server shuts down`, async () => {
          const { internals, server } = makeChainResponder();
          const { service } = await makeAnnouncedChainService(internals, "Leaving");
          const traffic = recordTraffic(server);

          await place(internals, server, service);

          const shutdown = track(internals.shutdown());

          await advance(10000);
          assert.equal(shutdown.state, "resolved");
          assert.deepEqual(traffic, [ "goodbye Leaving", "server shut down" ]);
          assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
        });
      }

      // A record of another name, a goodbye for the service's name (RFC 6762 10.1) and the service's own data, which another responder may hold as well (RFC 6762
      // 9), each leave the service its name.
      for (const [ label, place ] of placesWithRecordsOut) {
        it(`by end() while the service is ${label} sends one goodbye after responses that claim nothing of it`, async () => {
          const { internals, server } = makeChainResponder();
          const { service } = makeChainService(internals, "Leaving", {}, addressed);
          const respond = (...answers: ResourceRecord[]): void =>
            internals.handleResponse(new DNSPacket({ additionals: [new ARecord("other.local.", "192.0.2.9", true)], answers, type: PacketType.RESPONSE }), endpoint);

          void service.advertise();
          await advance(4000);

          const traffic = recordTraffic(server);
          const state = await place(internals, server, service);

          respond(new SRVRecord("Other._http._tcp.local.", "other.local.", 9999, true));
          respond(new SRVRecord(service.getFQDN(), "other.local.", 9999, true, 0));
          respond(service.srvRecord(), service.txtRecord(), ...service.allAddressRecords());
          assert.equal(service.serviceState, state);

          const ended = track(service.end());

          await advance(10000);
          assert.equal(ended.state, "resolved");
          assert.deepEqual(traffic.filter(entry => entry.includes("Leaving")), ["goodbye Leaving with addresses"]);
        });
      }

      it("by end() while the service waits to be probed again sends one goodbye after a response sent to this host alone that claims its name", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);

        await failToProbeAgain(server, service);
        internals.handleResponse(conflictFor(service), { ...endpoint, direct: true });

        const ended = track(service.end());

        await advance(10000);
        assert.equal(ended.state, "resolved");
        assert.deepEqual(traffic, ["goodbye Leaving"]);
      });

      // The packet in which another host claims the service's hostname alone with an address of its own.
      const hostnameConflictFor = (service: CiaoService): DNSPacket =>
        new DNSPacket({ answers: [new ARecord(service.getHostname(), "192.0.2.77", true)], type: PacketType.RESPONSE });

      // Has another host answer two attempts of a service that is being probed with the packet given, the second of which takes the names it claims.
      async function claimTwice(internals: ChainResponder, packet: DNSPacket): Promise<void> {
        internals.handleResponse(packet, endpoint);
        await advance(1100);
        internals.handleResponse(packet, endpoint);
      }

      // Has a service that is announced probed again, and lose its hostname alone to another host.
      async function loseHostnameWhileProbedAgain(internals: ChainResponder, service: CiaoService): Promise<void> {
        service.handleNetworkInterfaceUpdate(interfaceAppeared);
        await advance(100);
        await claimTwice(internals, hostnameConflictFor(service));
      }

      // A claim on the hostname has replaced the addresses of the service in every cache, and nobody claimed what is out under its instance name.
      for (const [ what, place ] of [
        [ "is probed again and its hostname alone was claimed once", async (_server, service) => {
          service.handleNetworkInterfaceUpdate(interfaceAppeared);
          await advance(100);
        } ],
        [ "waits to be probed again after a probe that failed and its hostname alone was claimed meanwhile", failToProbeAgain ],
        [ "waits out the second after a claim on its hostname alone", async () => undefined ],
      ] satisfies [string, (server: ChainServer, service: CiaoService) => Promise<void>][]) {
        it("by end() while the service " + what + " says goodbye for its name and for no address", async () => {
          const { internals, server } = makeChainResponder();
          const { service } = makeChainService(internals, "Leaving", {}, addressed);

          void service.advertise();
          await advance(4000);

          const traffic = recordTraffic(server);

          await place(server, service);
          internals.handleResponse(hostnameConflictFor(service), endpoint);
          assert.equal(service.getHostname(), "Leaving.local.");

          const ended = track(service.end());

          await advance(10000);
          assert.equal(ended.state, "resolved");
          assert.deepEqual([ traffic, internals.servicesWithRecordsOut.size ], [ ["goodbye Leaving"], 0 ]);
        });
      }

      // The service announced no address under the hostname it took, and another host can hold that one. The goodbye would take that host's addresses out of every cache
      // (RFC 6762 10.2).
      it("by end() while the service is probed again under another hostname alone says goodbye for its name and for no address", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = makeChainService(internals, "Leaving", {}, addressed);

        void service.advertise();
        await advance(4000);

        const traffic = recordTraffic(server);

        await loseHostnameWhileProbedAgain(internals, service);
        assert.deepEqual([ service.getFQDN(), service.getHostname(), service.serviceState ],
          [ "Leaving._http._tcp.local.", "Leaving-(2).local.", ServiceState.PROBING ]);

        const ended = track(service.end());

        await advance(10000);
        assert.equal(ended.state, "resolved");
        assert.deepEqual(traffic, ["goodbye Leaving"]);
        assert.equal(internals.servicesWithRecordsOut.size, 0);
      });

      // Its next hostname was never announced, so a claim on that takes nothing of the service's, and what is out under its instance name is still its own to withdraw.
      for (const together of [ true, false ]) {
        it("by end() while the service is probed again and its next hostname is claimed too, in " + (together ? "one response" : "a second one")
          + ", says goodbye for its name", async () => {
          const { internals, server } = makeChainResponder();
          const { service } = makeChainService(internals, "Leaving", {}, addressed);
          const claims = [ "Leaving.local.", "Leaving-(2).local." ].map(hostname => new ARecord(hostname, "192.0.2.77", true));

          void service.advertise();
          await advance(4000);

          const traffic = recordTraffic(server);

          service.handleNetworkInterfaceUpdate(interfaceAppeared);
          await advance(100);
          await claimTwice(internals, new DNSPacket({ answers: together ? claims : [claims[0]], type: PacketType.RESPONSE }));
          await advance(100);
          if (!together) {
            internals.handleResponse(new DNSPacket({ answers: [claims[1]], type: PacketType.RESPONSE }), endpoint);
            await advance(100);
          }
          assert.equal(service.getHostname(), "Leaving-(2).local.");

          const ended = track(service.end());

          await advance(10000);
          assert.equal(ended.state, "resolved");
          assert.deepEqual(traffic, ["goodbye Leaving"]);
        });
      }

      // A first claim costs no name and a second one costs the name it is for, so the hostname is to go from the names out in the call that renames the service.
      it("by a claim on its hostname that follows one on its instance name has nothing out, though it carries another hostname by then", async () => {
        const { internals } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");

        service.handleNetworkInterfaceUpdate(interfaceAppeared);
        await advance(100);
        internals.handleResponse(conflictFor(service), endpoint);
        await advance(1100);
        internals.handleResponse(hostnameConflictFor(service), endpoint);
        assert.equal(service.getHostname(), "Leaving-(2).local.");
        assert.deepEqual(internals.servicesWithRecordsOut.get(service), new Set());
      });

      it("by end() once the service is announced again under the hostname it took says goodbye for its addresses there", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = makeChainService(internals, "Leaving", {}, addressed);

        void service.advertise();
        await advance(4000);
        await loseHostnameWhileProbedAgain(internals, service);
        await advance(10000);
        assert.deepEqual([ service.getHostname(), service.serviceState ], [ "Leaving-(2).local.", ServiceState.ANNOUNCED ]);
        server.send.mock.resetCalls();

        const ended = track(service.end());

        await advance(10000);

        const withdrawn = server.send.mock.calls.flatMap(call => [...(call.arguments[0] as DNSPacket).answers.values()]).filter(record => record.type === RType.A);

        assert.equal(ended.state, "resolved");
        assert.deepEqual(withdrawn.map(({ name, ttl }) => [ name, ttl ]), [[ "Leaving-(2).local.", 0 ]]);
      });

      /* The places an announced service is caught in where a goodbye would name records that are not its own to withdraw. The unique records of a goodbye tell
       * every cache to drop what it holds under their names (RFC 6762 10.2), the records of the host that won the name included, and a service whose
       * instance name was taken announced nothing under the one it carries now. The services here hold no address, so a goodbye for their hostname states nothing.
       */
      const placesWithNothingToWithdraw: [string, (internals: ChainResponder, server: ChainServer, service: CiaoService) => Promise<void>][] = [
        [ "in the delay after a conflict", async (internals, server, service) => {
          internals.handleResponse(conflictFor(service), endpoint);
          await drainJobs();
          assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
        } ],
        [ "being probed again, its name claimed once", async (internals, server, service) => {
          service.handleNetworkInterfaceUpdate(interfaceAppeared);
          await advance(100);
          internals.handleResponse(conflictFor(service), endpoint);
          assert.equal(service.getFQDN(), "Leaving._http._tcp.local.");
          assert.equal(service.serviceState, ServiceState.PROBING);
        } ],
        // The host that sent it holds the name, though no other host has lost a record of ours to it.
        [ "being probed again, its name claimed once by a response sent to this host alone", async (internals, server, service) => {
          service.handleNetworkInterfaceUpdate(interfaceAppeared);
          await advance(100);
          internals.handleResponse(conflictFor(service), { ...endpoint, direct: true });
        } ],
        [ "renamed while being probed again", async (internals, server, service) => {
          service.handleNetworkInterfaceUpdate(interfaceAppeared);
          await advance(100);
          await claimTwice(internals, conflictFor(service));
          assert.equal(service.getFQDN(), "Leaving (2)._http._tcp.local.");
          assert.equal(service.serviceState, ServiceState.PROBING);
        } ],
        [ "waiting to be probed again after a probe that failed, its name claimed meanwhile by an additional record", async (internals, server, service) => {
          await failToProbeAgain(server, service);
          internals.handleResponse(conflictFor(service, "additionals"), endpoint);
          assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
        } ],
        [ "waiting to be probed again after a probe that failed, its name claimed meanwhile by an authority record", async (internals, server, service) => {
          await failToProbeAgain(server, service);
          internals.handleResponse(conflictFor(service, "authorities"), endpoint);
        } ],
        [ "waiting out the second after a lost tiebreak, its name claimed meanwhile", async (internals, server, service) => {
          service.handleNetworkInterfaceUpdate(interfaceAppeared);
          await advance(100);

          const queries = server.sendQueryBroadcast.mock.callCount();

          internals.handleQuery(winningProbeFor(service), endpoint);
          await advance(500);
          // No query followed the lost tiebreak, and no response answers the probe until its next one, so the claim renames nothing.
          assert.equal(server.sendQueryBroadcast.mock.callCount(), queries);
          internals.handleResponse(conflictFor(service), endpoint);
          assert.equal(service.getFQDN(), "Leaving._http._tcp.local.");
          assert.equal(service.serviceState, ServiceState.PROBING);
        } ],
      ];

      for (const [ label, place ] of placesWithNothingToWithdraw) {
        it(`by end() while the service is ${label} sends nothing`, async () => {
          const { internals, server } = makeChainResponder();
          const { service } = await makeAnnouncedChainService(internals, "Leaving");
          const traffic = recordTraffic(server);

          await place(internals, server, service);

          const ended = track(service.end());

          await advance(10000);
          assert.equal(ended.state, "resolved");
          assert.deepEqual(traffic, []);
          assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
          assert.equal(internals.servicesWithRecordsOut.size, 0);
        });
      }

      for (const [ label, place ] of placesWithNothingToWithdraw) {
        it(`by shutdown() while the service is ${label} only shuts the server down`, async () => {
          const { internals, server } = makeChainResponder();
          const { service } = await makeAnnouncedChainService(internals, "Leaving");
          const traffic = recordTraffic(server);

          await place(internals, server, service);

          const shutdown = track(internals.shutdown());

          await advance(10000);
          assert.equal(shutdown.state, "resolved");
          assert.deepEqual(traffic, ["server shut down"]);
        });
      }

      it("by end() in the call where another host claims the name of the announcing service sends no goodbye", async () => {
        const { internals, server } = makeChainResponder();
        const traffic = recordTraffic(server);
        const { service } = makeChainService(internals, "Leaving");

        void service.advertise();
        await advance(800);
        assert.equal(service.serviceState, ServiceState.ANNOUNCING);

        internals.handleResponse(conflictFor(service), endpoint);

        const ended = track(service.end());

        await advance(10000);
        assert.equal(ended.state, "resolved");
        assert.deepEqual(traffic, ["announcement Leaving"]);
        assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
      });

      it("by end() whose goodbye is being sent when another host claims the name has a shutdown() wait for it", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        let releaseGoodbye = (): void => undefined;

        recordTraffic(server);
        server.send.mock.mockImplementationOnce(() => new Promise(resolve => {
          releaseGoodbye = () => resolve({ interface: "en0", status: "fulfilled" });
        }));

        const ended = track(service.end());

        await advance(0);
        assert.equal(server.send.mock.callCount(), 1);
        internals.handleResponse(conflictFor(service), endpoint);

        void internals.shutdown();
        await advance(10);
        assert.equal(server.shutdown.mock.callCount(), 0);

        releaseGoodbye();
        await drainJobs();
        assert.equal(ended.state, "resolved");
        assert.equal(server.shutdown.mock.callCount(), 1);
      });

      it("by end() whose goodbye is being sent when another host claims the name has a shutdown() wait for it, though the service is asked for again", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        let releaseGoodbye = (): void => undefined;

        recordTraffic(server);
        server.send.mock.mockImplementationOnce(() => new Promise(resolve => {
          releaseGoodbye = () => resolve({ interface: "en0", status: "fulfilled" });
        }));

        void service.end();
        void service.advertise();
        await advance(0);
        assert.equal(server.send.mock.callCount(), 1);
        internals.handleResponse(conflictFor(service), endpoint);

        void internals.shutdown();
        await advance(10);
        assert.equal(server.shutdown.mock.callCount(), 0);

        releaseGoodbye();
        await drainJobs();
        assert.equal(server.shutdown.mock.callCount(), 1);
      });

      // The claim leaves the service nothing that is out, and the goodbye that was sent before it is still to settle ahead of the sockets.
      it("by end() whose goodbye is being sent when another host claims both names has a shutdown() wait for it, though the service is asked for again", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const { promise: held, resolve: release } = Promise.withResolvers<void>();
        const traffic = recordTraffic(server, held);

        void service.end();
        void service.advertise();
        internals.handleResponse(new DNSPacket({
          answers: [ new SRVRecord(service.getFQDN(), "other.local.", 9999, true), new ARecord(service.getHostname(), "192.0.2.77", true) ], type: PacketType.RESPONSE,
        }), endpoint);

        const shutdown = track(internals.shutdown());

        await advance(10);
        assert.deepEqual([ traffic, shutdown.state ], [ ["goodbye Leaving"], "pending" ]);
        release();
        await advance(10);
        assert.deepEqual([ traffic, shutdown.state ], [ [ "goodbye Leaving", "server shut down" ], "resolved" ]);
      });

      describe("by end() in the call where a rename while being probed again fits no name", () => {
        /* A service being probed again whose name no number fits: the domain of four 59-octet labels leaves the instance label room for "a" and none for " (2)".
         * In the claim another host answers the probe for the second time, and the failed rename leaves the service UNANNOUNCED under the name that host holds, while its
         * prober is still the current one until the rejection is handled. So a row makes the claim and its end() in one call.
         */
        async function probingUnderFullName(): Promise<ReturnType<typeof makeChainResponder> & ReturnType<typeof makeChainService>
        & { claim: () => void; traffic: string[] }> {
          const { internals, server } = makeChainResponder();
          const { callbacks, service } = makeChainService(internals, "a", { domain: Array(4).fill("d".repeat(59)).join(".") });

          void service.advertise();
          await advance(4000);

          const traffic = recordTraffic(server);

          service.handleNetworkInterfaceUpdate(interfaceAppeared);
          await advance(100);
          internals.handleResponse(conflictFor(service), endpoint);
          await advance(1100);
          assert.equal(service.serviceState, ServiceState.PROBING);

          const claim = (): void => {
            internals.handleResponse(conflictFor(service), endpoint);
            assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
            assert.ok(internals.advertisements.get(service)?.prober);
          };

          return { callbacks, claim, internals, server, service, traffic };
        }

        it("sends nothing, and the republish calls back in the same call", async () => {
          const { callbacks, claim, internals, service, traffic } = await probingUnderFullName();

          claim();

          const ended = track(service.end());

          assert.equal(callbacks[1].mock.callCount(), 1);
          await advance(10);
          assert.equal(ended.state, "resolved");

          await advance(10000);
          assert.deepEqual(callbacks.map(callback => callback.mock.calls.map(call => call.arguments)), [ [[]], [[]] ]);
          assert.deepEqual(traffic, []);
          assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
          assert.equal(internals.servicesWithRecordsOut.size, 0);
        });

        it("lets go of the prober at once, and a later advertise() probes", async () => {
          const { claim, internals, server, service } = await probingUnderFullName();

          claim();

          const ended = track(service.end());

          assert.equal(internals.advertisements.size, 0);
          await advance(10);
          assert.equal(ended.state, "resolved");

          server.sendQueryBroadcast.mock.resetCalls();

          const advertised = track(service.advertise());

          await advance(1000);
          assert.equal(advertised.state, "resolved");
          assert.equal(server.sendQueryBroadcast.mock.callCount(), 3);
          assert.equal(service.serviceState, ServiceState.ANNOUNCING);
        });
      });

      for (const [ label, withdraw, expected ] of [
        [ "end()", service => service.end(), [] ],
        [ "shutdown()", (_, internals) => internals.shutdown(), ["server shut down"] ],
      ] satisfies [string, (service: CiaoService, internals: ChainResponder) => Promise<void>, string[]][]) {
        it(`by ${label} from a listener of the name change announces nothing`, async () => {
          const { internals, server } = makeChainResponder();
          const traffic = recordTraffic(server);
          const { service } = makeChainService(internals, "Kitchen");
          const withdrawals: Settlement[] = [];

          service.on(ServiceEvent.NAME_CHANGED, () => withdrawals.push(track(withdraw(service, internals))));

          const advertised = track(service.advertise());

          // Another host holds the name, so the service is renamed and probed again, and the event follows once that probe succeeds.
          await advance(100);
          await claimTwice(internals, conflictFor(service));
          await advance(10000);
          assert.deepEqual(withdrawals.map(withdrawal => withdrawal.state), ["resolved"]);
          assert.equal(advertised.state, "resolved");
          assert.deepEqual(traffic, expected);
          assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
        });
      }

      describe("of a service that shares its hostname and addresses with another (#20)", () => {
        async function announcedPair(): Promise<{ first: CiaoService; internals: ChainResponder; second: CiaoService; traffic: string[] }> {
          const { internals, server } = makeChainResponder();
          const [ first, second ] = [ "First", "Second" ].map(name => makeChainService(internals, name, { hostname: "shared" }, addressed).service);

          void first.advertise();
          void second.advertise();
          await advance(6000);
          assert.deepEqual([ first.serviceState, second.serviceState ], [ ServiceState.ANNOUNCED, ServiceState.ANNOUNCED ]);

          return { first, internals, second, traffic: recordTraffic(server) };
        }

        it("keeps the addresses while the other is being probed again", async () => {
          const { first, second, traffic } = await announcedPair();

          second.handleNetworkInterfaceUpdate(interfaceAppeared);
          await advance(300);
          assert.equal(second.serviceState, ServiceState.PROBING);

          void first.end();
          await advance(10);
          assert.deepEqual(traffic, ["goodbye First"]);
        });

        for (const state of [ "announced", "being probed again" ]) {
          it(`withdraws the addresses once, with the last goodbye, on a shutdown with the other ${state}`, async () => {
            const { internals, second, traffic } = await announcedPair();

            if (state === "being probed again") {
              second.handleNetworkInterfaceUpdate(interfaceAppeared);
              await advance(300);
              assert.equal(second.serviceState, ServiceState.PROBING);
            }

            void internals.shutdown();
            await advance(10);
            assert.deepEqual(traffic, [ "goodbye First", "goodbye Second with addresses", "server shut down" ]);
          });
        }
      });

      /* Between the call that ends a probe or an announcement and the last handler waiting on it lie several promise jobs, each a place an end() can land. A
       * row places its end() a set number of jobs after that call, by the timer that ends the probe or by wrapping the announcer's own settling.
       */
      const jobCounts = [ 0, 1, 2, 3, 4, 5, 6, 7, 8 ];

      for (const jobs of jobCounts) {
        it(`by end() ${jobs} promise jobs after the last probe query settles, with a goodbye exactly when an announcement had started`, async () => {
          const { internals, server } = makeChainResponder();
          const traffic = recordTraffic(server);
          const { service } = makeChainService(internals, "Leaving");
          const advertised = track(service.advertise());
          let ended = undefined as Settlement | undefined;
          let announcing = false;

          await advance(749);
          assert.equal(server.sendQueryBroadcast.mock.callCount(), 3);

          clock.advance(1);
          await afterJobs(jobs, () => {
            announcing = announceSpy.mock.callCount() > 0;
            ended = track(service.end());
          });

          await advance(10000);
          assert.equal(ended?.state, "resolved");
          assert.equal(advertised.state, "resolved");
          assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
          assert.deepEqual(traffic, announcing ? ["goodbye Leaving"] : []);
        });
      }

      for (const [ jobs, outcome ] of [ "resolves", "fails" ].flatMap(outcome => jobCounts.map((jobs): [number, string] => [ jobs, outcome ]))) {
        it(`by end() ${jobs} promise jobs after the last announcement ${outcome} settles with one goodbye`, async () => {
          const { internals, server } = makeChainResponder();
          const traffic = recordTraffic(server);
          const { service } = makeChainService(internals, "Leaving");
          let ended = undefined as Settlement | undefined;

          if (outcome === "fails") {
            failNextAnnouncement(server);
          }

          void service.advertise();
          await advance(3000);
          assert.equal(server.send.mock.callCount(), 2);

          settleThen(service.currentAnnouncer!, outcome === "resolves" ? "promiseResolve" : "promiseReject", () => void afterJobs(jobs, () => {
            ended = track(service.end());
          }));
          traffic.length = 0;

          await advance(20000);
          assert.equal(ended?.state, "resolved");
          assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
          assert.deepEqual(traffic, [ ...(outcome === "resolves" ? ["announcement Leaving"] : []), "goodbye Leaving" ]);
        });
      }

      // An end() nobody awaits is followed by an advertise() in the same tick, or a few promise jobs later, and the service is wanted again.
      describe("followed by advertise() leaves the service announced, with one goodbye between", () => {
        const returned = [ "goodbye Returning", "announcement Returning", "announcement Returning", "announcement Returning" ];

        for (const jobs of [ 0, 1, 2, 3 ]) {
          it(`${jobs} promise jobs after an end() while announcing`, async () => {
            const { internals, server } = makeChainResponder();
            const traffic = recordTraffic(server);
            const { service } = makeChainService(internals, "Returning");
            let advertised = undefined as Settlement | undefined;

            void service.advertise();
            await advance(800);
            traffic.length = 0;

            const ended = track(service.end());

            await afterJobs(jobs, () => {
              advertised = track(service.advertise());
            });
            await advance(10000);

            assert.deepEqual([ ended.state, advertised?.state ], [ "resolved", "resolved" ]);
            assert.equal(service.serviceState, ServiceState.ANNOUNCED);
            assert.deepEqual(traffic, returned);
          });
        }

        it("while the goodbye is being sent", async () => {
          const { internals, server } = makeChainResponder();
          const { service } = await makeAnnouncedChainService(internals, "Returning");
          const traffic = recordTraffic(server);
          let releaseGoodbye = (): void => undefined;

          server.send.mock.mockImplementationOnce(() => new Promise(resolve => {
            releaseGoodbye = () => resolve({ interface: "en0", status: "fulfilled" });
          }));

          const ended = track(service.end());

          await advance(0);
          assert.equal(server.send.mock.callCount(), 1);

          const advertised = track(service.advertise());

          await drainJobs();
          assert.deepEqual([ ended.state, advertised.state ], [ "pending", "pending" ]);

          releaseGoodbye();
          await advance(10000);
          assert.deepEqual([ ended.state, advertised.state ], [ "resolved", "resolved" ]);
          assert.equal(service.serviceState, ServiceState.ANNOUNCED);
          // The held goodbye went to the held send, so what is recorded is all that followed it.
          assert.deepEqual(traffic, returned.slice(1));
        });
      });

      /* The end of whatever holds an announced service: the probe a network change starts, its last announcement, the packet correcting a ttl and the announcing
       * step of an update. The action runs in the very call that ends it, ahead of every handler waiting on it.
       */
      for (const [ label, reachEnd ] of [
        [ "its repeated probe", async (_, service, act) => {
          service.handleNetworkInterfaceUpdate(interfaceAppeared);
          await advance(749);
          clock.advance(1);
          act();
        } ],
        [ "its last announcement", async (_, service, act) => {
          service.handleNetworkInterfaceUpdate(interfaceAppeared);
          await advance(3000);
          settleThen(service.currentAnnouncer!, "promiseResolve", act);
        } ],
        [ "the packet correcting a ttl", async (internals, service, act) => {
          internals.handleResponse(lowTTLFor(service), endpoint);
          settleThen(service.currentAnnouncer!, "promiseResolve", act);
        } ],
        [ "the announcing step of an update", async (_, service, act) => {
          service.updateTxt({ a: "2" });
          await advance(3000);
          settleThen(service.currentAnnouncer!, "promiseResolve", act);
        } ],
      ] satisfies [string, (internals: ChainResponder, service: CiaoService, act: () => void) => Promise<void>][]) {
        it(`by end() up to 3 promise jobs after the end of ${label}, with advertise() up to 3 after that, leaves the service announced`, async () => {
          const outcomes: unknown[] = [];
          const expected: unknown[] = [];

          for (const endJobs of [ 0, 1, 2, 3 ]) {
            for (const advertiseJobs of [ 0, 1, 2, 3 ]) {
              const { internals, server } = makeChainResponder();
              const { service } = await makeAnnouncedChainService(internals, "Returning");
              const traffic = recordTraffic(server);
              const calls: Settlement[] = [];

              await reachEnd(internals, service, () => void afterJobs(endJobs, () => {
                calls.push(track(service.end()));
                void afterJobs(advertiseJobs, () => calls.push(track(service.advertise())));
              }));
              await advance(10000);

              outcomes.push({
                advertiseJobs, endJobs, calls: calls.map(call => call.state), state: service.serviceState, withdrawn: traffic.slice(traffic.indexOf("goodbye Returning")),
              });
              expected.push({
                advertiseJobs, endJobs, calls: [ "resolved", "resolved" ], state: ServiceState.ANNOUNCED,
                withdrawn: [ "goodbye Returning", "announcement Returning", "announcement Returning", "announcement Returning" ],
              });
            }
          }

          assert.deepEqual(outcomes, expected);
        });
      }

      it("by end() while the packet correcting a ttl is being sent sends one goodbye, and the service stays withdrawn", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);

        // The last packet that announced the service left 249 ms ago, and the one that corrects a ttl waits until that is a second old.
        await advance(751);
        internals.handleResponse(lowTTLFor(service), endpoint);
        await advance(0);
        assert.deepEqual(traffic, ["announcement Leaving"]);
        traffic.length = 0;

        internals.handleResponse(lowTTLFor(service), endpoint);
        assert.equal(service.serviceState, ServiceState.ANNOUNCING);

        const ended = track(service.end());

        await advance(10000);
        assert.equal(ended.state, "resolved");
        assert.deepEqual(traffic, ["goodbye Leaving"]);
        assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
      });

      for (const jobs of [ 0, 1, 2, 3 ]) {
        it(`by end() during the ttl packet, with advertise() ${jobs} promise jobs after it, leaves the service announced`, async () => {
          const { internals, server } = makeChainResponder();
          const { service } = await makeAnnouncedChainService(internals, "Returning");
          const traffic = recordTraffic(server);
          let advertised = undefined as Settlement | undefined;

          internals.handleResponse(lowTTLFor(service), endpoint);
          assert.equal(service.serviceState, ServiceState.ANNOUNCING);

          const ended = track(service.end());

          await afterJobs(jobs, () => {
            advertised = track(service.advertise());
          });
          await advance(10000);

          assert.deepEqual([ ended.state, advertised?.state ], [ "resolved", "resolved" ]);
          assert.equal(service.serviceState, ServiceState.ANNOUNCED);
          assert.deepEqual(traffic, [ "goodbye Returning", "announcement Returning", "announcement Returning", "announcement Returning" ]);
        });
      }
    });

    describe("in the job where an announcement fails", () => {
      // Read before a row's spy replaces it.
      const realAnnounce = Announcer.prototype.announce;

      // The service's first announcement fails, and the action runs in the same call that rejects it, ahead of every handler waiting on it.
      async function whenAnnouncementFails(act: (internals: ChainResponder, service: CiaoService) => void): Promise<{ service: CiaoService; traffic: string[] }> {
        const { internals, server } = makeChainResponder();
        const traffic = recordTraffic(server);
        const { service } = makeChainService(internals, "Failing");

        void service.advertise();
        await advance(749);
        failNextAnnouncement(server);
        announceSpy.mock.mockImplementationOnce(function(this: Announcer) {
          const announcement = realAnnounce.call(this);

          settleThen(this, "promiseReject", () => act(internals, service));
          return announcement;
        });
        await advance(1);

        return { service, traffic };
      }

      it("advertise() resolves, and the service is announced", async () => {
        let advertised = undefined as Settlement | undefined;
        const { service, traffic } = await whenAnnouncementFails((_, failing) => {
          advertised = track(failing.advertise());
        });

        await advance(10000);
        assert.equal(advertised?.state, "resolved");
        assert.equal(service.serviceState, ServiceState.ANNOUNCED);
        assert.deepEqual(traffic, [ "announcement Failing", "announcement Failing", "announcement Failing" ]);
      });

      it("a republish calls back without an error, and the service is announced", async () => {
        const callback = mock.fn();
        const { service, traffic } = await whenAnnouncementFails((internals, failing) => internals.republishService(failing, callback));

        await advance(10000);
        assert.deepEqual(callback.mock.calls.map(call => call.arguments), [[]]);
        assert.equal(service.serviceState, ServiceState.ANNOUNCED);
        assert.deepEqual(traffic, [ "announcement Failing", "announcement Failing", "announcement Failing" ]);
      });
    });

    it("a second shutdown() changes nothing: it leaves a newer Responder with the same options registered, and shuts the server down once", async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const instances: Map<string, unknown> = (Responder as any).INSTANCES;
      const old = makeChainResponder();
      const newer = makeChainResponder();

      try {
        instances.set("", old.internals);
        const firstShutdown = old.internals.shutdown();

        await firstShutdown;
        assert.equal(instances.has(""), false);

        // getResponder() registers a new Responder under the options the old one had.
        instances.set("", newer.internals);

        assert.equal(old.internals.shutdown(), firstShutdown);
        await drainJobs();
        assert.equal(instances.get(""), newer.internals);
        assert.equal(old.server.shutdown.mock.callCount(), 1);
      } finally {
        instances.delete("");
      }
    });

    it("shutdown() while a probe retry is pending resolves that advertise(), and no probe or timer follows", async () => {
      const { internals, server } = makeChainResponder();
      const { callbacks, service } = makeChainService(internals, "Retrying");

      server.sendQueryBroadcast.mock.mockImplementation(async () => [failedSend]);

      const advertised = track(service.advertise());

      await advance(0);
      assert.equal(server.sendQueryBroadcast.mock.callCount(), 1);
      assert.equal(clock.timerCount, 1);

      const shutdown = track(internals.shutdown());

      await drainJobs();

      assert.equal(advertised.state, "resolved");
      assert.deepEqual(callbacks[0].mock.calls.map(call => call.arguments), [[]]);
      assert.equal(shutdown.state, "resolved");
      assert.equal(server.shutdown.mock.callCount(), 1);
      assert.equal(clock.timerCount, 0);

      await advance(5000);
      assert.equal(server.sendQueryBroadcast.mock.callCount(), 1);
    });

    it("shutdown() with one goodbye failing and one still pending sends the pending goodbye before the server shuts down, then rejects", async () => {
      const { internals, server } = makeChainResponder();

      await makeAnnouncedChainService(internals, "Failing");
      await makeAnnouncedChainService(internals, "Pending");

      const order: string[] = [];
      let releasePendingGoodbye: (result: TimedSendResult) => void = () => {
        throw new Error("The pending goodbye was never sent.");
      };

      // The goodbyes go out on one bound interface in the order the services were announced: the first fails at once, the second is held.
      server.send.mock.mockImplementationOnce(async () => failedSend, 0);
      server.send.mock.mockImplementationOnce(() => new Promise(resolve => {
        releasePendingGoodbye = resolve;
      }), 1);
      server.shutdown.mock.mockImplementation(() => {
        order.push("server shut down");
      });

      const shutdown = track(internals.shutdown());

      await advance(0);
      assert.equal(server.send.mock.callCount(), 2);
      assert.equal(server.shutdown.mock.callCount(), 0);
      assert.equal(shutdown.state, "pending");

      order.push("pending goodbye sent");
      releasePendingGoodbye({ interface: "en0", status: "fulfilled" });
      await drainJobs();

      assert.deepEqual(order, [ "pending goodbye sent", "server shut down" ]);
      assert.equal(shutdown.state, "rejected");
      assert.deepEqual(shutdown.reason, new Error("The goodbye reached no network:\n- Failed to send packet on interface en0: The fake server fails this send.",
        { cause: [failedSend] }));

      // Each goodbye's send races a timeout that expires on its own, so the row reads the timers once that has passed.
      await advance(MDNSServer.SEND_TIMEOUT);
      assert.equal(clock.timerCount, 0);
    });

    it("shutdown() while several services are being probed and one waits to be probed again ends every probe and wait, and every advertise() resolves", async () => {
      const { internals, server } = makeChainResponder();
      const services = [ "Waiting", "Second", "Third" ].map(name => makeChainService(internals, name).service);

      server.sendQueryBroadcast.mock.mockImplementationOnce(async () => [failedSend]);

      const advertised = services.map(service => track(service.advertise()));

      await advance(0);
      assert.deepEqual(services.map(({ serviceState }) => serviceState), [ ServiceState.UNANNOUNCED, ServiceState.PROBING, ServiceState.PROBING ]);

      void internals.shutdown();
      await drainJobs();
      assert.deepEqual(advertised, Array(3).fill({ state: "resolved" }));

      await advance(5000);
      assert.deepEqual(probedNames(server), [ "Waiting", "Second", "Third" ]);
      assert.equal(announceSpy.mock.callCount(), 0);
      assert.deepEqual(services.map(({ serviceState }) => serviceState), Array(3).fill(ServiceState.UNANNOUNCED));
      assert.equal(clock.timerCount, 0);
    });

    it("end() with a probe query in flight, then an immediate advertise(): the cancelled Prober sends nothing more and renames nothing", async () => {
      const { internals, server } = makeChainResponder();
      const sendProbeRequest = mock.method(Prober.prototype as unknown as { sendProbeRequest(): void }, "sendProbeRequest");
      const { service } = makeChainService(internals, "Kitchen");
      // An announced service under the same name, so a conflict check by any Prober renames the probing service.
      const twin = new CiaoService(networkManager, { name: "Kitchen", port: 4712, type: "http" });
      const nameChanges = mock.fn();
      let releaseCancelledSend: (results: TimedSendResult[]) => void = () => {
        throw new Error("The cancelled Prober sent no probe query.");
      };

      service.on(ServiceEvent.NAME_CHANGED, nameChanges);
      internals.announcedServices.set(twin.getLowerCasedFQDN(), twin);
      server.sendQueryBroadcast.mock.mockImplementationOnce(() => new Promise(resolve => {
        releaseCancelledSend = resolve;
      }));

      void service.advertise();
      await advance(0);

      const cancelledProber = sendProbeRequest.mock.calls[0].this;

      await service.end();
      void service.advertise();
      await drainJobs();
      assert.equal(service.serviceState, ServiceState.PROBING);
      // The new Prober's first query is due at once and has not gone out, so this is its timer and nothing else.
      assert.equal(clock.timerCount, 1);

      releaseCancelledSend([sentPacket]);
      await drainJobs();

      assert.equal(service.getFQDN(), "Kitchen._http._tcp.local.");
      assert.equal(clock.timerCount, 1);

      // The new Prober's own conflict check renames the service, once.
      await advance(5000);
      assert.equal(sendProbeRequest.mock.calls.filter(call => call.this === cancelledProber).length, 1);
      assert.deepEqual(nameChanges.mock.calls.map(call => call.arguments), [["Kitchen (2)"]]);
    });

    describe("a republish", () => {
      let exitSpy: Mock<typeof process.exit>;

      beforeEach(() => {
        exitSpy = mock.method(process, "exit", (() => undefined) as never);
      });

      it("after a conflict, with its delay pending when shutdown() lands, calls back with no error and probes nothing", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Conflicted");
        const traffic = recordTraffic(server);
        const callback = mock.fn();
        const probesBefore = server.sendQueryBroadcast.mock.callCount();

        internals.republishService(service, callback, true);
        await drainJobs();
        assert.equal(clock.timerCount, 1);

        void internals.shutdown();
        await drainJobs();

        assert.deepEqual(callback.mock.calls.map(call => call.arguments), [[]]);

        // The republish is called without the conflict that leads to it, which would leave nothing to withdraw, so the records are still out and the
        // shutdown says goodbye for them.
        await advance(0);
        assert.deepEqual(traffic, [ "goodbye Conflicted", "server shut down" ]);
        assert.equal(server.sendQueryBroadcast.mock.callCount(), probesBefore);
        assert.equal(clock.timerCount, 0);
      });

      it("after a conflict during the first announcement waits a second as well, and announces the service again", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = makeChainService(internals, "Conflicted");

        void service.advertise();
        await advance(800);
        assert.equal(service.serviceState, ServiceState.ANNOUNCING);

        internals.handleResponse(new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), "other.local.", 9999, true)], type: PacketType.RESPONSE }),
          { address: "192.0.2.9", interface: "en0", port: MDNSServer.MDNS_PORT });
        await advance(1000);
        assert.equal(server.sendQueryBroadcast.mock.callCount(), 3);

        // The random wait ahead of the first query has no length, which the clock makes a millisecond.
        await advance(1);
        assert.equal(server.sendQueryBroadcast.mock.callCount(), 4);

        await advance(5000);
        assert.equal(service.serviceState, ServiceState.ANNOUNCED);
      });

      it("after a network change, with the service being probed when shutdown() lands, calls back with no error and probes no further", async () => {
        const { internals, server } = makeChainResponder();
        const changed = await makeAnnouncedChainService(internals, "Changed");

        changed.service.handleNetworkInterfaceUpdate(interfaceAppeared);
        await advance(0);
        assert.equal(changed.service.serviceState, ServiceState.PROBING);

        void internals.shutdown();
        await advance(5000);

        assert.deepEqual(changed.callbacks.map(callback => callback.mock.calls.map(call => call.arguments)), [ [[]], [[]] ]);
        assert.equal(exitSpy.mock.callCount(), 0);
        assert.deepEqual(probedNames(server), Array(4).fill("Changed"));
      });

      it("after a network change, outside shutdown, probes and announces the service again", async () => {
        const { internals, server } = makeChainResponder();
        const changed = await makeAnnouncedChainService(internals, "Changed");

        changed.service.handleNetworkInterfaceUpdate(interfaceAppeared);
        await advance(1000);

        assert.deepEqual(changed.callbacks.map(callback => callback.mock.calls.map(call => call.arguments)), [ [[]], [[]] ]);
        assert.equal(exitSpy.mock.callCount(), 0);
        assert.deepEqual(probedNames(server), [ "Changed", "Changed", "Changed", "Changed", "Changed", "Changed" ]);
        assert.equal(changed.service.serviceState, ServiceState.ANNOUNCING);
      });
    });

    /* A conflict with an announced service of the same name renames the probing one. Its Prober checks for that conflict once its first query is out, and
     * probes again one second after the rename, so a rename that fits is probed and announced well inside two seconds.
     */
    describe("a conflict rename", () => {
      it("of a name the number would carry past 63 octets shortens the name, and advertise() resolves under it", async () => {
        const { internals } = makeChainResponder();
        const { service } = makeChainService(internals, "a".repeat(61));
        const twin = new CiaoService(networkManager, { name: "a".repeat(61), port: 4712, type: "http" });
        const nameChanges = mock.fn();

        service.on(ServiceEvent.NAME_CHANGED, nameChanges);
        internals.announcedServices.set(twin.getLowerCasedFQDN(), twin);

        const advertised = track(service.advertise());

        await advance(2000);

        assert.equal(advertised.state, "resolved");
        assert.deepEqual(nameChanges.mock.calls.map(call => call.arguments), [["a".repeat(59) + " (2)"]]);
        assert.equal(service.getFQDN(), "a".repeat(59) + " (2)._http._tcp.local.");
        assert.equal(service.serviceState, ServiceState.ANNOUNCING);
      });

      // A domain of four 59-octet labels leaves an instance label two octets within the 255 of the FQDN, room for "a" and none for " (2)".
      it("no prefix fits rejects the probe with the service unchanged, and the service beside it advertises", async () => {
        const { internals } = makeChainResponder();
        const domain = Array(4).fill("d".repeat(59)).join(".");
        const stuck = makeChainService(internals, "a", { domain }).service;
        const twin = new CiaoService(networkManager, { domain, name: "a", port: 4712, type: "http" });
        const other = makeChainService(internals, "Other").service;
        const probe = mock.method(internals, "probe");
        const before = [ stuck.getFQDN(), stuck.getHostname() ];

        internals.announcedServices.set(twin.getLowerCasedFQDN(), twin);

        const advertiseStuck = track(stuck.advertise());
        const advertiseOther = track(other.advertise());

        await advance(0);

        const stuckProbe = track(probe.mock.calls[0].result!);

        await advance(1000);

        assert.equal(stuckProbe.state, "rejected");
        assert.ok(String(stuckProbe.reason).includes("The service name 'a' has no prefix that fits with the number ' (2)'"));
        assert.deepEqual([ stuck.getFQDN(), stuck.getHostname() ], before);
        assert.equal(stuck.serviceState, ServiceState.UNANNOUNCED);
        assert.equal(advertiseStuck.state, "pending");
        assert.equal(advertiseOther.state, "resolved");
        assert.equal(other.serviceState, ServiceState.ANNOUNCING);
      });
    });
  });

  describe("answers to a question on a service's names", () => {
    it("a CNAME question gets no address, SRV or TXT record, while ANY and PTR questions are answered as before", () => {
      const { answer, service } = makeAnsweringResponder({ ipv4: "192.0.2.1", ipv6: "fe80::1" });
      const cnameRecords = [ service.getHostname(), service.getFQDN(), service.getTypePTR() ].flatMap(name => answer(name, QType.CNAME))
        .flatMap(packet => [ ...packet.answers.values(), ...packet.additionals.values() ]);
      const sections = (packets: DNSPacket[]) => packets.map(packet => ({ additionals: typesOf(packet.additionals), answers: typesOf(packet.answers) }));

      assert.deepEqual(cnameRecords.filter(record => ([ RType.A, RType.AAAA, RType.SRV, RType.TXT ] as RType[]).includes(record.type)), []);
      assert.deepEqual(sections(answer(service.getHostname(), QType.ANY)), [{ additionals: [RType.NSEC], answers: [ RType.A, RType.AAAA ] }]);
      assert.deepEqual(sections(answer(service.getFQDN(), QType.ANY)),
        [{ additionals: [ RType.A, RType.AAAA, RType.NSEC, RType.NSEC ], answers: [ RType.TXT, RType.SRV ] }]);
      assert.deepEqual(sections(answer(service.getTypePTR(), QType.PTR)),
        [{ additionals: [ RType.TXT, RType.SRV, RType.A, RType.AAAA, RType.NSEC, RType.NSEC ], answers: [RType.PTR] }]);
    });

    /* RFC 6762 6.1: a name the service owns uniquely answers a question for a type it holds no record of with an NSEC record, its bitmap the types that
     * exist, while the shared type and subtype PTR names answer no such question. MX (15) is a type ciao publishes nothing of.
     */
    const MX = 15 as QType;

    for (const [ label, addresses, type, listed ] of [
      ["an AAAA question on an IPv4-only interface", { ipv4: "192.0.2.1" }, QType.AAAA, [RType.A]],
      ["an A question on an IPv6-only interface", { ipv6: "fe80::1" }, QType.A, [RType.AAAA]],
    ] satisfies [string, Partial<NetworkInterface>, QType, RType[]][]) {
      it(`${label} gets one answer, the address NSEC listing the address type the interface carries`, () => {
        const { answer, service } = makeAnsweringResponder(addresses);
        const packets = answer(service.getHostname(), type);

        assert.deepEqual(packets.map(packet => typesOf(packet.answers)), [[RType.NSEC]]);
        assert.deepEqual(nsecTypesOf(packets[0].answers, service.getHostname()), listed);
      });
    }

    for (const [ label, addresses, listed ] of [
      ["an interface carrying both address types", { ipv4: "192.0.2.1", ipv6: "fe80::1" }, [ RType.A, RType.AAAA ]],
      ["an IPv4-only interface", { ipv4: "192.0.2.1" }, [RType.A]],
    ] satisfies [string, Partial<NetworkInterface>, RType[]][]) {
      it(`an MX and a CNAME question on the hostname get the address NSEC as the answer on ${label}, listing its address types`, () => {
        const { answer, service } = makeAnsweringResponder(addresses);

        for (const type of [ MX, QType.CNAME ]) {
          const packets = answer(service.getHostname(), type);

          assert.deepEqual(packets.map(packet => typesOf(packet.answers)), [[RType.NSEC]]);
          assert.deepEqual(nsecTypesOf(packets[0].answers, service.getHostname()), listed);
        }
      });
    }

    it("an MX question on the instance name gets the service NSEC as the answer, listing TXT and SRV", () => {
      const { answer, service } = makeAnsweringResponder({ ipv4: "192.0.2.1", ipv6: "fe80::1" });
      const packets = answer(service.getFQDN(), MX);

      assert.deepEqual(packets.map(packet => typesOf(packet.answers)), [[RType.NSEC]]);
      assert.deepEqual(nsecTypesOf(packets[0].answers, service.getFQDN()), [ RType.TXT, RType.SRV ]);
    });

    it("the address NSEC in the additionals of A, AAAA, SRV and PTR answers lists the address types of the asking interface alone", () => {
      const ipv4Only = makeAnsweringResponder({ ipv4: "192.0.2.1" });
      const ipv6Only = makeAnsweringResponder({ ipv6: "fe80::1" });
      const additionalNSEC = (responder: ReturnType<typeof makeAnsweringResponder>, name: string, type: QType) =>
        nsecTypesOf(responder.answer(name, type)[0].additionals, responder.service.getHostname());

      assert.deepEqual(additionalNSEC(ipv4Only, ipv4Only.service.getHostname(), QType.A), [RType.A]);
      assert.deepEqual(additionalNSEC(ipv6Only, ipv6Only.service.getHostname(), QType.AAAA), [RType.AAAA]);
      assert.deepEqual(additionalNSEC(ipv4Only, ipv4Only.service.getFQDN(), QType.SRV), [RType.A]);
      assert.deepEqual(additionalNSEC(ipv6Only, ipv6Only.service.getTypePTR(), QType.PTR), [RType.AAAA]);
    });

    // The MDNSServer names an interface's IPv6 socket "<name>/6", and a question asked there is answered from the records of the interface it belongs to.
    it("an ANY question on the hostname asked on en0's IPv6 socket gets the A and AAAA records and an address NSEC listing both", () => {
      const { answer, service } = makeAnsweringResponder({ ipv4: "192.0.2.1", ipv6: "fe80::1" }, "en0/6");
      const packets = answer(service.getHostname(), QType.ANY);

      assert.deepEqual(packets.map(packet => typesOf(packet.answers)), [[ RType.A, RType.AAAA ]]);
      assert.deepEqual(nsecTypesOf(packets[0].additionals, service.getHostname()), [ RType.A, RType.AAAA ]);
    });

    it("an MX question on the type PTR name or a subtype PTR name gets no answer", () => {
      const { answer, service } = makeAnsweringResponder({ ipv4: "192.0.2.1", ipv6: "fe80::1" });

      assert.deepEqual(answer(service.getTypePTR(), MX), []);
      assert.deepEqual(answer(service.getLowerCasedSubtypePTRs()![0], MX), []);
    });
  });
});
