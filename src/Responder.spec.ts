import dgram from "dgram";
import { EventEmitter } from "events";
import { CiaoService, InternalServiceEvent, PublishCallback, ServiceEvent, ServiceOptions, ServiceState, UnpublishCallback } from "./CiaoService";
import { DNSPacket, PacketType, QType, RType } from "./coder/DNSPacket";
import { Question } from "./coder/Question";
import { EndpointInfo, MDNSServer, TimedSendResult } from "./MDNSServer";
import { NetworkInterface, NetworkManager } from "./NetworkManager";
import { Responder } from "./Responder";
import { Announcer } from "./responder/Announcer";
import { Prober } from "./responder/Prober";
import { QueryResponse } from "./responder/QueryResponse";
import { ARecord } from "./coder/records/ARecord";
import { NSECRecord } from "./coder/records/NSECRecord";
import { PTRRecord } from "./coder/records/PTRRecord";
import { SRVRecord } from "./coder/records/SRVRecord";
import { TXTRecord } from "./coder/records/TXTRecord";
import { ResourceRecord } from "./coder/ResourceRecord";

// Build a Responder instance without running the constructor — it would otherwise
// open sockets and start the MDNSServer. We only need a `server` field that lets
// us stub `sendResponseBroadcast` for the record-update path.
function makeBareResponder(broadcastImpl: () => Promise<unknown>): Responder {
  const responder = Object.create(Responder.prototype) as Responder;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (responder as any).server = {
    sendResponseBroadcast: broadcastImpl,
  };
  return responder;
}

function makeAnnouncedService() {
  return {
    serviceState: ServiceState.ANNOUNCED,
    getFQDN: () => "Test._http._tcp.local.",
  };
}

const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;

// The rejected send result the real server resolves for a socket error, which makes a probe query or a goodbye fail when every send carries it.
const failedSend: TimedSendResult = { interface: "en0", reason: new Error("The fake server fails this send."), status: "rejected" };

/* The fake server the advertise-chain rows drive. It binds no socket: every probe query and every packet reads as sent unless a row overrides it, and
 * it reports no bound interface, so an announcement or a goodbye sends nothing until a row names one.
 */
function makeChainServer() {
  return {
    getBoundInterfaceNames: jest.fn((): string[] => []),
    getNetworkManager: jest.fn(() => networkManager),
    send: jest.fn<Promise<TimedSendResult>, [unknown, string]>(async () => ({ interface: "en0", status: "fulfilled" })),
    sendQueryBroadcast: jest.fn<Promise<TimedSendResult[]>, [unknown, CiaoService]>(async () => []),
    shutdown: jest.fn(),
  };
}

type ChainServer = ReturnType<typeof makeChainServer>;

// The services the fake server sent probe queries for, by instance name, in the order the queries went out.
function probedNames(server: ChainServer): string[] {
  return server.sendQueryBroadcast.mock.calls.map(call => call[1].getFQDN().split(".")[0]);
}

/** The Responder internals the advertise-chain and answer rows read or drive directly. */
interface ChainResponder {
  announcedServices: Map<string, CiaoService>;
  currentProber?: Prober;
  refCount: number;
  servicePointer: Map<string, string[]>;
  servicesWithRecordsOut: Map<CiaoService, string>;
  advertiseAfter(service: CiaoService, milliseconds: number, callback: PublishCallback): Promise<void>;
  advertiseService(service: CiaoService, callback: PublishCallback): Promise<void>;
  answerQuestion(question: Question, askedOn: string): QueryResponse[];
  enqueueDelayedMulticastResponse(packet: DNSPacket, interfaceName: string, time: number): void;
  handleQuery(packet: DNSPacket, endpoint: EndpointInfo): void;
  handleResponse(packet: DNSPacket, endpoint: EndpointInfo): void;
  probe(service: CiaoService): Promise<void>;
  republishService(service: CiaoService, callback: PublishCallback, delayAnnounce?: boolean): Promise<void>;
  shutdown(): Promise<void>;
  unpublishService(service: CiaoService, callback?: UnpublishCallback): Promise<void>;
}

/* Builds a Responder without running its constructor, which would bind sockets, so every field the constructor initializes is set here by hand: a field
 * left out reads as undefined on the fake where the real Responder always holds a value. The chain starts fulfilled, standing for a bind that finished.
 */
function makeChainResponder(): { internals: ChainResponder; server: ChainServer } {
  const server = makeChainServer();
  const responder = Object.create(Responder.prototype) as Responder;

  Object.assign(responder, {
    announcedServices: new Map(),
    broadcastInterval: undefined,
    currentProber: undefined,
    delayedMulticastResponses: [],
    departures: 0,
    ignoreUnicastResponseFlag: undefined,
    optionsString: "",
    promiseChain: Promise.resolve(),
    refCount: 1,
    server,
    servicePointer: new Map(),
    servicesWithRecordsOut: new Map(),
    shutdownController: new AbortController(),
    truncatedQueries: new Map(),
  });

  return { internals: responder as unknown as ChainResponder, server };
}

/* Creates a service wired to the fake Responder through the internal events Responder.createService binds, every callback a publish or a republish hands
 * the Responder wrapped in a spy first, so a row can count how often each advertisement settled and with what. Its records hold no address unless a row
 * hands it a network manager whose interfaces do.
 */
function makeChainService(internals: ChainResponder, name: string, options: Partial<ServiceOptions> = {}, manager = networkManager):
{ callbacks: jest.Mock[]; service: CiaoService } {
  const service = new CiaoService(manager, { name, port: 4711, type: "http", ...options });
  const callbacks: jest.Mock[] = [];
  const recorded = (callback: PublishCallback): PublishCallback => {
    const spy = jest.fn(callback);

    callbacks.push(spy);
    return spy;
  };

  service.on(InternalServiceEvent.PUBLISH, (callback: PublishCallback) => internals.advertiseService(service, recorded(callback)));
  service.on(InternalServiceEvent.UNPUBLISH, (callback: UnpublishCallback) => internals.unpublishService(service, callback));
  service.on(InternalServiceEvent.REPUBLISH, (callback: PublishCallback) => internals.republishService(service, recorded(callback)));

  return { callbacks, service };
}

/* Gives the fake server one bound interface and records, in order, each packet it is given to announce or withdraw a service, and its own shutdown. A
 * packet reads as an announcement or a goodbye by the ttl of its type PTR, which a goodbye sets to zero, then as the service's instance name, then as
 * "with addresses" when it carries an A record.
 */
