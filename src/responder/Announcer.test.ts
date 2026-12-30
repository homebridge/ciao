import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { AnnouncerOptions } from "./Announcer.ts";
import { Announcer } from "./Announcer.ts";
import { CiaoService, ServiceState } from "../CiaoService.ts";
import { dnsTypeToString } from "../coder/dns-string-utils.ts";
import { DNSPacket, RType } from "../coder/DNSPacket.ts";
import type { NSECRecord } from "../coder/records/NSECRecord.ts";
import type { ResourceRecord } from "../coder/ResourceRecord.ts";
import type { SendResult } from "../MDNSServer.ts";
import type { InterfaceName, NetworkInterface, NetworkManager } from "../NetworkManager.ts";
import { InterfaceNotFoundError } from "../util/errors.ts";
import { FakeClock } from "../fake-clock.helpers.ts";
import { reachedNetwork } from "../fake-sockets.helpers.ts";

describe("Announcer", () => {
  describe("sendOnEachInterface - sync throw handling", () => {
    beforeEach(() => {
      // The function builds a DNSPacket via createDNSResponsePacketsFromRRSet
      // which validates record shapes. We don't care about the packet content
      // here — server.send is the unit under test — so stub it out.
      mock.method(DNSPacket, "createDNSResponsePacketsFromRRSet", () => [{} as DNSPacket]);
    });

    afterEach(() => {
      mock.reset();
    });
    // Regression: MDNSServer.send throws InterfaceNotFoundError synchronously
    // when the socket for the requested interface has been torn down (network
    // change race). Previously that throw escaped the Promise.race wrapper,
    // propagated through sendAnnouncement (invoked via setTimeout) and
    // surfaced as an uncaughtException — crashing the host process.
    it("converts a synchronous send throw into a rejected SendResult", async () => {
      const thrownError = new InterfaceNotFoundError("socket gone");

      const server = {
        reachedNetwork,
        socketNamesFor: () => ["eth0"],
        send: mock.fn(() => {
          throw thrownError;
        }),
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const results = await (Announcer as any).sendOnEachInterface(server, {}, () => ({ answers: [{} as ResourceRecord] }));

      assert.equal(server.send.mock.callCount(), 1);
      assert.equal(results.length, 1);
      assert.partialDeepStrictEqual(results[0], {
        status: "rejected",
        interface: "eth0",
        reason: thrownError,
      });
    });

    it("does not let the throw escape to the caller", () => {
      // The race-wrapping in the fix means the returned promise resolves
      // (with a rejected SendResult) rather than rejecting. A regression
      // would surface here as a synchronous throw escaping the call.
      const server = {
        reachedNetwork,
        socketNamesFor: () => ["eth0"],
        send: () => {
          throw new InterfaceNotFoundError("socket gone");
        },
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      assert.doesNotThrow(() => (Announcer as any).sendOnEachInterface(server, {}, () => ({ answers: [{} as ResourceRecord] })));
    });
  });

  describe("sendOnEachInterface - send timeout", () => {
    afterEach(() => {
      mock.reset();
    });

    // Every send used to leave a 200 ms timer running after the packet was out, which held the event loop open for that long.
    it("leaves no timer behind once the packet is sent", async () => {
      const clock = new FakeClock();

      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: "Kitchen", port: 4711, type: "hap" });
      const server = {
        reachedNetwork,
        socketNamesFor: () => ["eth0"],
        send: mock.fn(() => Promise.resolve({ status: "fulfilled", interface: "eth0" })),
      };

      service.rebuildServiceRecords();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const results = await (Announcer as any).sendOnEachInterface(server, service, () => ({ answers: [service.srvRecord()] }));

      assert.deepEqual(results, [{ status: "fulfilled", interface: "eth0" }]);
      assert.equal(clock.timerCount, 0);
    });
  });

  describe("an announcement whose packets cannot be built", () => {
    afterEach(() => {
      mock.reset();
    });

    // The send runs from the announcer's timer, where a throw that escapes is an uncaught exception.
    it("rejects the announcement instead of throwing out of its timer", async () => {
      const clock = new FakeClock();

      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: "Kitchen", port: 4711, type: "hap" });
      const server = {
        reachedNetwork,
        socketNamesFor: () => ["eth0"],
        send: mock.fn(() => Promise.resolve({ status: "fulfilled", interface: "eth0" })),
      };

      mock.method(DNSPacket, "createDNSResponsePacketsFromRRSet", () => {
        throw new Error("The records could not be encoded.");
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const announcement = new Announcer(server as any, service, { repetitions: 1 }).announce();
      const outcome = announcement.then(() => "resolved", (reason: Error) => reason.message);

      assert.doesNotThrow(() => clock.advance(0));
      assert.equal(await outcome, "The records could not be encoded.");
      assert.equal(server.send.mock.callCount(), 0);
    });
  });

  describe("a goodbye whose packets cannot be built", () => {
    afterEach(() => {
      mock.reset();
    });

    // A goodbye is built in the call that withdraws the service, where a throw that escapes reaches whoever made that call.
    it("rejects with the reason and does not throw at whoever withdraws the service", async () => {
      const service = new CiaoService({ getInterfaceMap: () => new Map() } as unknown as NetworkManager, { name: "Kitchen", port: 4711, type: "hap" });
      const server = { reachedNetwork, send: mock.fn(), socketNamesFor: () => ["eth0"] };

      service.rebuildServiceRecords();
      mock.method(DNSPacket, "createDNSResponsePacketsFromRRSet", () => {
        throw new Error("The records could not be encoded.");
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const goodbye = new Announcer(server as any, service, { goodbye: new Set([service.getLowerCasedFQDN()]), repetitions: 1 }).announce();

      await assert.rejects(goodbye, { message: "The records could not be encoded." });
      assert.equal(server.send.mock.callCount(), 0);
    });
  });

  // A TXT set of 1808 octets, which takes a packet to itself, on an interface with both address families and a socket for each.
  describe("an announcement whose records do not fit one packet", () => {
    const eth0: NetworkInterface = { name: "eth0", loopback: false, mac: "00:00:5e:00:53:01", ipv4: "192.0.2.1", ipv6: "fe80::1" };
    const networkManager = { getInterfaceMap: () => new Map([[ eth0.name, eth0 ]]) } as unknown as NetworkManager;
    const txt = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [ "key" + index, "x".repeat(195) ]));
    let clock: FakeClock;

    beforeEach(() => {
      clock = new FakeClock();
    });

    afterEach(() => {
      mock.reset();
    });

    // Announces the service and records each packet as it goes out: when, on which socket, and the types of its answers and of its additionals. A send for
    // which the function given returns true fails.
    function announce(options: AnnouncerOptions, fails: (send: number) => boolean = () => false): { outcome: Promise<unknown>; sent: [ number, string, string ][] } {
      const service = new CiaoService(networkManager, { name: "Kitchen", port: 4711, txt, type: "hap" });
      const start = Date.now();
      const sent: [ number, string, string ][] = [];
      const server = {
        reachedNetwork,
        socketNamesFor: () => [ "eth0", "eth0/6" ],
        send: async (packet: DNSPacket, name: string): Promise<SendResult> => {
          const decoded = DNSPacket.decode({ address: "192.0.2.1", family: "IPv4", port: 5353 }, packet.encode());
          const records = [ ...decoded.answers.values(), ...decoded.additionals.values() ];
          const [ answers, additionals ] = [ decoded.answers, decoded.additionals ]
            .map(section => [...section.values()].map(({ type }) => dnsTypeToString(type)).join(" "));

          sent.push([ Date.now() - start, name, (records.every(({ ttl }) => ttl === 0) ? "goodbye " : "") + answers + " | " + additionals ]);
          return fails(sent.length - 1) ? { interface: name, reason: new Error("The send failed."), status: "rejected" } : { interface: name, status: "fulfilled" };
        },
      };

      service.rebuildServiceRecords();
      service.serviceState = ServiceState.ANNOUNCING;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { outcome: new Announcer(server as any, service, options).announce().catch(reason => reason), sent };
    }

    // The three packets of one socket.
    const packets = [ "PTR SRV | ", "TXT | ", "PTR A AAAA | NSEC NSEC" ];

    it("sends the packets of each socket back to back, at 0, 1 and 3 seconds", async () => {
      const { sent } = announce({ repetitions: 3 });

      await clock.advanceWithJobs(10000);
      assert.deepEqual(sent, [ 0, 1000, 3000 ].flatMap(at => [ "eth0", "eth0/6" ].flatMap(name => packets.map(packet => [ at, name, packet ]))));
    });

    it("sends its goodbye in as many packets, with every ttl at zero", async () => {
      const { sent } = announce({ goodbye: new Set([ "kitchen._hap._tcp.local.", "kitchen.local." ]), repetitions: 1 });

      await clock.advanceWithJobs(1000);
      assert.deepEqual(sent, [ "eth0", "eth0/6" ].flatMap(name => [ "PTR SRV | ", "TXT | ", "A AAAA | NSEC NSEC" ].map(packet => [ 0, name, "goodbye " + packet ])));
    });

    // The packets go out in rounds, one for each repetition, and in each of them once on each socket.
    for (const [ round, gotThrough ] of [ [ "first", 4 ], [ "second", 10 ], [ "last", 16 ] ] satisfies [string, number][]) {
      it("sends every round and gets through when a single packet of the " + round + " does", async () => {
        const { outcome, sent } = announce({ repetitions: 3 }, send => send !== gotThrough);

        await clock.advanceWithJobs(10000);
        assert.deepEqual([ sent.length, await outcome ], [ 6 * packets.length, undefined ]);
      });
    }

    it("sends every round and then fails when no packet gets through, with the outcome of each of the last", async () => {
      const { outcome, sent } = announce({ repetitions: 3 }, () => true);

      await clock.advanceWithJobs(10000);
      assert.deepEqual(sent.map(([at]) => at), [ 0, 1000, 3000 ].flatMap(at => [ ...packets, ...packets ].map(() => at)));

      const failure = await outcome as Error;

      assert.match(failure.message, /^The announcement reached no network:\n- Failed to send packet on interface eth0: The send failed\./);
      assert.equal((failure.cause as SendResult[]).length, 6);
    });
  });

  describe("an announcement whose service leaves ANNOUNCING while its packet is being sent", () => {
    afterEach(() => {
      mock.reset();
    });

    it("rejects with the cancel reason once the packet is sent, so whoever waits on it settles", async () => {
      const clock = new FakeClock();

      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: "Kitchen", port: 4711, type: "hap" });
      const outcomes: unknown[] = [];
      let releaseSend = (): void => undefined;
      const server = {
        reachedNetwork,
        socketNamesFor: () => ["eth0"],
        send: mock.fn(() => new Promise(resolve => {
          releaseSend = () => resolve({ status: "fulfilled", interface: "eth0" });
        })),
      };

      service.serviceState = ServiceState.ANNOUNCING;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      new Announcer(server as any, service, { repetitions: 1 }).announce().then(() => outcomes.push("resolved"), reason => outcomes.push(reason));

      await clock.advanceWithJobs(0);
      assert.equal(server.send.mock.callCount(), 1);

      service.serviceState = ServiceState.UNANNOUNCED;
      releaseSend();
      await clock.advanceWithJobs(0);

      assert.deepEqual(outcomes, [Announcer.CANCEL_REASON]);
    });
  });

  describe("the records an announcer states", () => {
    const KITCHEN = "kitchen._hap._tcp.local.";
    const HOSTNAME = "kitchen.local.";
    let clock: FakeClock;

    beforeEach(() => {
      clock = new FakeClock();
    });

    afterEach(() => {
      mock.reset();
    });

    // What leaves for a service with one subtype on the interfaces given, by the sockets given or one for each: where each packet does, and the types of its answers and
    // of its additionals.
    async function sentOn(interfaces: Record<string, Partial<NetworkInterface>>, options: AnnouncerOptions, sockets = Object.keys(interfaces)):
    Promise<{ on: InterfaceName[]; packets: DNSPacket[]; types: string[] }> {
      const present = Object.entries(interfaces).map(([ name, addresses ]): NetworkInterface => ({ name, loopback: false, mac: "00:00:5e:00:53:01", ...addresses }));
      const networkManager = { getInterfaceMap: () => new Map(present.map(each => [ each.name, each ])) } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: "Kitchen", port: 4711, subtypes: ["x"], type: "hap" });
      const on: InterfaceName[] = [];
      const packets: DNSPacket[] = [];
      const server = {
        reachedNetwork,
        socketNamesFor: () => sockets,
        send: async (packet: DNSPacket, socket: InterfaceName): Promise<SendResult> => {
          on.push(socket);
          packets.push(packet);
          return { interface: socket, status: "fulfilled" };
        },
      };

      service.rebuildServiceRecords();
      service.serviceState = ServiceState.ANNOUNCING;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const outcome = new Announcer(server as any, service, { repetitions: 1, ...options }).announce();

      await clock.advanceWithJobs(1);
      await outcome;

      return {
        on,
        packets,
        types: packets.map(packet => [ packet.answers, packet.additionals ]
          .map(section => [...section.values()].map(({ type }) => dnsTypeToString(type)).join(" ")).join(" | ")),
      };
    }

    // The names of the sockets include each interface's IPv6 socket, "<name>/6", while the service's address records are keyed by the interface's own name.
    for (const socket of [ "eth0", "eth0/6" ]) {
      it("are all of the service's for an announcement on " + socket + ", with the addresses of its interface", async () => {
        const { types } = await sentOn({ eth0: { ipv4: "192.0.2.1", ipv6: "fe80::1" } }, {}, [socket]);

        assert.deepEqual(types, ["PTR PTR SRV TXT PTR A AAAA | NSEC NSEC"]);
      });

      it("hold an NSEC record of the address types of that interface alone, for an announcement on " + socket, async () => {
        const { packets } = await sentOn({ eth0: { ipv4: "192.0.2.1" } }, {}, [socket]);
        const addressNSEC = [...packets[0].additionals.values()].find(record => record.getLowerCasedName() === HOSTNAME) as NSECRecord | undefined;

        assert.deepEqual(addressNSEC?.rrTypeWindows.flatMap(window => window.rrtypes), [RType.A]);
      });
    }

    // The pointer to the type is not among them, as the other services of the type need it (RFC 6763 9).
    for (const [ what, names, expected ] of [
      [ "both names", [ KITCHEN, HOSTNAME ], "PTR PTR SRV TXT A AAAA | NSEC NSEC" ],
      [ "the instance name alone, whose addresses another service still needs (#20)", [KITCHEN], "PTR PTR SRV TXT | NSEC" ],
      [ "the hostname alone", [HOSTNAME], "A AAAA | NSEC" ],
    ] satisfies [string, string[], string][]) {
      it("are those under the names it withdraws, each with a ttl of zero, for a goodbye for " + what, async () => {
        const { packets, types } = await sentOn({ eth0: { ipv4: "192.0.2.1", ipv6: "fe80::1" } }, { goodbye: new Set(names) });

        assert.deepEqual(types, [expected]);
        assert.ok([ ...packets[0].answers.values(), ...packets[0].additionals.values() ].every(({ ttl }) => ttl === 0));
      });
    }

    it("are none for a goodbye for the hostname alone on an interface the service has no address on, which sends no packet there and goes on to the next", async () => {
      const { on, types } = await sentOn({ eth0: {}, eth1: { ipv4: "198.51.100.1" } }, { goodbye: new Set([HOSTNAME]) });

      assert.deepEqual([ on, types ], [ ["eth1"], ["A | NSEC"] ]);
    });
  });
});