function recordTraffic(server: ChainServer): string[] {
  const traffic: string[] = [];

  server.getBoundInterfaceNames.mockReturnValue(["en0"]);
  server.send.mockImplementation(async packet => {
    const records = [...(packet as DNSPacket).answers.values()];
    const typePTR = records.find(record => record.type === RType.PTR) as PTRRecord;

    traffic.push((typePTR.ttl === 0 ? "goodbye " : "announcement ") + typePTR.ptrName.split(".")[0]
      + (records.some(record => record.type === RType.A) ? " with addresses" : ""));
    return { interface: "en0", status: "fulfilled" };
  });
  server.shutdown.mockImplementation(() => {
    traffic.push("server shut down");
  });

  return traffic;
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
  await jest.advanceTimersByTimeAsync(milliseconds);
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

// Advertises a service and runs the clock past its probing and its last announcement, so it ends ANNOUNCED.
async function makeAnnouncedChainService(internals: ChainResponder, name: string): Promise<{ callbacks: jest.Mock[]; service: CiaoService }> {
  const made = makeChainService(internals, name);

  void made.service.advertise();
  await advance(4000);
  expect(made.service.serviceState).toBe(ServiceState.ANNOUNCED);

  return made;
}

describe(Responder, () => {
  describe("handleServiceRecordUpdate - rejection handling", () => {
    let logSpy: jest.SpyInstance;

    beforeEach(() => {
      logSpy = jest.spyOn(console, "log").mockImplementation(() => { /* swallow */ });
    });

    afterEach(() => {
      logSpy.mockRestore();
    });

    // Regression: handleServiceRecordUpdate only wired the success branch of
    // the broadcast promise, so encode/assert failures inside
    // sendResponseBroadcast surfaced as unhandled rejections (#69-style
    // orphan rejection). The rejection handler must instead notify the
    // optional callback with the underlying error.
    it("forwards a synchronous broadcast rejection to the callback", async () => {
      const cause = new Error("encode failed");
      const responder = makeBareResponder(() => Promise.reject(cause));

      const service = makeAnnouncedService();
      const errors: (Error | undefined)[] = [];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (responder as any).handleServiceRecordUpdate(
        service,
        { answers: [], additionals: [] },
        (err?: Error) => errors.push(err),
      );

      // Drain a few microtasks so the rejection handler runs.
      await Promise.resolve();
      await Promise.resolve();

      expect(errors).toHaveLength(1);
      expect(errors[0]).toBe(cause);
      // Failure was also logged so a maintainer can see what happened.
      expect(logSpy).toHaveBeenCalled();
    });

    // The real sendResponseBroadcast is not async: it builds and encodes the packet first, and a record set too big for one packet throws right there. The
    // update is emitted from the txt debounce timer, so a throw escaping here ended the host process.
    it("forwards a synchronous broadcast throw to the callback instead of throwing", async () => {
      const cause = new Error("Couldn't construct a dns response packet from a rr set which fits in an udp payload sized packet!");
      const responder = makeBareResponder(() => {
        throw cause;
      });
      const errors: (Error | undefined)[] = [];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(() => (responder as any).handleServiceRecordUpdate(makeAnnouncedService(), { answers: [], additionals: [] }, (err?: Error) => errors.push(err)))
        .not.toThrow();

      await Promise.resolve();
      await Promise.resolve();

      expect(errors).toEqual([cause]);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("failed to broadcast records update"));
    });

    it("wraps a non-Error rejection reason into an Error for the callback", async () => {
      // sendResponseBroadcast theoretically might reject with a non-Error
      // value; the callback signature is RecordsUpdateCallback and expects an
      // Error. Verify the wrapper.
      const responder = makeBareResponder(() => Promise.reject("encode-string-failure"));

      const service = makeAnnouncedService();
      const errors: (Error | undefined)[] = [];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (responder as any).handleServiceRecordUpdate(
        service,
        { answers: [], additionals: [] },
        (err?: Error) => errors.push(err),
      );

      await Promise.resolve();
      await Promise.resolve();

      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(Error);
      expect((errors[0] as Error).message).toBe("encode-string-failure");
    });
  });

  describe("handleServiceRecordUpdate - log call shape", () => {
    let logSpy: jest.SpyInstance;

    beforeEach(() => {
      logSpy = jest.spyOn(console, "log").mockImplementation(() => { /* swallow */ });
    });

    afterEach(() => {
      logSpy.mockRestore();
    });

    // Regression: console.log was passed a stray trailing `true` argument that
    // the formatter helper did not consume — it ended up rendered into the log
    // line. The fix removes the extra argument; assert there is exactly one.
    it("logs the all-failed broadcast as a single string argument", async () => {
      const responder = makeBareResponder(() => Promise.resolve([
        { status: "rejected", interface: "eth0", reason: new Error("a") },
        { status: "rejected", interface: "eth1", reason: new Error("b") },
      ]));

      const service = makeAnnouncedService();
      const callbackErrors: (Error | undefined)[] = [];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (responder as any).handleServiceRecordUpdate(
        service,
        { answers: [], additionals: [] },
        (err?: Error) => callbackErrors.push(err),
      );

      // The .then() handler runs on a microtask — wait for it.
      await Promise.resolve();
      await Promise.resolve();

      expect(logSpy).toHaveBeenCalledTimes(1);
      const args = logSpy.mock.calls[0];
      expect(args).toHaveLength(1);
      expect(typeof args[0]).toBe("string");
      // The stray-arg regression shape would have args[1] === true.
      expect(args[1]).toBeUndefined();

      // And the callback should still be notified with an Error.
      expect(callbackErrors).toHaveLength(1);
      expect(callbackErrors[0]).toBeInstanceOf(Error);
    });
  });

  describe("delayed multicast responses", () => {
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it("logs a failed send instead of throwing out of the timer", () => {
      // The delayed send runs from a timer, so anything other than a missing interface used to be
      // re-thrown there - an uncaught exception, and the end of the host process
      jest.useFakeTimers();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => { /* swallow */ });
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

      expect(() => jest.advanceTimersByTime(200)).not.toThrow();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Failed to send a delayed response on en0: Cannot send packets before server is not bound!"));
    });
  });

  describe("periodic broadcasts", () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    // A responder whose server holds the named sockets of one dual-stack interface and answers each question with a fresh PTR response. A send
    // naming a socket the server does not hold throws, as the server's own send does.
    function broadcastOn(bound: string[], typePTRs = ["_hap._tcp.local."]) {
      const networkInterface = { name: "eth0", loopback: false, mac: "00:00:00:00:00:00", ipv4: "192.168.1.2", ipv4Netaddress: "192.168.1.0", ipv6: "fe80::1" };
      const sendResponse = jest.fn((packet: unknown, name: string) => {
        if (!bound.includes(name)) {
          throw new Error("Could not find socket for given network interface '" + name + "'");
        }
      });
      const responder = Object.create(Responder.prototype) as Responder;
      const shutdownController = new AbortController();
      /* eslint-disable @typescript-eslint/no-explicit-any */
      (responder as any).shutdownController = shutdownController;
      (responder as any).server = {
        getNetworkManager: () => ({ getInterfaceMap: () => new Map([[networkInterface.name, networkInterface]]) }),
        getBoundInterfaceNames: () => bound.values(),
        sendResponse,
      };
      (responder as any).announcedServices = new Map(typePTRs.map((typePTR, index) => [ "service" + index, { getTypePTR: () => typePTR }]));
      const answerQuestion = jest.fn((question: Question) => {
        const response = new QueryResponse();
        response.addAnswer(new PTRRecord(question.name, "Test." + question.name));
        return [response];
      });
      (responder as any).answerQuestion = answerQuestion;
      const broadcast = () => (responder as any).handlePeriodicBroadcasts();
      /* eslint-enable @typescript-eslint/no-explicit-any */
      return { answerQuestion, broadcast, sendResponse, shutdownController };
    }

    it("asks itself for every announced service type once, whatever the type", () => {
      const { answerQuestion, broadcast, sendResponse } = broadcastOn(["eth0"], [ "_http._tcp.local.", "_hap._tcp.local.", "_http._tcp.local." ]);

      broadcast();

      expect(answerQuestion.mock.calls.map(call => call[0].name)).toEqual([ "_http._tcp.local.", "_hap._tcp.local." ]);
      expect(sendResponse).toHaveBeenCalled();
    });

    it("sends nothing while no service is announced", () => {
      const { broadcast, sendResponse } = broadcastOn(["eth0"], []);

      broadcast();

      expect(sendResponse).not.toHaveBeenCalled();
    });

    it("sends on the IPv6 socket of an interface whose IPv4 socket is not bound", () => {
      const { broadcast, sendResponse } = broadcastOn(["eth0/6"]);

      expect(broadcast).not.toThrow();
      expect(sendResponse).toHaveBeenCalled();
      expect(sendResponse.mock.calls.map(call => call[1])).toStrictEqual(sendResponse.mock.calls.map(() => "eth0/6"));
    });

    it("sends on the IPv4 socket of an interface whose IPv4 and IPv6 sockets are bound", () => {
      const { broadcast, sendResponse } = broadcastOn(["eth0", "eth0/6"]);

      expect(broadcast).not.toThrow();
      expect(sendResponse).toHaveBeenCalled();
      expect(sendResponse.mock.calls.map(call => call[1])).toStrictEqual(sendResponse.mock.calls.map(() => "eth0"));
    });

    it("contains a run that throws and arms the next one, until the Responder is shut down", () => {
      const { answerQuestion, broadcast, sendResponse, shutdownController } = broadcastOn(["eth0"]);

      answerQuestion.mockImplementationOnce(() => {
        throw new Error("The question could not be answered.");
      });

      expect(broadcast).not.toThrow();
      expect(sendResponse).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(1);

      // The next run comes within 30 seconds and goes through.
      jest.advanceTimersByTime(30000);
      expect(sendResponse).toHaveBeenCalledTimes(1);

      jest.clearAllTimers();
      shutdownController.abort();
      broadcast();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  // The Responder built by its own constructor, over a network manager whose reads of the interfaces the row answers.
  describe("start-up", () => {
    const en0: NetworkInterface = {
      name: "en0", loopback: false, mac: "00:00:5e:00:53:01", ip4Netmask: "255.255.255.0", ipv4: "192.0.2.5", ipv4Netaddress: "192.0.2.0",
    };
    const Constructed = Responder as unknown as new () => {
      promiseChain: Promise<void>;
      server: MDNSServer;
      createService: Responder["createService"];
      shutdown: Responder["shutdown"];
    };
    let readInterfaces: jest.SpyInstance;

    beforeEach(() => {
      jest.useFakeTimers();
      jest.spyOn(Math, "random").mockReturnValue(0);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      readInterfaces = jest.spyOn(NetworkManager.prototype as any, "getCurrentNetworkInterfaces").mockResolvedValue(new Map());
    });

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it("starts the advertisement queue fulfilled when the sockets cannot be bound, with one warning", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => { /* swallow */ });

      jest.spyOn(MDNSServer.prototype, "bind").mockRejectedValue(new Error("The sockets were refused."));

      const responder = new Constructed();
      const chain = track(responder.promiseChain);

      await advance(0);
      expect(chain).toEqual({ state: "resolved" });
      expect(warn.mock.calls).toEqual([[expect.stringContaining("The sockets were refused.")]]);

      await responder.shutdown();
    });

    it.each([ "finds no interface", "fails" ])("binds and advertises on the interfaces a later check finds, when the first read %s", async first => {
      // Every datagram the one socket is given to send, by whether it is a query or a response.
      const sent: PacketType[] = [];

      jest.spyOn(console, "warn").mockImplementation(() => { /* swallow */ });
      jest.spyOn(dgram, "createSocket").mockImplementation(() => {
        const socket = Object.assign(new EventEmitter(), {
          addMembership: jest.fn(), bind: (_port: number, done: () => void) => done(), close: () => socket.emit("close"),
          send: (message: Buffer, _port: number, _address: string, done: () => void) => {
            sent.push(DNSPacket.decode({ address: "192.0.2.5", family: "IPv4", port: MDNSServer.MDNS_PORT }, message).type);
            done();
          },
          setMulticastInterface: jest.fn(), setMulticastLoopback: jest.fn(), setMulticastTTL: jest.fn(), setRecvBufferSize: jest.fn(), setTTL: jest.fn(),
        }) as unknown as dgram.Socket;

        return socket;
      });

      if (first === "fails") {
        readInterfaces.mockRejectedValueOnce(new Error("The interfaces could not be read."));
      }

      const responder = new Constructed();
      const service = responder.createService({ name: "Kitchen", port: 4711, type: "http" });

      void service.advertise();
      await advance(5000);
      expect(service.serviceState).toBe(ServiceState.ANNOUNCED);
      expect([...responder.server.getBoundInterfaceNames()]).toEqual([]);

      readInterfaces.mockResolvedValue(new Map([[ en0.name, en0 ]]));
      await advance(15000);
      expect([...responder.server.getBoundInterfaceNames()]).toEqual(["en0"]);
      expect(sent).toEqual([
        PacketType.QUERY, PacketType.QUERY, PacketType.QUERY, PacketType.RESPONSE, PacketType.RESPONSE, PacketType.RESPONSE,
      ]);
      expect(service.serviceState).toBe(ServiceState.ANNOUNCED);

      const shutdown = track(responder.shutdown());

      await advance(10);
      expect(shutdown.state).toBe("resolved");
    });
  });

  // What the listeners createService registers do with the outcome of the Responder's own handlers, which these rows replace before the service is created.
  describe("a service's listeners", () => {
    const failure = new Error("The handler failed.");

    function serviceWith(handlers: Partial<Record<"advertiseService" | "republishService" | "unpublishService", () => Promise<void>>>): CiaoService {
      const { internals } = makeChainResponder();

      Object.assign(internals, handlers);
      return (internals as unknown as Responder).createService({ name: "Kitchen", port: 4711, type: "http" });
    }

    it("reject advertise() when the advertisement rejects", async () => {
      await expect(serviceWith({ advertiseService: () => Promise.reject(failure) }).advertise()).rejects.toBe(failure);
    });

    it("reject end() when the withdrawal rejects", async () => {
      await expect(serviceWith({ unpublishService: () => Promise.reject(failure) }).end()).rejects.toBe(failure);
    });

    it("hand a republish that rejects to its callback, a reason that is no Error as one", async () => {
      const callback = jest.fn();

      serviceWith({ republishService: () => Promise.reject(failure) }).emit(InternalServiceEvent.REPUBLISH, callback);
      serviceWith({ republishService: () => Promise.reject("no error") }).emit(InternalServiceEvent.REPUBLISH, callback);
      await drainJobs();

      expect(callback.mock.calls).toEqual([ [failure], [new Error("no error")] ]);
    });

    it("run the handler in the call that emits, and let what it throws through", async () => {
      const advertiseService = jest.fn(() => {
        throw failure;
      });
      const advertised = track(serviceWith({ advertiseService }).advertise());

      expect(advertiseService).toHaveBeenCalledTimes(1);
      await drainJobs();
      expect(advertised).toEqual({ reason: failure, state: "rejected" });
    });
  });

  describe("goodbye for a hostname shared with another service (#20)", () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    function makeService(options: Partial<ServiceOptions>): CiaoService {
      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      return new CiaoService(networkManager, { name: "Living Room", type: "http", port: 4711, ...options });
    }

    /** Whether the goodbye for `leaving` withdraws its address records, while `remaining` is still announced. */
    function goodbyeKeepsAddressRecords(leaving: CiaoService, remaining: CiaoService[]): boolean {
      jest.spyOn(Announcer.prototype, "announce").mockReturnValue(new Promise(() => { /* never sent */ }));
      const responder = Object.create(Responder.prototype) as Responder;
      /* eslint-disable @typescript-eslint/no-explicit-any */
      (responder as any).server = {};
      (responder as any).servicesWithRecordsOut = new Map([ leaving, ...remaining ].map(service => [ service, service.getLowerCasedFQDN() ]));
      (responder as any).goodbye(leaving);
      return (leaving.currentAnnouncer as any).keepAddressRecords;
      /* eslint-enable @typescript-eslint/no-explicit-any */
    }

    it("keeps the address records while another service still uses the hostname", () => {
      expect(goodbyeKeepsAddressRecords(makeService({ type: "http" }), [ makeService({ type: "ipp" }) ])).toBe(true);
    });

    it("withdraws the address records once the last service using the hostname leaves", () => {
      expect(goodbyeKeepsAddressRecords(makeService({ type: "http" }), [])).toBe(false);
    });

    it("withdraws the address records when the other service has another hostname", () => {
      expect(goodbyeKeepsAddressRecords(makeService({ type: "http" }), [ makeService({ type: "ipp", hostname: "Kitchen" }) ])).toBe(false);
    });

    it("withdraws the address records when the other service publishes different ones for the hostname", () => {
      expect(goodbyeKeepsAddressRecords(makeService({ type: "http" }), [ makeService({ type: "ipp", restrictedAddresses: ["en0"] }) ])).toBe(false);
    });
  });

  describe("TXT conflicts for a service without TXT data", () => {
    function conflictType(txt: Buffer[]): number {
      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: "No TXT", type: "http", port: 4711 });
      service.rebuildServiceRecords();
      const record = new TXTRecord(service.getFQDN(), txt);
      /* eslint-disable @typescript-eslint/no-explicit-any */
      return (Responder as any).checkRecordConflictType(service, record, { interface: "en0" } as any);
      /* eslint-enable @typescript-eslint/no-explicit-any */
    }

    // 0 is ConflictType.NO_CONFLICT and 1 CONFLICTING_RDATA; the enum is `const`, so not importable here
    it("does not take its own empty TXT record, as it comes back off the network, for a conflict", () => {
      // an empty TXT record is sent as a single empty string (RFC 6763 6.1.) and decodes as one
      expect(conflictType([Buffer.alloc(0)])).toBe(0);
    });

    it("still takes a TXT record with data for a conflict", () => {
      expect(conflictType([Buffer.from("v=1")])).toBe(1);
    });
  });

  /* Every service a process advertises shares one Responder, which probes them one at a time. These rows hold several services on one fake Responder and
   * drive the real probe step and Prober, unless a row says otherwise, so each reads how one advertisement's outcome reaches the ones queued with it.
   * Probing a service takes 750 ms on the fake clock, the three queries RFC 6762 8.1 sets going out 250 ms apart with the first sent at once, and the
   * announcements that follow run a few seconds more, which a row advances past where it needs the service ANNOUNCED.
   */
  describe("advertise chain on a shared Responder", () => {
    let announceSpy: jest.SpiedFunction<Announcer["announce"]>;

    beforeEach(() => {
      jest.useFakeTimers();
      announceSpy = jest.spyOn(Announcer.prototype, "announce");
      jest.spyOn(Math, "random").mockReturnValue(0);
    });

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it("a service destroyed before its step runs leaves the next service probed and announced", async () => {
      const { internals } = makeChainResponder();
      const probe = jest.fn(async (service: CiaoService) => {
        service.serviceState = ServiceState.PROBING;
        service.serviceState = ServiceState.PROBED;
      });

      internals.probe = probe;

      const destroyed = makeChainService(internals, "Destroyed").service;
      const advertiseDestroyed = track(destroyed.advertise());

      await destroyed.destroy();
      await drainJobs();
      expect(advertiseDestroyed.state).toBe("resolved");
      expect(probe).not.toHaveBeenCalled();

      const next = makeChainService(internals, "Next").service;
      const advertiseNext = track(next.advertise());

      await drainJobs();

      expect({
        advertiseNext: advertiseNext.state,
        announcedNext: announceSpy.mock.calls.length > 0,
        probedNext: probe.mock.calls.some(call => call[0] === next),
        stateNext: next.serviceState,
      }).toEqual({ advertiseNext: "resolved", announcedNext: true, probedNext: true, stateNext: ServiceState.ANNOUNCING });
    });

    it("end() during real probing cancels the Prober, resolves advertise() without announcing, and the next service is probed and announced", async () => {
      const { internals, server } = makeChainResponder();
      const cancelSpy = jest.spyOn(Prober.prototype, "cancel");
      const ending = makeChainService(internals, "Ending").service;
      const next = makeChainService(internals, "Next").service;
      const advertiseEnding = track(ending.advertise());
      const advertiseNext = track(next.advertise());

      await advance(0);
      expect(ending.serviceState).toBe(ServiceState.PROBING);

      await ending.end();
      await drainJobs();

      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(advertiseEnding.state).toBe("resolved");
      expect(ending.serviceState).toBe(ServiceState.UNANNOUNCED);

      await advance(1000);

      expect(advertiseNext.state).toBe("resolved");
      expect(next.serviceState).toBe(ServiceState.ANNOUNCING);
      expect(Array.from(internals.announcedServices.values())).toEqual([next]);
      expect(announceSpy).toHaveBeenCalledTimes(1);
      expect(probedNames(server)).toEqual([ "Ending", "Next", "Next", "Next" ]);
    });

    it("a probe whose sends all fail is retried after 2 s, while the service queued behind it probes at once, and each announces", async () => {
      const { internals, server } = makeChainResponder();
      const failing = makeChainService(internals, "Failing");
      const queued = makeChainService(internals, "Queued").service;
      let releaseQueuedSend: (results: TimedSendResult[]) => void = () => {
        throw new Error("The queued service sent no probe query.");
      };

      server.sendQueryBroadcast
        .mockImplementationOnce(async () => [failedSend])
        // The queued service's first probe query is held past the retry, so the retry lands while that service is still probing.
        .mockImplementationOnce(() => new Promise(resolve => {
          releaseQueuedSend = resolve;
        }));

      const advertiseFailing = track(failing.service.advertise());
      const advertiseQueued = track(queued.advertise());

      await advance(100);
      expect(probedNames(server)).toEqual([ "Failing", "Queued" ]);
      expect(failing.service.serviceState).toBe(ServiceState.UNANNOUNCED);
      expect(queued.serviceState).toBe(ServiceState.PROBING);

      // The retry re-enters at 2 s and waits behind the probing service, as one Prober runs at a time.
      await advance(1900);
      expect(failing.service.serviceState).toBe(ServiceState.UNANNOUNCED);

      releaseQueuedSend([]);
      await advance(2000);

      expect(probedNames(server)).toEqual([ "Failing", "Queued", "Queued", "Queued", "Failing", "Failing", "Failing" ]);
      expect(advertiseFailing.state).toBe("resolved");
      expect(advertiseQueued.state).toBe("resolved");
      expect(failing.callbacks).toHaveLength(1);
      expect(failing.callbacks[0].mock.calls).toEqual([[]]);
      expect(failing.service.serviceState).toBe(ServiceState.ANNOUNCING);
      expect(queued.serviceState).toBe(ServiceState.ANNOUNCING);
    });

    it("a probe that keeps failing warns on the console once, at the fifth failure in a row, and again only after an announcement got through", async () => {
      const { internals, server } = makeChainResponder();
      const { service } = makeChainService(internals, "Failing");
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

      server.sendQueryBroadcast.mockImplementation(async () => [failedSend]);
      void service.advertise();

      // Four failed attempts: at 0, 2, 4 and 6 seconds.
      await advance(7000);
      expect(warn).not.toHaveBeenCalled();

      await advance(2000);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("[Failing._http._tcp.local.] Failed probing 5 times in a row"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Last reason: Probing failed as of socket errors!"));

      await advance(20000);
      expect(warn).toHaveBeenCalledTimes(1);

      // The sends work again: the service is announced, and the count starts over.
      server.sendQueryBroadcast.mockImplementation(async () => []);
      await advance(6000);
      expect(service.serviceState).toBe(ServiceState.ANNOUNCED);

      void service.end();
      await advance(3000);
      expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);

      server.sendQueryBroadcast.mockImplementation(async () => [failedSend]);
      void service.advertise();
      await advance(9000);
      expect(warn).toHaveBeenCalledTimes(2);
    });

    it("a probe failure count starts over when end() withdraws the advertisement", async () => {
      const { internals, server } = makeChainResponder();
      const { service } = makeChainService(internals, "Failing");
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

      server.sendQueryBroadcast.mockImplementation(async () => [failedSend]);
      void service.advertise();

      // Four failed attempts: at 0, 2, 4 and 6 seconds. end() withdraws the advertisement before the fifth.
      await advance(7000);
      void service.end();
      await advance(3000);
      expect(warn).not.toHaveBeenCalled();

      // A new advertisement that fails once has failed once in a row, not five times.
      void service.advertise();
      await advance(1000);
      expect(warn).not.toHaveBeenCalled();
    });

    it("end() on a queued advertisement resolves it, its step probes nothing, and the service after it is unaffected", async () => {
      const { internals, server } = makeChainResponder();
      const first = makeChainService(internals, "First").service;
      const ended = makeChainService(internals, "Ended").service;
      const last = makeChainService(internals, "Last").service;

      void first.advertise();

      const advertiseEnded = track(ended.advertise());
      const advertiseLast = track(last.advertise());

      await advance(0);
      expect(first.serviceState).toBe(ServiceState.PROBING);

      const endEnded = track(ended.end());

      await drainJobs();
      expect(endEnded.state).toBe("resolved");

      await advance(2000);

      expect(advertiseEnded.state).toBe("resolved");
      expect(ended.serviceState).toBe(ServiceState.UNANNOUNCED);
      expect(probedNames(server)).toEqual([ "First", "First", "First", "Last", "Last", "Last" ]);
      expect(advertiseLast.state).toBe("resolved");
      expect(first.serviceState).toBe(ServiceState.ANNOUNCING);
      expect(last.serviceState).toBe(ServiceState.ANNOUNCING);
    });

    describe("a second advertise() of the same service", () => {
      it("while probing settles when the attempt it joined succeeds, each callback firing once", async () => {
        const { internals, server } = makeChainResponder();
        const { callbacks, service } = makeChainService(internals, "Twice");
        const firstCall = track(service.advertise());

        await advance(0);
        expect(service.serviceState).toBe(ServiceState.PROBING);

        const secondCall = track(service.advertise());

        await advance(1000);
        await advance(5000);

        expect(firstCall.state).toBe("resolved");
        expect(secondCall.state).toBe("resolved");
        expect(callbacks.map(callback => callback.mock.calls)).toEqual([ [[]], [[]] ]);
        expect(server.sendQueryBroadcast).toHaveBeenCalledTimes(3);
      });

      it("while probing settles when the attempt it joined fails, while the first caller settles once its retry succeeds", async () => {
        const { internals, server } = makeChainResponder();
        const { callbacks, service } = makeChainService(internals, "Twice");
        let failFirstSend: (results: TimedSendResult[]) => void = () => {
          throw new Error("No probe query was sent.");
        };

        server.sendQueryBroadcast.mockImplementationOnce(() => new Promise(resolve => {
          failFirstSend = resolve;
        }));

        const firstCall = track(service.advertise());

        await drainJobs();
        expect(service.serviceState).toBe(ServiceState.PROBING);

        const secondCall = track(service.advertise());

        await advance(0);
        failFirstSend([failedSend]);
        await drainJobs();

        expect(secondCall.state).toBe("resolved");
        expect(firstCall.state).toBe("pending");

        await advance(3000);
        await advance(5000);

        expect(firstCall.state).toBe("resolved");
        expect(callbacks.map(callback => callback.mock.calls)).toEqual([ [[]], [[]] ]);
        expect(service.serviceState).toBe(ServiceState.ANNOUNCED);
      });

      it("queued before the first probes settles without probing again, each callback firing once", async () => {
        const { internals, server } = makeChainResponder();
        const { callbacks, service } = makeChainService(internals, "Twice");
        const firstCall = track(service.advertise());
        const secondCall = track(service.advertise());

        await advance(1000);
        await advance(5000);

        expect(firstCall.state).toBe("resolved");
        expect(secondCall.state).toBe("resolved");
        expect(callbacks.map(callback => callback.mock.calls)).toEqual([ [[]], [[]] ]);
        expect(server.sendQueryBroadcast).toHaveBeenCalledTimes(3);
        expect(announceSpy).toHaveBeenCalledTimes(1);
      });
    });

    describe("end() while a goodbye is in progress", () => {
      let releaseGoodbye: (result: TimedSendResult) => void;

      // The service is announced, then its goodbye goes out on one bound interface and is held until the row releases it.
      async function sendingGoodbye(): Promise<{ firstEnd: Settlement; secondEnd: Settlement }> {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");

        server.getBoundInterfaceNames.mockReturnValue(["en0"]);
        server.send.mockImplementationOnce(() => new Promise(resolve => {
          releaseGoodbye = resolve;
        }));

        const firstEnd = track(service.end());
        const secondEnd = track(service.end());

        await advance(0);
        expect(server.send).toHaveBeenCalledTimes(1);
        expect(firstEnd.state).toBe("pending");
        expect(secondEnd.state).toBe("pending");

        return { firstEnd, secondEnd };
      }

      it("settles when the goodbye is sent", async () => {
        const { firstEnd, secondEnd } = await sendingGoodbye();

        releaseGoodbye({ interface: "en0", status: "fulfilled" });
        await drainJobs();

        expect(firstEnd.state).toBe("resolved");
        expect(secondEnd.state).toBe("resolved");
      });

      it("settles when the goodbye fails, the failure logged", async () => {
        const logSpy = jest.spyOn(console, "log").mockImplementation(() => { /* swallow */ });
        const { firstEnd, secondEnd } = await sendingGoodbye();

        releaseGoodbye(failedSend);
        await drainJobs();

        expect(firstEnd.state).toBe("resolved");
        expect(secondEnd.state).toBe("resolved");
        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("failed goodbye"));
      });
    });

    it("end() with an announcement packet in flight sends the goodbye last, and the cancelled announcement sends nothing after it", async () => {
      const { internals, server } = makeChainResponder();
      const { service } = makeChainService(internals, "Leaving");
      const releases: Array<(result: TimedSendResult) => void> = [];
      // The ttl of the type PTR tells an announcement, which carries the record's ttl, from a goodbye, which carries zero.
      const sent: string[] = [];

      server.getBoundInterfaceNames.mockReturnValue(["en0"]);
      server.send.mockImplementation(packet => {
        const ptr = [...(packet as DNSPacket).answers.values()].find(record => record.type === RType.PTR)!;

        sent.push(ptr.ttl === 0 ? "goodbye" : "announcement");
        return new Promise(resolve => releases.push(resolve));
      });

      // Probing ends at 750 ms, and the announcer's first packet goes out on the timer after it.
      void service.advertise();
      await advance(760);
      expect(sent).toEqual(["announcement"]);

      // The first announcement is still being sent when end() cancels the announcer and starts the goodbye.
      const ended = track(service.end());

      await advance(0);
      expect(sent).toEqual([ "announcement", "goodbye" ]);

      // The cancelled announcement's send completes while the goodbye is in flight, so it finds the service ANNOUNCING, under the goodbye's announcer.
      releases[0]({ interface: "en0", status: "fulfilled" });
      await drainJobs();
      releases[1]({ interface: "en0", status: "fulfilled" });
      await drainJobs();
      expect(ended.state).toBe("resolved");

      await advance(10000);
      expect(sent).toEqual([ "announcement", "goodbye" ]);
      expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
      expect(jest.getTimerCount()).toBe(0);
    });

    it("end() of one of two services of a type keeps the type in the service type enumeration until the last one ends", async () => {
      const { internals } = makeChainResponder();
      const first = await makeAnnouncedChainService(internals, "First");
      const second = await makeAnnouncedChainService(internals, "Second");
      // The types the responder answers a service type enumeration question (RFC 6763 9.) with.
      const enumeratedTypes = (): string[] => internals.answerQuestion(new Question(Responder.SERVICE_TYPE_ENUMERATION_NAME, QType.PTR, false), "en0")
        .flatMap(response => [...response.asPacket().answers.values()])
        .map(record => (record as PTRRecord).ptrName);

      expect(enumeratedTypes()).toEqual(["_http._tcp.local."]);

      void first.service.end();
      await advance(10);
      expect(first.service.serviceState).toBe(ServiceState.UNANNOUNCED);
      expect(enumeratedTypes()).toEqual(["_http._tcp.local."]);

      void second.service.end();
      await advance(10);
      expect(enumeratedTypes()).toEqual([]);
      expect(internals.servicePointer.size).toBe(0);
    });

    describe("while the packet correcting a ttl is being sent", () => {
      const endpoint: EndpointInfo = { address: "192.0.2.9", interface: "en0", port: MDNSServer.MDNS_PORT };

      /* An announced service hears its own SRV record with a ttl under half its own, and answers with one packet to correct the neighbouring caches
       * (RFC 6762 10.), which is held in flight. Until that packet is sent the service is ANNOUNCING again, under an announcer whose cancellation leaves
       * it ANNOUNCED, where every other announcer leaves it UNANNOUNCED.
       */
      async function correctingTTL(): Promise<{ internals: ChainResponder; release: () => void; server: ChainServer; service: CiaoService }> {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Kitchen");
        let release = (): void => undefined;

        server.getBoundInterfaceNames.mockReturnValue(["en0"]);
        server.send.mockImplementationOnce(() => new Promise(resolve => {
          release = () => resolve({ interface: "en0", status: "fulfilled" });
        }));

        internals.handleResponse(new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), service.getHostname(), 4711, true, 10)], type: PacketType.RESPONSE }),
          endpoint);
        await advance(0);
        expect(server.send).toHaveBeenCalledTimes(1);
        expect(service.serviceState).toBe(ServiceState.ANNOUNCING);

        return { internals, release: () => release(), server, service };
      }

      it("a conflicting record is still resolved: the service probes again and is announced again", async () => {
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => { /* swallow */ });
        const { internals, release, server, service } = await correctingTTL();

        expect(server.sendQueryBroadcast).toHaveBeenCalledTimes(3);

        // Another host claims the service's name with an SRV record of its own.
        internals.handleResponse(new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), "other.local.", 9999, true)], type: PacketType.RESPONSE }), endpoint);
        await drainJobs();
        release();

        // The republish waits a second, then probes for 750 ms and announces.
        await advance(6000);
        expect(server.sendQueryBroadcast).toHaveBeenCalledTimes(6);
        expect(service.serviceState).toBe(ServiceState.ANNOUNCED);
        expect(warnSpy).not.toHaveBeenCalled();
      });

      it("advertise() rejects as for any announced service, where it stayed pending", async () => {
        const { release, service } = await correctingTTL();
        const advertised = track(service.advertise());

        await drainJobs();
        release();
        await advance(6000);

        expect(advertised.state).toBe("rejected");
        expect(String(advertised.reason)).toContain("Can't publish a service that is already announced");
        expect(service.serviceState).toBe(ServiceState.ANNOUNCED);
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

      // The packet in which another host claims the service's name with an SRV record of its own, among the answers unless a row names the other section.
      const conflictFor = (service: CiaoService, section: "additionals" | "answers" = "answers"): DNSPacket =>
        new DNSPacket({ [section]: [new SRVRecord(service.getFQDN(), "other.local.", 9999, true)], type: PacketType.RESPONSE });

      // The probe query of another host for the service's name. Its one proposed record sorts after the first of ours, so that host wins the tiebreak (RFC 6762 8.2).
      const winningProbeFor = (service: CiaoService): DNSPacket => new DNSPacket({
        authorities: [new SRVRecord(service.getFQDN(), "other.local.", 9999)], questions: [new Question(service.getFQDN(), QType.ANY, true)], type: PacketType.QUERY,
      });

      // The packet carrying the service's own SRV record with a ttl under half its own, which the Responder answers with one packet to correct it.
      const lowTTLFor = (service: CiaoService): DNSPacket =>
        new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), service.getHostname(), 4711, true, 10)], type: PacketType.RESPONSE });

      it.each<[string, (service: CiaoService, internals: ChainResponder) => Promise<void>[]]>([
        [ "end() twice", service => [ service.end(), service.end() ] ],
        [ "end() then destroy()", service => [ service.end(), service.destroy() ] ],
        [ "end() twice, then shutdown()", (service, internals) => [ service.end(), service.end(), internals.shutdown() ] ],
        [ "end() then destroy(), then shutdown()", (service, internals) => [ service.end(), service.destroy(), internals.shutdown() ] ],
      ])("by %s in one tick while announcing settles every call with one goodbye", async (_, withdraw) => {
        const { internals, server } = makeChainResponder();
        const traffic = recordTraffic(server);
        const { service } = makeChainService(internals, "Leaving");

        void service.advertise();
        await advance(800);
        expect(service.serviceState).toBe(ServiceState.ANNOUNCING);

        const calls = withdraw(service, internals).map(track);

        await advance(10);
        expect(calls.map(call => call.state)).toEqual(calls.map(() => "resolved"));

        await advance(10000);
        expect(traffic.filter(entry => entry.startsWith("goodbye"))).toEqual(["goodbye Leaving"]);
        expect(traffic.filter(entry => entry.startsWith("announcement"))).toEqual(["announcement Leaving"]);
        expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
        expect(internals.announcedServices.size).toBe(0);
      });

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
        expect(advertised.state).toBe("resolved");
        expect(service.serviceState).toBe(ServiceState.ANNOUNCED);
        expect(traffic).toEqual([ "announcement Returning", "goodbye Returning", "announcement Returning", "announcement Returning", "announcement Returning" ]);
      });

      it("by end() then shutdown() on an announced service sends the goodbye before the server shuts down", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);
        const calls = [ track(service.end()), track(internals.shutdown()) ];

        await advance(10);
        expect(traffic).toEqual([ "goodbye Leaving", "server shut down" ]);
        expect(calls.map(call => call.state)).toEqual([ "resolved", "resolved" ]);
      });

      it("by destroy() on an announced service sends one goodbye", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);
        const destroyed = track(service.destroy());

        await advance(10000);
        expect(destroyed.state).toBe("resolved");
        expect(traffic).toEqual(["goodbye Leaving"]);
        expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
      });

      it("by end() whose goodbye fails on every socket leaves nothing for a later shutdown() to withdraw", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);

        jest.spyOn(console, "log").mockImplementation(() => { /* swallow */ });
        server.send.mockImplementationOnce(async () => failedSend);

        const ended = track(service.end());

        await advance(10);
        expect(ended.state).toBe("resolved");
        expect(internals.servicesWithRecordsOut.size).toBe(0);

        const shutdown = track(internals.shutdown());

        await advance(10);
        expect(shutdown.state).toBe("resolved");
        expect(server.send).toHaveBeenCalledTimes(1);
        expect(traffic).toEqual(["server shut down"]);
      });

      it("by shutdown() waits until every reference to the Responder is released", async () => {
        const { internals, server } = makeChainResponder();

        await makeAnnouncedChainService(internals, "Shared");
        const traffic = recordTraffic(server);

        internals.refCount = 2;

        const first = track(internals.shutdown());

        await advance(10);
        expect(first.state).toBe("resolved");
        expect(traffic).toEqual([]);

        const second = track(internals.shutdown());

        await advance(10);
        expect(second.state).toBe("resolved");
        expect(traffic).toEqual([ "goodbye Shared", "server shut down" ]);
      });

      // Takes an announced service off the network by a network change, with another service being probed, so it waits for its turn to be probed again.
      async function queueBehindAnother(internals: ChainResponder, service: CiaoService): Promise<void> {
        void makeChainService(internals, "Probing").service.advertise();
        await advance(0);
        service.handleNetworkInterfaceUpdate({ added: [] });
        await drainJobs();
      }

      /* The places an announced service is caught in between a network change and its next announcement, its records out all the while. A network change takes
       * it off the announced services and queues it to be probed and announced again, and an announcement that fails there is retried after 2 seconds.
       */
      const placesWithRecordsOut: [string, (internals: ChainResponder, server: ChainServer, service: CiaoService) => Promise<ServiceState>][] = [
        [ "queued to probe again behind another service", async (internals, server, service) => {
          await queueBehindAnother(internals, service);
          return ServiceState.UNANNOUNCED;
        } ],
        [ "being probed again", async (internals, server, service) => {
          service.handleNetworkInterfaceUpdate({ added: [] });
          await advance(300);
          return ServiceState.PROBING;
        } ],
        [ "waiting to retry its announcement", async (internals, server, service) => {
          server.send.mockImplementationOnce(async () => failedSend);
          service.handleNetworkInterfaceUpdate({ added: [] });
          await advance(800);
          return ServiceState.UNANNOUNCED;
        } ],
      ];

      it.each(placesWithRecordsOut)("by end() while the service is %s sends one goodbye, which a second end() joins", async (_, place) => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);

        expect(await place(internals, server, service)).toBe(service.serviceState);

        const first = track(service.end());

        // The handlers of whatever the first call cancelled run before the second.
        await drainJobs();
        expect(service.serviceState).toBe(ServiceState.ANNOUNCING);

        const second = track(service.end());

        await advance(10);
        expect([ first.state, second.state ]).toEqual([ "resolved", "resolved" ]);

        await advance(10000);
        expect(traffic.filter(entry => entry.endsWith("Leaving"))).toEqual(["goodbye Leaving"]);
        expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
        expect(internals.servicesWithRecordsOut.has(service)).toBe(false);
      });

      it.each(placesWithRecordsOut)("by shutdown() while the service is %s sends the goodbye before the server shuts down", async (_, place) => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);

        await place(internals, server, service);

        const shutdown = track(internals.shutdown());

        await advance(10000);
        expect(shutdown.state).toBe("resolved");
        expect(traffic).toEqual([ "goodbye Leaving", "server shut down" ]);
        expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
      });

      /* A record of another name, a goodbye for the service's name (RFC 6762 10.1) and the service's own data, which another responder may hold as well (RFC 6762
       * 9), each leave the service its name. A probe takes any record of its name for an answer whatever the data, so a service being probed hears no copy of its
       * own.
       */
      it.each(placesWithRecordsOut)("by end() while the service is %s sends one goodbye after responses that claim nothing of it", async (_, place) => {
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
        if (state !== ServiceState.PROBING) {
          respond(service.srvRecord(), service.txtRecord(), ...service.allAddressRecords());
        }
        expect(service.serviceState).toBe(state);

        const ended = track(service.end());

        await advance(10000);
        expect(ended.state).toBe("resolved");
        expect(traffic.filter(entry => entry.includes("Leaving"))).toEqual(["goodbye Leaving with addresses"]);
      });

      /* The places an announced service is caught in where a goodbye would name records that are not its own to withdraw. The unique records of a goodbye tell
       * every cache to drop what it holds under their names (RFC 6762 10.2), the records of the host that won the name included, and a service that was
       * renamed announced nothing under the names it carries now.
       */
      const placesWithNothingToWithdraw: [string, (internals: ChainResponder, server: ChainServer, service: CiaoService) => Promise<void>][] = [
        [ "in the delay after a conflict", async (internals, server, service) => {
          internals.handleResponse(conflictFor(service), endpoint);
          await drainJobs();
          expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
        } ],
        [ "renamed while being probed again", async (internals, server, service) => {
          service.handleNetworkInterfaceUpdate({ added: [] });
          await advance(100);
          internals.handleResponse(conflictFor(service), endpoint);
          expect(service.getFQDN()).toBe("Leaving (2)._http._tcp.local.");
          expect(service.serviceState).toBe(ServiceState.PROBING);
        } ],
        [ "queued to probe again, its name claimed meanwhile by an additional record", async (internals, server, service) => {
          // The first probe query of the service ahead is held for good, so that service keeps the queue and announces nothing.
          server.sendQueryBroadcast.mockImplementationOnce(() => new Promise(() => undefined));
          await queueBehindAnother(internals, service);
          internals.handleResponse(conflictFor(service, "additionals"), endpoint);
          expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
        } ],
        [ "waiting out the second after a lost tiebreak, its name claimed meanwhile", async (internals, server, service) => {
          service.handleNetworkInterfaceUpdate({ added: [] });
          await advance(100);

          const queries = server.sendQueryBroadcast.mock.calls.length;

          internals.handleQuery(winningProbeFor(service), endpoint);
          await advance(500);
          // No query followed the lost tiebreak, and the prober reads no response until its next one, so the claim renames nothing.
          expect(server.sendQueryBroadcast).toHaveBeenCalledTimes(queries);
          internals.handleResponse(conflictFor(service), endpoint);
          expect(service.getFQDN()).toBe("Leaving._http._tcp.local.");
          expect(service.serviceState).toBe(ServiceState.PROBING);
        } ],
      ];

      it.each(placesWithNothingToWithdraw)("by end() while the service is %s sends nothing", async (_, place) => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);

        await place(internals, server, service);

        const ended = track(service.end());

        await advance(10000);
        expect(ended.state).toBe("resolved");
        expect(traffic).toEqual([]);
        expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
        expect(internals.servicesWithRecordsOut.size).toBe(0);
      });

      it.each(placesWithNothingToWithdraw)("by shutdown() while the service is %s only shuts the server down", async (_, place) => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);

        await place(internals, server, service);

        const shutdown = track(internals.shutdown());

        await advance(10000);
        expect(shutdown.state).toBe("resolved");
        expect(traffic).toEqual(["server shut down"]);
      });

      it("by end() in the call where another host claims the name of the announcing service sends no goodbye", async () => {
        const { internals, server } = makeChainResponder();
        const traffic = recordTraffic(server);
        const { service } = makeChainService(internals, "Leaving");

        void service.advertise();
        await advance(800);
        expect(service.serviceState).toBe(ServiceState.ANNOUNCING);

        internals.handleResponse(conflictFor(service), endpoint);

        const ended = track(service.end());

        await advance(10000);
        expect(ended.state).toBe("resolved");
        expect(traffic).toEqual(["announcement Leaving"]);
        expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
      });

      it("by end() whose goodbye is being sent when another host claims the name has a shutdown() wait for it", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        let releaseGoodbye = (): void => undefined;

        recordTraffic(server);
        server.send.mockImplementationOnce(() => new Promise(resolve => {
          releaseGoodbye = () => resolve({ interface: "en0", status: "fulfilled" });
        }));

        const ended = track(service.end());

        await advance(0);
        expect(server.send).toHaveBeenCalledTimes(1);
        internals.handleResponse(conflictFor(service), endpoint);

        void internals.shutdown();
        await advance(10);
        expect(server.shutdown).not.toHaveBeenCalled();

        releaseGoodbye();
        await drainJobs();
        expect(ended.state).toBe("resolved");
        expect(server.shutdown).toHaveBeenCalledTimes(1);
      });

      describe("by end() in the call where a rename while being probed again fits no name", () => {
        /* A service being probed again whose name no number fits: the domain of four 59-octet labels leaves the instance label room for "a" and none for " (2)".
         * In the claim another host answers the probe, and the failed rename leaves the service UNANNOUNCED under the name that host holds, while its prober is
         * still the current one until the rejection is handled. So a row makes the claim and its end() in one call.
         */
        async function probingUnderFullName(): Promise<ReturnType<typeof makeChainResponder> & ReturnType<typeof makeChainService>
        & { claim: () => void; traffic: string[] }> {
          const { internals, server } = makeChainResponder();
          const { callbacks, service } = makeChainService(internals, "a", { domain: Array(4).fill("d".repeat(59)).join(".") });

          void service.advertise();
          await advance(4000);

          const traffic = recordTraffic(server);

          service.handleNetworkInterfaceUpdate({ added: [] });
          await advance(100);
          expect(service.serviceState).toBe(ServiceState.PROBING);

          const claim = (): void => {
            internals.handleResponse(conflictFor(service), endpoint);
            expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
            expect(internals.currentProber?.getService()).toBe(service);
          };

          return { callbacks, claim, internals, server, service, traffic };
        }

        it("sends nothing, and the republish calls back after its retry", async () => {
          const { callbacks, claim, internals, service, traffic } = await probingUnderFullName();

          claim();

          const ended = track(service.end());

          await advance(10);
          expect(ended.state).toBe("resolved");
          expect(callbacks[1]).not.toHaveBeenCalled();

          await advance(10000);
          expect(callbacks.map(callback => callback.mock.calls)).toEqual([ [[]], [[]] ]);
          expect(traffic).toEqual([]);
          expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
          expect(internals.servicesWithRecordsOut.size).toBe(0);
        });

        it("lets go of the prober at once, and a later advertise() probes", async () => {
          const { claim, internals, server, service } = await probingUnderFullName();

          claim();

          const ended = track(service.end());

          expect(internals.currentProber).toBeUndefined();
          await advance(10);
          expect(ended.state).toBe("resolved");

          server.sendQueryBroadcast.mockClear();

          const advertised = track(service.advertise());

          await advance(1000);
          expect(advertised.state).toBe("resolved");
          expect(server.sendQueryBroadcast).toHaveBeenCalledTimes(3);
          expect(service.serviceState).toBe(ServiceState.ANNOUNCING);
        });
      });

      describe("of a service whose name another service of this Responder announces while it waits to be probed again", () => {
        /* A service waiting for its turn answers no probe, so the successor finds the name free, and it announces 1500 ms in, after the probe ahead of its own. The
         * service probed after the successor holds the queue until 2250 ms, and the first one waits behind it.
         */
        async function succession(): Promise<{ internals: ChainResponder; server: ChainServer; service: CiaoService; successor: CiaoService; traffic: string[] }> {
          const { internals, server } = makeChainResponder();
          const { service } = await makeAnnouncedChainService(internals, "Leaving");
          const successor = makeChainService(internals, "Leaving").service;
          const traffic = recordTraffic(server);

          for (const queued of [ makeChainService(internals, "Before").service, successor, makeChainService(internals, "Between").service ]) {
            void queued.advertise();
          }
          await advance(0);
          service.handleNetworkInterfaceUpdate({ added: [] });

          return { internals, server, service, successor, traffic };
        }

        it("by end() sends nothing, and the name is withdrawn once, with the service that announced it", async () => {
          const { internals, service, successor, traffic } = await succession();

          await advance(1600);
          expect([ service.serviceState, successor.serviceState ]).toEqual([ ServiceState.UNANNOUNCED, ServiceState.ANNOUNCING ]);

          const ended = track(service.end());

          await advance(10000);
          expect(ended.state).toBe("resolved");
          expect(traffic).not.toContain("goodbye Leaving");
          expect(successor.serviceState).toBe(ServiceState.ANNOUNCED);

          void internals.shutdown();
          await advance(10);
          expect(traffic.filter(entry => entry === "goodbye Leaving")).toHaveLength(1);
        });

        it("by end() just before that announcement has a shutdown() wait for the goodbye being sent", async () => {
          const { internals, server, service, successor, traffic } = await succession();
          let releaseGoodbye = (): void => undefined;

          await advance(1499);
          server.send.mockImplementationOnce(() => new Promise(resolve => {
            releaseGoodbye = () => resolve({ interface: "en0", status: "fulfilled" });
          }));

          const ended = track(service.end());

          await advance(10);
          expect(successor.serviceState).toBe(ServiceState.ANNOUNCING);
          expect(ended.state).toBe("pending");

          void internals.shutdown();
          await advance(10);
          expect(traffic).toContain("goodbye Leaving");
          expect(server.shutdown).not.toHaveBeenCalled();

          releaseGoodbye();
          await drainJobs();
          expect(ended.state).toBe("resolved");
          expect(server.shutdown).toHaveBeenCalledTimes(1);
        });
      });

      it.each<[string, (service: CiaoService, internals: ChainResponder) => Promise<void>, string[]]>([
        [ "end()", service => service.end(), [] ],
        [ "shutdown()", (_, internals) => internals.shutdown(), ["server shut down"] ],
      ])("by %s from a listener of the name change announces nothing", async (_, withdraw, expected) => {
        const { internals, server } = makeChainResponder();
        const traffic = recordTraffic(server);
        const { service } = makeChainService(internals, "Kitchen");
        const withdrawals: Settlement[] = [];

        service.on(ServiceEvent.NAME_CHANGED, () => withdrawals.push(track(withdraw(service, internals))));

        const advertised = track(service.advertise());

        // Another host holds the name, so the service is renamed and probed again, and the event follows once that probe succeeds.
        await advance(100);
        internals.handleResponse(conflictFor(service), endpoint);
        await advance(10000);
        expect(withdrawals.map(withdrawal => withdrawal.state)).toEqual(["resolved"]);
        expect(advertised.state).toBe("resolved");
        expect(traffic).toEqual(expected);
        expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
      });

      describe("of a service that shares its hostname and addresses with another (#20)", () => {
        async function announcedPair(): Promise<{ first: CiaoService; internals: ChainResponder; second: CiaoService; traffic: string[] }> {
          const { internals, server } = makeChainResponder();
          const [ first, second ] = [ "First", "Second" ].map(name => makeChainService(internals, name, { hostname: "shared" }, addressed).service);

          void first.advertise();
          void second.advertise();
          await advance(6000);
          expect([ first.serviceState, second.serviceState ]).toEqual([ ServiceState.ANNOUNCED, ServiceState.ANNOUNCED ]);

          return { first, internals, second, traffic: recordTraffic(server) };
        }

        it("keeps the addresses while the other is being probed again", async () => {
          const { first, second, traffic } = await announcedPair();

          second.handleNetworkInterfaceUpdate({ added: [] });
          await advance(300);
          expect(second.serviceState).toBe(ServiceState.PROBING);

          void first.end();
          await advance(10);
          expect(traffic).toEqual(["goodbye First"]);
        });

        it.each([ "announced", "being probed again" ])("withdraws the addresses once, with the last goodbye, on a shutdown with the other %s", async state => {
          const { internals, second, traffic } = await announcedPair();

          if (state === "being probed again") {
            second.handleNetworkInterfaceUpdate({ added: [] });
            await advance(300);
            expect(second.serviceState).toBe(ServiceState.PROBING);
          }

          void internals.shutdown();
          await advance(10);
          expect(traffic).toEqual([ "goodbye First", "goodbye Second with addresses", "server shut down" ]);
        });
      });

      /* Between the call that ends a probe or an announcement and the last handler waiting on it lie several promise jobs, each a place an end() can land. A
       * row places its end() a set number of jobs after that call, by the timer that ends the probe or by wrapping the announcer's own settling.
       */
      const jobCounts = [ 0, 1, 2, 3, 4, 5, 6, 7, 8 ];

      it.each(jobCounts)("by end() %d promise jobs after the last probe query settles, with a goodbye exactly when an announcement had started", async jobs => {
        const { internals, server } = makeChainResponder();
        const traffic = recordTraffic(server);
        const { service } = makeChainService(internals, "Leaving");
        const advertised = track(service.advertise());
        let ended = undefined as Settlement | undefined;
        let announcing = false;

        await advance(749);
        expect(server.sendQueryBroadcast).toHaveBeenCalledTimes(3);

        jest.advanceTimersByTime(1);
        await afterJobs(jobs, () => {
          announcing = announceSpy.mock.calls.length > 0;
          ended = track(service.end());
        });

        await advance(10000);
        expect(ended?.state).toBe("resolved");
        expect(advertised.state).toBe("resolved");
        expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
        expect(traffic).toEqual(announcing ? ["goodbye Leaving"] : []);
      });

      it.each([ "resolves", "fails" ].flatMap(outcome => jobCounts.map((jobs): [number, string] => [ jobs, outcome ])))(
        "by end() %d promise jobs after the last announcement %s settles with one goodbye", async (jobs, outcome) => {
          const { internals, server } = makeChainResponder();
          const traffic = recordTraffic(server);
          const { service } = makeChainService(internals, "Leaving");
          let ended = undefined as Settlement | undefined;

          void service.advertise();
          await advance(3000);
          expect(traffic).toEqual([ "announcement Leaving", "announcement Leaving" ]);

          settleThen(service.currentAnnouncer!, outcome === "resolves" ? "promiseResolve" : "promiseReject", () => void afterJobs(jobs, () => {
            ended = track(service.end());
          }));
          traffic.length = 0;

          if (outcome === "fails") {
            server.send.mockImplementationOnce(async () => failedSend);
          }

          await advance(20000);
          expect(ended?.state).toBe("resolved");
          expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
          expect(traffic).toEqual([ ...(outcome === "resolves" ? ["announcement Leaving"] : []), "goodbye Leaving" ]);
        });

      // An end() nobody awaits is followed by an advertise() in the same tick, or a few promise jobs later, and the service is wanted again.
      describe("followed by advertise() leaves the service announced, with one goodbye between", () => {
        const returned = [ "goodbye Returning", "announcement Returning", "announcement Returning", "announcement Returning" ];

        it.each([ 0, 1, 2, 3 ])("%d promise jobs after an end() while announcing", async jobs => {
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

          expect([ ended.state, advertised?.state ]).toEqual([ "resolved", "resolved" ]);
          expect(service.serviceState).toBe(ServiceState.ANNOUNCED);
          expect(traffic).toEqual(returned);
        });

        it("while the goodbye is being sent", async () => {
          const { internals, server } = makeChainResponder();
          const { service } = await makeAnnouncedChainService(internals, "Returning");
          const traffic = recordTraffic(server);
          let releaseGoodbye = (): void => undefined;

          server.send.mockImplementationOnce(() => new Promise(resolve => {
            releaseGoodbye = () => resolve({ interface: "en0", status: "fulfilled" });
          }));

          const ended = track(service.end());

          await advance(0);
          expect(server.send).toHaveBeenCalledTimes(1);

          const advertised = track(service.advertise());

          await drainJobs();
          expect([ ended.state, advertised.state ]).toEqual([ "pending", "pending" ]);

          releaseGoodbye();
          await advance(10000);
          expect([ ended.state, advertised.state ]).toEqual([ "resolved", "resolved" ]);
          expect(service.serviceState).toBe(ServiceState.ANNOUNCED);
          // The held goodbye went to the held send, so what is recorded is all that followed it.
          expect(traffic).toEqual(returned.slice(1));
        });
      });

      /* The end of whatever holds an announced service: the probe a network change starts, its last announcement and the packet correcting a ttl. The action
       * runs in the very call that ends it, ahead of every handler waiting on it.
       */
      it.each<[string, (internals: ChainResponder, service: CiaoService, act: () => void) => Promise<void>]>([
        [ "its repeated probe", async (_, service, act) => {
          service.handleNetworkInterfaceUpdate({ added: [] });
          await advance(749);
          jest.advanceTimersByTime(1);
          act();
        } ],
        [ "its last announcement", async (_, service, act) => {
          service.handleNetworkInterfaceUpdate({ added: [] });
          await advance(3000);
          settleThen(service.currentAnnouncer!, "promiseResolve", act);
        } ],
        [ "the packet correcting a ttl", async (internals, service, act) => {
          internals.handleResponse(lowTTLFor(service), endpoint);
          settleThen(service.currentAnnouncer!, "promiseResolve", act);
        } ],
      ])("by end() up to 3 promise jobs after the end of %s, with advertise() up to 3 after that, leaves the service announced", async (_, reachEnd) => {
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

        expect(outcomes).toEqual(expected);
      });

      it("by end() while the packet correcting a ttl is being sent sends one goodbye, and the service stays withdrawn", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Leaving");
        const traffic = recordTraffic(server);

        internals.handleResponse(lowTTLFor(service), endpoint);
        await advance(0);
        expect(traffic).toEqual(["announcement Leaving"]);
        traffic.length = 0;

        internals.handleResponse(lowTTLFor(service), endpoint);
        expect(service.serviceState).toBe(ServiceState.ANNOUNCING);

        const ended = track(service.end());

        await advance(10000);
        expect(ended.state).toBe("resolved");
        expect(traffic).toEqual(["goodbye Leaving"]);
        expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
      });

      it.each([ 0, 1, 2, 3 ])("by end() during the ttl packet, with advertise() %d promise jobs after it, leaves the service announced", async jobs => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Returning");
        const traffic = recordTraffic(server);
        let advertised = undefined as Settlement | undefined;

        internals.handleResponse(lowTTLFor(service), endpoint);
        expect(service.serviceState).toBe(ServiceState.ANNOUNCING);

        const ended = track(service.end());

        await afterJobs(jobs, () => {
          advertised = track(service.advertise());
        });
        await advance(10000);

        expect([ ended.state, advertised?.state ]).toEqual([ "resolved", "resolved" ]);
        expect(service.serviceState).toBe(ServiceState.ANNOUNCED);
        expect(traffic).toEqual([ "goodbye Returning", "announcement Returning", "announcement Returning", "announcement Returning" ]);
      });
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
        server.send.mockImplementationOnce(async () => failedSend);
        announceSpy.mockImplementationOnce(function(this: Announcer) {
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
        expect(advertised?.state).toBe("resolved");
        expect(service.serviceState).toBe(ServiceState.ANNOUNCED);
        expect(traffic).toEqual([ "announcement Failing", "announcement Failing", "announcement Failing" ]);
      });

      it("a republish calls back without an error, and the service is announced", async () => {
        const callback = jest.fn();
        let republished = undefined as Settlement | undefined;
        const { service, traffic } = await whenAnnouncementFails((internals, failing) => {
          republished = track(internals.republishService(failing, callback));
        });

        await advance(10000);
        expect(republished?.state).toBe("resolved");
        expect(callback.mock.calls).toEqual([[]]);
        expect(service.serviceState).toBe(ServiceState.ANNOUNCED);
        expect(traffic).toEqual([ "announcement Failing", "announcement Failing", "announcement Failing" ]);
      });
    });

    it("the republish delayed after a conflict leaves alone an advertisement made meanwhile", async () => {
      const { internals } = makeChainResponder();
      const { service } = await makeAnnouncedChainService(internals, "Conflicted");
      const cancelSpy = jest.spyOn(Announcer.prototype, "cancel");
      const callback = jest.fn();
      const republished = track(internals.republishService(service, callback, true));
      const advertised = track(service.advertise());

      // The advertisement probes for 750 ms and is announcing by the time the republish falls due at one second.
      await advance(900);
      expect(advertised.state).toBe("resolved");
      expect(service.serviceState).toBe(ServiceState.ANNOUNCING);

      const announcer = service.currentAnnouncer;

      await advance(200);
      expect(republished.state).toBe("resolved");
      expect(callback.mock.calls).toEqual([[]]);
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(service.currentAnnouncer).toBe(announcer);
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
        expect(instances.has("")).toBe(false);

        // getResponder() registers a new Responder under the options the old one had.
        instances.set("", newer.internals);

        expect(old.internals.shutdown()).toBe(firstShutdown);
        await drainJobs();
        expect(instances.get("")).toBe(newer.internals);
        expect(old.server.shutdown).toHaveBeenCalledTimes(1);
      } finally {
        instances.delete("");
      }
    });

    it("shutdown() while a probe retry is pending resolves that advertise(), and no probe or timer follows", async () => {
      const { internals, server } = makeChainResponder();
      const { callbacks, service } = makeChainService(internals, "Retrying");

      server.sendQueryBroadcast.mockImplementation(async () => [failedSend]);

      const advertised = track(service.advertise());

      await advance(0);
      expect(server.sendQueryBroadcast).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(1);

      const shutdown = track(internals.shutdown());

      await drainJobs();

      expect(advertised.state).toBe("resolved");
      expect(callbacks[0].mock.calls).toEqual([[]]);
      expect(shutdown.state).toBe("resolved");
      expect(server.shutdown).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);

      await advance(5000);
      expect(server.sendQueryBroadcast).toHaveBeenCalledTimes(1);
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
      server.getBoundInterfaceNames.mockReturnValue(["en0"]);
      server.send
        .mockImplementationOnce(async () => failedSend)
        .mockImplementationOnce(() => new Promise(resolve => {
          releasePendingGoodbye = resolve;
        }));
      server.shutdown.mockImplementation(() => {
        order.push("server shut down");
      });

      const shutdown = track(internals.shutdown());

      await advance(0);
      expect(server.send).toHaveBeenCalledTimes(2);
      expect(server.shutdown).not.toHaveBeenCalled();
      expect(shutdown.state).toBe("pending");

      order.push("pending goodbye sent");
      releasePendingGoodbye({ interface: "en0", status: "fulfilled" });
      await drainJobs();

      expect(order).toEqual([ "pending goodbye sent", "server shut down" ]);
      expect(shutdown.state).toBe("rejected");
      expect(shutdown.reason).toEqual(new Error("Goodbye failed as of socket errors!"));

      // Each goodbye's send races a timeout that expires on its own, so the row reads the timers once that has passed.
      await advance(MDNSServer.SEND_TIMEOUT);
      expect(jest.getTimerCount()).toBe(0);
    });

    it("shutdown() while advertisements are queued behind a probing service: none of them probes, and every advertise() resolves", async () => {
      const { internals, server } = makeChainResponder();
      const probing = makeChainService(internals, "Probing").service;
      const queued = [ makeChainService(internals, "Second").service, makeChainService(internals, "Third").service ];
      const advertisements = [ probing, ...queued ].map(service => track(service.advertise()));

      await advance(0);
      expect(probing.serviceState).toBe(ServiceState.PROBING);

      void internals.shutdown();
      await drainJobs();

      expect(advertisements.map(advertisement => advertisement.state)).toEqual([ "resolved", "resolved", "resolved" ]);

      await advance(5000);

      expect(probedNames(server)).toEqual(["Probing"]);
      expect(announceSpy).not.toHaveBeenCalled();
      expect([ probing, ...queued ].map(service => service.serviceState)).toEqual([ ServiceState.UNANNOUNCED, ServiceState.UNANNOUNCED, ServiceState.UNANNOUNCED ]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it("end() with a probe query in flight, then an immediate advertise(): the cancelled Prober sends nothing more and renames nothing", async () => {
      const { internals, server } = makeChainResponder();
      const sendProbeRequest = jest.spyOn(Prober.prototype as unknown as { sendProbeRequest(): void }, "sendProbeRequest");
      const { service } = makeChainService(internals, "Kitchen");
      // An announced service under the same name, so a conflict check by any Prober renames the probing service.
      const twin = new CiaoService(networkManager, { name: "Kitchen", port: 4712, type: "http" });
      const nameChanges = jest.fn();
      let releaseCancelledSend: (results: TimedSendResult[]) => void = () => {
        throw new Error("The cancelled Prober sent no probe query.");
      };

      service.on(ServiceEvent.NAME_CHANGED, nameChanges);
      internals.announcedServices.set(twin.getLowerCasedFQDN(), twin);
      server.sendQueryBroadcast.mockImplementationOnce(() => new Promise(resolve => {
        releaseCancelledSend = resolve;
      }));

      void service.advertise();
      await advance(0);

      const cancelledProber = sendProbeRequest.mock.contexts[0];

      await service.end();
      void service.advertise();
      await drainJobs();
      expect(service.serviceState).toBe(ServiceState.PROBING);
      // The new Prober's first query is due at once and has not gone out, so this is its timer and nothing else.
      expect(jest.getTimerCount()).toBe(1);

      releaseCancelledSend([]);
      await drainJobs();

      expect(service.getFQDN()).toBe("Kitchen._http._tcp.local.");
      expect(jest.getTimerCount()).toBe(1);

      // The new Prober's own conflict check renames the service, once.
      await advance(5000);
      expect(sendProbeRequest.mock.contexts.filter(context => context === cancelledProber)).toHaveLength(1);
      expect(nameChanges.mock.calls).toEqual([["Kitchen (2)"]]);
    });

    describe("a republish", () => {
      let exitSpy: jest.SpiedFunction<typeof process.exit>;

      beforeEach(() => {
        exitSpy = jest.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      });

      it("after a conflict, with its delay pending when shutdown() lands, calls back with no error and probes nothing", async () => {
        const { internals, server } = makeChainResponder();
        const { service } = await makeAnnouncedChainService(internals, "Conflicted");
        const traffic = recordTraffic(server);
        const callback = jest.fn();
        const probesBefore = server.sendQueryBroadcast.mock.calls.length;

        void internals.republishService(service, callback, true);
        await drainJobs();
        expect(jest.getTimerCount()).toBe(1);

        void internals.shutdown();
        await drainJobs();

        expect(callback.mock.calls).toEqual([[]]);

        // The republish is called without the conflict that leads to it, which would leave nothing to withdraw, so the records are still out and the
        // shutdown says goodbye for them.
        await advance(0);
        expect(traffic).toEqual([ "goodbye Conflicted", "server shut down" ]);
        expect(server.sendQueryBroadcast).toHaveBeenCalledTimes(probesBefore);
        expect(jest.getTimerCount()).toBe(0);
      });

      it("after a network change, queued behind a probing service when shutdown() lands, calls back with no error and probes nothing", async () => {
        const { internals, server } = makeChainResponder();
        const changed = await makeAnnouncedChainService(internals, "Changed");
        const probing = makeChainService(internals, "Probing").service;

        void probing.advertise();
        await advance(0);
        expect(probing.serviceState).toBe(ServiceState.PROBING);

        changed.service.handleNetworkInterfaceUpdate({ added: [] });
        await drainJobs();
        expect(changed.service.serviceState).toBe(ServiceState.UNANNOUNCED);

        void internals.shutdown();
        await drainJobs();

        expect(changed.callbacks.map(callback => callback.mock.calls)).toEqual([ [[]], [[]] ]);
        expect(exitSpy).not.toHaveBeenCalled();
        expect(probedNames(server)).toEqual([ "Changed", "Changed", "Changed", "Probing" ]);
      });

      it("after a network change, outside shutdown, probes and announces the service again", async () => {
        const { internals, server } = makeChainResponder();
        const changed = await makeAnnouncedChainService(internals, "Changed");

        changed.service.handleNetworkInterfaceUpdate({ added: [] });
        await advance(1000);

        expect(changed.callbacks.map(callback => callback.mock.calls)).toEqual([ [[]], [[]] ]);
        expect(exitSpy).not.toHaveBeenCalled();
        expect(probedNames(server)).toEqual([ "Changed", "Changed", "Changed", "Changed", "Changed", "Changed" ]);
        expect(changed.service.serviceState).toBe(ServiceState.ANNOUNCING);
      });
    });

    it("a probe retry whose service a later advertise() has announced meanwhile calls back and leaves that announcement alone", async () => {
      const { internals, server } = makeChainResponder();
      const cancelSpy = jest.spyOn(Announcer.prototype, "cancel");
      const { callbacks, service } = makeChainService(internals, "Retried");

      server.sendQueryBroadcast.mockImplementationOnce(async () => [failedSend]);

      const firstCall = track(service.advertise());

      await advance(100);
      expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);

      const secondCall = track(service.advertise());

      await advance(1000);
      expect(secondCall.state).toBe("resolved");
      expect(service.serviceState).toBe(ServiceState.ANNOUNCING);

      const announcer = service.currentAnnouncer;

      // The retry of the first call falls due at 2 s.
      await advance(1000);

      expect(firstCall.state).toBe("resolved");
      expect(callbacks.map(callback => callback.mock.calls)).toEqual([ [[]], [[]] ]);
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(service.currentAnnouncer).toBe(announcer);
      expect(server.sendQueryBroadcast).toHaveBeenCalledTimes(4);
    });

    it("an announce retry whose service a later advertise() is announcing meanwhile leaves that announcement alone and probes nothing", async () => {
      const { internals, server } = makeChainResponder();
      const cancelSpy = jest.spyOn(Announcer.prototype, "cancel");
      const retrySpy = jest.spyOn(internals, "advertiseAfter");
      const { callbacks, service } = makeChainService(internals, "Reannounced");

      // The first announcement goes out on one bound interface and fails there, at 750 ms once probing has finished, so its retry falls due at 2750 ms.
      server.getBoundInterfaceNames.mockReturnValue(["en0"]);
      server.send.mockImplementationOnce(async () => failedSend);

      const firstCall = track(service.advertise());

      await advance(800);
      expect(firstCall.state).toBe("resolved");
      expect(service.serviceState).toBe(ServiceState.UNANNOUNCED);
      expect(retrySpy).toHaveBeenCalledTimes(1);

      // The first call settled when announcing began, so only the retry's own promise shows that the retry ran before the reads below.
      const retry = track(retrySpy.mock.results[0].value);
      const secondCall = track(service.advertise());

      await advance(1000);
      expect(secondCall.state).toBe("resolved");
      expect(service.serviceState).toBe(ServiceState.ANNOUNCING);

      const announcer = service.currentAnnouncer;

      await advance(1000);

      expect(retry.state).toBe("resolved");
      expect(callbacks.map(callback => callback.mock.calls)).toEqual([ [[]], [[]] ]);
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(service.currentAnnouncer).toBe(announcer);
      expect(server.sendQueryBroadcast).toHaveBeenCalledTimes(6);
      expect(service.serviceState).toBe(ServiceState.ANNOUNCING);
    });

    /* A conflict with an announced service of the same name renames the probing one. Its Prober checks for that conflict once its first query is out, and
     * probes again one second after the rename, so a rename that fits is probed and announced well inside two seconds.
     */
    describe("a conflict rename", () => {
      it("of a name the number would carry past 63 octets shortens the name, and advertise() resolves under it", async () => {
        const { internals } = makeChainResponder();
        const { service } = makeChainService(internals, "a".repeat(61));
        const twin = new CiaoService(networkManager, { name: "a".repeat(61), port: 4712, type: "http" });
        const nameChanges = jest.fn();

        service.on(ServiceEvent.NAME_CHANGED, nameChanges);
        internals.announcedServices.set(twin.getLowerCasedFQDN(), twin);

        const advertised = track(service.advertise());

        await advance(2000);

        expect(advertised.state).toBe("resolved");
        expect(nameChanges.mock.calls).toEqual([["a".repeat(59) + " (2)"]]);
        expect(service.getFQDN()).toBe("a".repeat(59) + " (2)._http._tcp.local.");
        expect(service.serviceState).toBe(ServiceState.ANNOUNCING);
      });

      // A domain of four 59-octet labels leaves an instance label two octets within the 255 of the FQDN, room for "a" and none for " (2)".
      it("no prefix fits rejects the probe with the service unchanged, and the service queued behind it advertises", async () => {
        const { internals } = makeChainResponder();
        const domain = Array(4).fill("d".repeat(59)).join(".");
        const stuck = makeChainService(internals, "a", { domain }).service;
        const twin = new CiaoService(networkManager, { domain, name: "a", port: 4712, type: "http" });
        const queued = makeChainService(internals, "Queued").service;
        const probe = jest.spyOn(internals, "probe");
        const before = [ stuck.getFQDN(), stuck.getHostname() ];

        internals.announcedServices.set(twin.getLowerCasedFQDN(), twin);

        const advertiseStuck = track(stuck.advertise());
        const advertiseQueued = track(queued.advertise());

        await advance(0);

        const stuckProbe = track(probe.mock.results[0].value);

        await advance(1000);

        expect(stuckProbe.state).toBe("rejected");
        expect(String(stuckProbe.reason)).toContain("The service name 'a' has no prefix that fits with the number ' (2)'");
        expect([ stuck.getFQDN(), stuck.getHostname() ]).toEqual(before);
        expect(stuck.serviceState).toBe(ServiceState.UNANNOUNCED);
        expect(advertiseStuck.state).toBe("pending");
        expect(advertiseQueued.state).toBe("resolved");
        expect(queued.serviceState).toBe(ServiceState.ANNOUNCING);
      });
    });

    /* Node reports an unhandled rejection only after a real turn of the event loop, so this row runs on real timers and ends on one. The listener that
     * reads it is jest-circus's own on the real process, which charges the rejection to the running test and fails it: a listener added through the
     * test's process object never hears the event, as jest hands each test a copy of that object.
     */
    describe("announcement waits of a service", () => {
      const realTurn = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 10));

      beforeEach(() => {
        jest.useRealTimers();
      });

      it("updateTxt() and a network update after the last announcement raise no unhandled rejection when the announcer is then cancelled", async () => {
        const server = makeChainServer();
        const service = new CiaoService(networkManager, { name: "Waiting", port: 4711, type: "http" });
        let announcementReason: unknown = undefined;

        // The one announcement goes out on a bound interface and its send is held, so the announcer has sent its last announcement and is pending.
        server.getBoundInterfaceNames.mockReturnValue(["en0"]);
        server.send.mockImplementation(() => new Promise(() => undefined));
        service.rebuildServiceRecords();
        service.serviceState = ServiceState.ANNOUNCING;

        const announcer = new Announcer(server as unknown as MDNSServer, service, { repetitions: 1 });

        service.currentAnnouncer = announcer;
        // The Responder handles the announcement's own rejection in production, so this row does too and leaves only the waits under test to be read.
        announcer.announce().catch(reason => {
          announcementReason = reason;
        });
        await realTurn();
        expect(announcer.hasSentLastAnnouncement()).toBe(true);

        service.updateTxt({ version: "2" });
        service.handleNetworkInterfaceUpdate({ added: [] });
        await announcer.cancel();
        await realTurn();

        expect(announcementReason).toBe(Announcer.CANCEL_REASON);
      });
    });
  });

  describe("answers to a question on a service's names", () => {
    it("a CNAME question gets no address, SRV or TXT record, while ANY and PTR questions are answered as before", () => {
      const { answer, service } = makeAnsweringResponder({ ipv4: "192.0.2.1", ipv6: "fe80::1" });
      const cnameRecords = [ service.getHostname(), service.getFQDN(), service.getTypePTR() ].flatMap(name => answer(name, QType.CNAME))
        .flatMap(packet => [ ...packet.answers.values(), ...packet.additionals.values() ]);
      const sections = (packets: DNSPacket[]) => packets.map(packet => ({ additionals: typesOf(packet.additionals), answers: typesOf(packet.answers) }));

      expect(cnameRecords.filter(record => ([ RType.A, RType.AAAA, RType.SRV, RType.TXT ] as RType[]).includes(record.type))).toEqual([]);
      expect(sections(answer(service.getHostname(), QType.ANY))).toEqual([{ additionals: [RType.NSEC], answers: [ RType.A, RType.AAAA ] }]);
      expect(sections(answer(service.getFQDN(), QType.ANY)))
        .toEqual([{ additionals: [ RType.A, RType.AAAA, RType.NSEC, RType.NSEC ], answers: [ RType.TXT, RType.SRV ] }]);
      expect(sections(answer(service.getTypePTR(), QType.PTR)))
        .toEqual([{ additionals: [ RType.TXT, RType.SRV, RType.A, RType.AAAA, RType.NSEC, RType.NSEC ], answers: [RType.PTR] }]);
    });

    /* RFC 6762 6.1: a name the service owns uniquely answers a question for a type it holds no record of with an NSEC record, its bitmap the types that
     * exist, while the shared type and subtype PTR names answer no such question. MX (15) is a type ciao publishes nothing of.
     */
    const MX = 15 as QType;

    it.each<[string, Partial<NetworkInterface>, QType, RType[]]>([
      ["an AAAA question on an IPv4-only interface", { ipv4: "192.0.2.1" }, QType.AAAA, [RType.A]],
      ["an A question on an IPv6-only interface", { ipv6: "fe80::1" }, QType.A, [RType.AAAA]],
    ])("%s gets one answer, the address NSEC listing the address type the interface carries", (_, addresses, type, listed) => {
      const { answer, service } = makeAnsweringResponder(addresses);
      const packets = answer(service.getHostname(), type);

      expect(packets.map(packet => typesOf(packet.answers))).toEqual([[RType.NSEC]]);
      expect(nsecTypesOf(packets[0].answers, service.getHostname())).toEqual(listed);
    });

    it.each<[string, Partial<NetworkInterface>, RType[]]>([
      ["an interface carrying both address types", { ipv4: "192.0.2.1", ipv6: "fe80::1" }, [ RType.A, RType.AAAA ]],
      ["an IPv4-only interface", { ipv4: "192.0.2.1" }, [RType.A]],
    ])("an MX and a CNAME question on the hostname get the address NSEC as the answer on %s, listing its address types", (_, addresses, listed) => {
      const { answer, service } = makeAnsweringResponder(addresses);

      for (const type of [ MX, QType.CNAME ]) {
        const packets = answer(service.getHostname(), type);

        expect(packets.map(packet => typesOf(packet.answers))).toEqual([[RType.NSEC]]);
        expect(nsecTypesOf(packets[0].answers, service.getHostname())).toEqual(listed);
      }
    });

    it("an MX question on the instance name gets the service NSEC as the answer, listing TXT and SRV", () => {
      const { answer, service } = makeAnsweringResponder({ ipv4: "192.0.2.1", ipv6: "fe80::1" });
      const packets = answer(service.getFQDN(), MX);

      expect(packets.map(packet => typesOf(packet.answers))).toEqual([[RType.NSEC]]);
      expect(nsecTypesOf(packets[0].answers, service.getFQDN())).toEqual([ RType.TXT, RType.SRV ]);
    });

    it("the address NSEC in the additionals of A, AAAA, SRV and PTR answers lists the address types of the asking interface alone", () => {
      const ipv4Only = makeAnsweringResponder({ ipv4: "192.0.2.1" });
      const ipv6Only = makeAnsweringResponder({ ipv6: "fe80::1" });
      const additionalNSEC = (responder: ReturnType<typeof makeAnsweringResponder>, name: string, type: QType) =>
        nsecTypesOf(responder.answer(name, type)[0].additionals, responder.service.getHostname());

      expect(additionalNSEC(ipv4Only, ipv4Only.service.getHostname(), QType.A)).toEqual([RType.A]);
      expect(additionalNSEC(ipv6Only, ipv6Only.service.getHostname(), QType.AAAA)).toEqual([RType.AAAA]);
      expect(additionalNSEC(ipv4Only, ipv4Only.service.getFQDN(), QType.SRV)).toEqual([RType.A]);
      expect(additionalNSEC(ipv6Only, ipv6Only.service.getTypePTR(), QType.PTR)).toEqual([RType.AAAA]);
    });

    // The MDNSServer names an interface's IPv6 socket "<name>/6", and a question asked there is answered from the records of the interface it belongs to.
    it("an ANY question on the hostname asked on en0's IPv6 socket gets the A and AAAA records and an address NSEC listing both", () => {
      const { answer, service } = makeAnsweringResponder({ ipv4: "192.0.2.1", ipv6: "fe80::1" }, "en0/6");
      const packets = answer(service.getHostname(), QType.ANY);

      expect(packets.map(packet => typesOf(packet.answers))).toEqual([[ RType.A, RType.AAAA ]]);
      expect(nsecTypesOf(packets[0].additionals, service.getHostname())).toEqual([ RType.A, RType.AAAA ]);
    });

    it("an MX question on the type PTR name or a subtype PTR name gets no answer", () => {
      const { answer, service } = makeAnsweringResponder({ ipv4: "192.0.2.1", ipv6: "fe80::1" });

      expect(answer(service.getTypePTR(), MX)).toEqual([]);
      expect(answer(service.getLowerCasedSubtypePTRs()![0], MX)).toEqual([]);
    });
  });
});
