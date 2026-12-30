import assert from "node:assert/strict";
import type { Mock } from "node:test";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import os from "os";
import createDebug from "debug";
import dgram from "dgram";
import type { MDNSServerOptions, NetworkChange, SendRejectedResult, TimedSendResult } from "./MDNSServer.ts";
import { broadcastFailure, isFaultToReport, MDNSServer, withSendTimeout } from "./MDNSServer.ts";
import type { CiaoService } from "./CiaoService.ts";
import type { NetworkInterface } from "./NetworkManager.ts";
import { NetworkManager } from "./NetworkManager.ts";
import { Question } from "./coder/Question.ts";
import { PacketType } from "./coder/dns-constants.ts";
import type { DNSProbeQueryDefinition } from "./coder/DNSPacket.ts";
import { DNSPacket, QType } from "./coder/DNSPacket.ts";
import { AAAARecord } from "./coder/records/AAAARecord.ts";
import { ARecord } from "./coder/records/ARecord.ts";
import { SRVRecord } from "./coder/records/SRVRecord.ts";
import { TXTRecord } from "./coder/records/TXTRecord.ts";
import { FakeClock, settle } from "./fake-clock.helpers.ts";
import { EVERY_ADDRESS, FakeKernel, FakeSocket } from "./fake-sockets.helpers.ts";
import { InterfaceNotFoundError } from "./util/errors.ts";

let clock: FakeClock;

// Build an MDNSServer with only the state needed for sent-packet bookkeeping.
// The real constructor spins up a NetworkManager (enumerates OS interfaces) and
// arranges sockets - neither is needed for exercising how the server knows its own
// packets in isolation.
function makeBareServer(): MDNSServer {
  const server = Object.create(MDNSServer.prototype) as MDNSServer;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).sentPackets = new Map();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).sentPacketsCleanupTimer = undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).closed = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).bound = true;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).sockets = new Map();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).openSockets = new Map();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).failedSockets = new Map();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).networkManager = { shutdown: () => { /* no-op */ } };
  return server;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const remember = (s: MDNSServer, buf: Buffer): void => (s as any).rememberSentPacket(buf);
const isOwn = (s: MDNSServer, buf: Buffer): boolean => (s as any).isOwnPacket(buf);
const hashPacket = (buf: Buffer): string => (MDNSServer as any).hashPacket(buf);
const sentPacketsMap = (s: MDNSServer): Map<string, number> => (s as any).sentPackets;
/* eslint-enable @typescript-eslint/no-explicit-any */

// A query of one question, as another host sends it.
const queryFor = (question: Question): DNSPacket => new DNSPacket({ questions: [question], type: PacketType.QUERY });

// A response of as many octets as given, one TXT record whose strings hold what the header, the name and the fields of the record leave of them.
function responseOf(octets: number): DNSPacket {
  const strings: Buffer[] = [];

  for (let left = octets - 34; left > 0; left -= 256) {
    strings.push(Buffer.alloc(Math.min(left, 256) - 1, "a"));
  }
  return DNSPacket.createDNSResponsePacketsFromRRSet({ answers: [new TXTRecord("host.local.", strings)] })[0];
}

describe("MDNSServer", () => {
  /* The sockets of a server built by its constructor over stand-in sockets, on a host whose interfaces a row changes. An address family's socket exists only while
   * its interface holds an address of that family. Those come and go independently: at boot the IPv6 link-local address is up long before DHCP has handed out an
   * IPv4 one, and a lease can lapse while the link stays up. On Linux a receiver stands beside each socket for each address of its family, bound to the address.
   */
  describe("the sockets of a server, which follow the interfaces of its host", () => {
    const networkInterface = (name: string, addresses: Partial<NetworkInterface>): NetworkInterface => (
      { loopback: name === "lo", mac: "00:00:5e:00:53:01", name, ...addresses }
    );
    const lo = networkInterface("lo", { ipv4: "127.0.0.1" });
    const eth0 = networkInterface("eth0", { ipv4: "192.0.2.5", ipv6: "fe80::5" });
    const eth1 = networkInterface("eth1", { ipv4: "198.51.100.5", ipv6: "fe80::6" });
    const withOthers = (...addresses: string[]): NetworkInterface => (
      { ...eth0, otherIpv4: addresses.map(ipv4 => ({ ip4Netmask: "255.255.255.0", ipv4, ipv4Netaddress: ipv4.replace(/\d+$/, "0") })) }
    );

    let bound: boolean;
    let interfaces: NetworkInterface[];
    let kernel: FakeKernel;
    // What went to the console, each line by its level.
    let lines: string[];
    let server: MDNSServer;
    // What the handler was told of the sockets, and what it does with that beside.
    let told: NetworkChange[];
    let onTold: () => void;
    // The addresses a bind to is held, and the errors a bind to an address, or a join on one, fails with.
    let held: Set<string>;
    let joinRefusals: Record<string, string>;
    let refusals: Record<string, string>;
    // When a socket was refused, in seconds from the start of the row.
    let refusedAt: number[];

    beforeEach(() => {
      clock = new FakeClock(0);
      bound = false;
      held = new Set();
      joinRefusals = {};
      lines = [];
      refusals = {};
      refusedAt = [];
      told = [];
      onTold = () => undefined;
      for (const level of [ "log", "warn" ] as const) {
        mock.method(console, level, (line: string) => lines.push(level + ": " + line));
      }
    });

    afterEach(() => {
      mock.reset();
    });

    // Starts a server on a host with the interfaces given, and settles once its binds have ended but for those held.
    async function start(platform: "darwin" | "linux" | "win32", present: NetworkInterface[], options: MDNSServerOptions = { advertiseIpv6: true }): Promise<void> {
      const refusal = (message?: string): Error | undefined => {
        if (message === undefined) {
          return undefined;
        }
        refusedAt.push(Date.now() / 1000);
        return new Error(message);
      };

      interfaces = present;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mock.method(NetworkManager.prototype as any, "getCurrentNetworkInterfaces", async () => new Map(interfaces.map(present => [ present.name, present ])));
      mock.method(os, "platform", () => platform);
      kernel = new FakeKernel({
        delivery: platform === "linux" ? "linux" : "macos", holdBind: address => held.has(address), refuse: address => refusal(refusals[address]),
        refuseJoin: on => refusal(joinRefusals[on]),
      });
      server = new MDNSServer({
        handleNetworkChange: change => {
          told.push(change);
          onTold();
        }, handleQuery: mock.fn(), handleResponse: mock.fn(),
      }, options);
      void server.bind().then(() => bound = true);
      await settle();
    }

    // Has the server's own read of the interfaces find the ones given, ahead of its next check.
    async function change(...present: NetworkInterface[]): Promise<void> {
      interfaces = present;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (server.getNetworkManager() as any).detectInterfaceChanges();
      await settle();
    }

    // Ends the binds that are held, and holds none from then on.
    async function finishBinds(): Promise<void> {
      held.clear();
      kernel.opened.filter(({ boundTo }) => boundTo === undefined).forEach(socket => socket.finishBind());
      await settle();
    }

    const openSockets = (): FakeSocket[] => kernel.opened.filter(({ closed }) => !closed);
    // What is open, a socket that joined the group by the address it did so on and sends from.
    const open = (): string[] => openSockets().map(({ boundTo = "nothing yet", joinedOn, sendsOn }) => (
      boundTo === EVERY_ADDRESS ? "socket on " + [ ...joinedOn, ...(joinedOn.has(sendsOn) ? [] : ["sending on " + sendsOn]) ].join(" and ") : "receiver at " + boundTo
    )).sort();
    // What the interfaces given call for, which is what a server that starts on them opens.
    const calledFor = (...present: NetworkInterface[]): string[] => present.flatMap(({ ipv4, ipv6, name, otherIpv4 = [] }) => {
      const addresses = [ ...(ipv4 ? [ipv4] : []), ...(ipv6 ? [ipv6 + "%" + name] : []) ];

      return [ ...addresses.map(address => "socket on " + address),
        ...(os.platform() === "linux" ? [ ...addresses, ...otherIpv4.map(other => other.ipv4) ] : []).map(address => "receiver at " + address) ];
    }).sort();
    // The one timer beside that of the next check of the interfaces.
    const retryTimers = (): number => clock.timerCount - 1;

    for (const platform of [ "linux", "darwin" ] as const) {
      it(`are one for each address family of each interface${platform === "linux" ? ", with a receiver at each address" : ""} (${platform})`, async () => {
        await start(platform, [ lo, withOthers("203.0.113.5"), eth1 ]);

        assert.equal(bound, true);
        assert.deepEqual(open(), calledFor(...interfaces));
        assert.equal(openSockets().length, platform === "linux" ? 11 : 5);
        // A receiver is no socket to send on, so the names the engine sends by are those of the others.
        assert.deepEqual([...server.getBoundInterfaceNames()], [ "lo", "eth0", "eth0/6", "eth1", "eth1/6" ]);
        assert.deepEqual([ retryTimers(), lines ], [ 0, [] ]);
      });

      it(`follow an interface that comes, changes its addresses and goes (${platform})`, async () => {
        await start(platform, [lo]);

        // An address of each family arrives while the interface holds one of the other already.
        for (const present of [
          [ lo, networkInterface("eth0", { ipv6: "fe80::5" }) ], [ lo, eth0 ], [ lo, eth0, eth1 ], [ lo, { ...eth0, ipv4: "192.0.2.7" }, eth1 ],
          [ lo, { ...eth0, ipv4: "192.0.2.7", ipv6: "fe80::7" }, eth1 ], [ lo, networkInterface("eth0", { ipv4: "192.0.2.7" }), eth1 ],
          [ lo, { ...eth0, ipv4: "192.0.2.7" }, eth1 ], [ eth1, lo ], [lo],
        ]) {
          await change(...present);
          assert.deepEqual(open(), calledFor(...present));
        }
        assert.deepEqual([ retryTimers(), lines ], [ 0, [] ]);
      });
    }

    it("are readied for the group each on its own, and a receiver for nothing but to hear", async () => {
      const calls = ({ setMulticastLoopback, setMulticastTTL, setRecvBufferSize, setTTL }: FakeSocket): unknown[] => (
        [ setMulticastTTL, setTTL, setMulticastLoopback, setRecvBufferSize ].map(({ mock }) => mock.calls.map(call => call.arguments[0]))
      );

      await start("linux", [ lo, eth0 ]);
      for (const socket of openSockets()) {
        const receiver = socket.boundTo !== EVERY_ADDRESS;

        // The packets of the group leave with the greatest TTL (RFC 6762 11), and a querier on this host hears them.
        assert.deepEqual(calls(socket), receiver ? [ [], [], [], [] ] : [ [255], [255], [true], [800 * 1024] ]);
        assert.deepEqual([ socket.addMembership.mock.callCount(), socket.setMulticastInterface.mock.callCount() ], receiver ? [ 0, 0 ] : [ 1, 1 ]);

        // A socket joins the group of its own address family, and every socket, a receiver among them, is bound to the port of Multicast DNS.
        assert.deepEqual(socket.addMembership.mock.calls.map(call => call.arguments[0]),
          receiver ? [] : [socket.type === "udp6" ? MDNSServer.MULTICAST_IPV6 : MDNSServer.MULTICAST_IPV4]);
        assert.equal(socket.bind.mock.calls[0].arguments[0], MDNSServer.MDNS_PORT);
      }
    });

    it("are none for a family that is not advertised, or that the interface has no address of, and nothing says so", async () => {
      await start("linux", [ lo, eth0 ], {});
      assert.deepEqual(open(), [ "receiver at 127.0.0.1", "receiver at 192.0.2.5", "socket on 127.0.0.1", "socket on 192.0.2.5" ]);
      await change(lo, { ...eth0, ipv6: "fe80::7" });
      await change(lo, networkInterface("eth0", { ipv6: "fe80::7" }));
      assert.deepEqual(open(), calledFor(lo));
      assert.deepEqual([ kernel.opened.length, retryTimers(), lines ], [ 4, 0, [] ]);
    });

    it("stay the ones they are when an address moves, but for the receiver at the address, and when another address of the interface changes", async () => {
      await start("linux", [ lo, eth0 ]);

      const sockets = openSockets();
      const kept = (): number[] => sockets.map((socket, index) => socket.closed ? -1 : index).filter(index => index >= 0);
      const [ , ipv4Socket, ipv6Socket ] = sockets;

      await change(lo, withOthers("203.0.113.5"));
      await change(lo, withOthers("203.0.113.6"));
      await change(lo, eth0);
      assert.deepEqual(kept(), [ 0, 1, 2, 3, 4, 5 ]);
      assert.deepEqual([ ipv4Socket, ipv6Socket ].map(({ addMembership }) => addMembership.mock.callCount()), [ 1, 1 ]);

      await change(lo, { ...eth0, ipv4: "192.0.2.7" });
      assert.deepEqual(kept().map(index => sockets[index].boundTo), [ EVERY_ADDRESS, EVERY_ADDRESS, EVERY_ADDRESS, "127.0.0.1", "fe80::5%eth0" ]);
      assert.deepEqual([ ipv4Socket, ipv6Socket ].map(({ addMembership }) => addMembership.mock.callCount()), [ 2, 1 ]);
      assert.deepEqual(ipv4Socket.dropMembership.mock.calls.map(call => call.arguments), [[ MDNSServer.MULTICAST_IPV4, "192.0.2.5" ]]);

      await change(lo, { ...eth0, ipv4: "192.0.2.7", ipv6: "fe80::7" });
      assert.deepEqual(kept().map(index => sockets[index].boundTo), [ EVERY_ADDRESS, EVERY_ADDRESS, EVERY_ADDRESS, "127.0.0.1" ]);
      assert.deepEqual(ipv6Socket.dropMembership.mock.calls.map(call => call.arguments), [[ MDNSServer.MULTICAST_IPV6, "fe80::5%eth0" ]]);
      assert.deepEqual(open(), calledFor(...interfaces));
    });

    it("join the group on the changed address when the membership ended with the one before", async () => {
      await start("linux", [ lo, eth0 ]);
      const [ , socket ] = openSockets();

      socket.joinedOn.clear();
      await change(lo, { ...eth0, ipv4: "192.0.2.7" });
      assert.deepEqual([ open(), socket.closed, lines ], [ calledFor(...interfaces), false, [] ]);
    });

    it("are opened anew when they cannot be moved to the changed address, and again after a while, with the receivers beside them, when that fails too", async () => {
      await start("linux", [ lo, withOthers("203.0.113.5") ]);
      const [ , socket ] = openSockets();

      joinRefusals["192.0.2.7"] = "addMembership EADDRNOTAVAIL";
      await change(lo, { ...withOthers("203.0.113.5"), ipv4: "192.0.2.7" });
      assert.deepEqual([ open(), socket.closed, refusedAt, retryTimers() ], [ calledFor(lo, networkInterface("eth0", { ipv6: "fe80::5" })), true, [ 0, 0 ], 1 ]);

      delete joinRefusals["192.0.2.7"];
      await clock.advanceWithJobs(2000);
      assert.deepEqual([ open(), retryTimers(), lines ], [ calledFor(...interfaces), 0, [] ]);
    });

    it("are opened anew when their packets cannot be made to leave by the changed address", async () => {
      await start("darwin", [eth0]);
      const [socket] = openSockets();

      socket.setMulticastInterface.mock.mockImplementation(() => {
        throw new Error("setMulticastInterface EADDRNOTAVAIL");
      });
      await change({ ...eth0, ipv4: "192.0.2.7" });
      assert.deepEqual([ open(), socket.closed, kernel.opened.length, retryTimers() ], [ calledFor(...interfaces), true, 3, 0 ]);
    });

    it("are closed with their interface or its address, and what they sent stays known, as other sockets can hear it", async () => {
      await start("linux", [ lo, eth0, eth1 ]);
      remember(server, Buffer.from([1]));

      await change(lo, networkInterface("eth0", { ipv4: "192.0.2.5" }));
      assert.deepEqual(open(), calledFor(...interfaces));
      assert.deepEqual([...server.getBoundInterfaceNames()], [ "lo", "eth0" ]);
      await change(lo);
      assert.deepEqual([...server.getBoundInterfaceNames()], ["lo"]);
      assert.equal(isOwn(server, Buffer.from([1])), true);
    });

    for (const platform of [ "linux", "darwin" ] as const) {
      it("are opened anew for an interface that was made again, and for no other (" + platform + ")", async () => {
        await start(platform, [ lo, { ...eth0, index: 2 }, { ...eth1, index: 3 } ]);

        const onEth0 = (sockets: FakeSocket[]): FakeSocket[] => sockets.filter(({ boundTo, joinedOn }) => (
          [ boundTo, ...joinedOn ].some(address => [ "192.0.2.5", "fe80::5%eth0" ].includes(address!))
        ));
        const others = openSockets().filter(socket => !onEth0([socket]).length);
        const replaced = onEth0(openSockets());

        await change(lo, { ...eth0, index: 4 }, { ...eth1, index: 3 });
        assert.deepEqual(open(), calledFor(...interfaces));
        assert.deepEqual([ replaced.length, replaced.filter(({ closed }) => !closed).length ], [ platform === "linux" ? 4 : 2, 0 ]);
        assert.deepEqual(others.filter(({ closed }) => closed), []);
        assert.deepEqual([ retryTimers(), lines ], [ 0, [] ]);
      });
    }

    it("are all opened anew once the host has slept, in the order of the start, the loopback's first on Linux", async () => {
      await start("linux", [ eth0, lo ]);
      const { length } = kernel.opened;
      const groupSockets = (sockets: FakeSocket[]): string[] => sockets.filter(({ boundTo }) => boundTo === EVERY_ADDRESS).map(({ sendsOn }) => sendsOn);

      clock.standStill(3600000);
      await clock.advanceWithJobs(0);
      assert.deepEqual([ open(), kernel.opened.length ], [ calledFor(eth0, lo), 2 * length ]);
      assert.deepEqual(groupSockets(kernel.opened.slice(length)), [ "127.0.0.1", "192.0.2.5", "fe80::5%eth0" ]);
      assert.deepEqual(groupSockets(kernel.opened.slice(length)), groupSockets(kernel.opened.slice(0, length)));
    });

    it("print no second line for one that was refused before its interface was made again and still is", async () => {
      refusals["192.0.2.5"] = "bind EADDRNOTAVAIL 192.0.2.5:5353";
      await start("linux", [ lo, { ...eth0, index: 2 } ]);
      await clock.advanceWithJobs(2000);
      await change(lo, { ...eth0, index: 4 });
      await clock.advanceWithJobs(2000);
      assert.deepEqual([ refusedAt, lines.length, retryTimers() ], [ [ 0, 2, 2, 4 ], 1, 1 ]);
    });

    // What the handler was told since this was last asked.
    const toldSince = (): NetworkChange[] => told.splice(0);
    const at = (interfaceName: string, ...addresses: string[]): NetworkChange["gained"] => addresses.map(address => ({ address, interfaceName }));
    const nothing: NetworkChange = { appeared: [], gained: [], lost: [] };

    it("are told of to the handler once they have followed a change, each once, with the addresses that came and went where one stands", async () => {
      const routable = { globallyRoutableIpv6: "2001:db8::5", uniqueLocalIpv6: "fd00::5" };

      await start("linux", [ lo, eth0 ]);
      assert.deepEqual(toldSince(), [{ ...nothing, appeared: [ "lo", "eth0" ] }]);

      for (const [ present, expected ] of [
        [ [ lo, eth0, eth1 ], { appeared: ["eth1"] } ],
        [ [ lo, { ...eth0, ipv4: "192.0.2.7" }, eth1 ], { gained: at("eth0", "192.0.2.7"), lost: at("eth0", "192.0.2.5") } ],
        [ [ lo, { ...eth0, ...routable }, eth1 ], { gained: at("eth0", "192.0.2.5", "2001:db8::5", "fd00::5"), lost: at("eth0", "192.0.2.7") } ],
        [ [ lo, eth0, eth1 ], { lost: at("eth0", "2001:db8::5", "fd00::5") } ],
        [ [ lo, networkInterface("eth0", { ipv4: "192.0.2.5" }), eth1 ], { lost: at("eth0", "fe80::5") } ],
        [ [ lo, eth0, eth1 ], { appeared: ["eth0"], gained: at("eth0", "fe80::5") } ],
        [ [ lo, { ...eth0, ip4Netmask: "255.255.0.0" }, eth1 ], {} ],
        [ [ lo, withOthers("203.0.113.5"), eth1 ], {} ],
        [ [ lo, eth0 ], {} ],
        [ [ lo, { ...eth0, mac: "00:00:5e:00:53:02" } ], { appeared: ["eth0"] } ],
      ] satisfies [NetworkInterface[], Partial<NetworkChange>][]) {
        await change(...present);
        assert.deepEqual(toldSince(), [{ ...nothing, ...expected }]);
      }

      await clock.advanceWithJobs(60000);
      assert.deepEqual(toldSince(), []);
    });

    it("are not there to tell of on an interface that calls for none, whatever comes to it", async () => {
      await start("darwin", [lo], {});
      toldSince();
      for (const addresses of [ { ipv6: "fe80::7" }, { globallyRoutableIpv6: "2001:db8::7", ipv6: "fe80::7" }, { ipv6: "fe80::8" } ]) {
        await change(lo, networkInterface("eth0", addresses));
        assert.deepEqual(toldSince(), [nothing]);
      }
      await change(lo, networkInterface("eth0", { ipv4: "192.0.2.5", ipv6: "fe80::8" }));
      assert.deepEqual(toldSince(), [{ ...nothing, appeared: ["eth0"], gained: at("eth0", "192.0.2.5") }]);
    });

    for (const [ what, before ] of [ [ "is new", [lo] ], [ "moved to another address", [ lo, networkInterface("eth0", { ipv4: "192.0.2.7" }) ] ] ] satisfies
      [string, NetworkInterface[]][]) {
      it("are told of when they open late, as of an interface that appeared, and not while they are refused, when the interface " + what, async () => {
        await start("linux", before);
        toldSince();
        joinRefusals["192.0.2.5"] = "addMembership ENODEV";
        await change(lo, networkInterface("eth0", { ipv4: "192.0.2.5" }));
        await clock.advanceWithJobs(6000);
        assert.deepEqual(toldSince(), [nothing]);

        joinRefusals = {};
        await clock.advanceWithJobs(300000);
        assert.deepEqual(toldSince(), [{ ...nothing, appeared: ["eth0"] }]);
      });
    }

    it("are told of no more for a receiver that opens late", async () => {
      refusals["192.0.2.5"] = "bind EADDRNOTAVAIL 192.0.2.5:5353";
      await start("linux", [ lo, eth0 ]);
      refusals = {};
      await clock.advanceWithJobs(300000);
      assert.deepEqual([ open(), toldSince() ], [ calledFor(lo, eth0), [{ ...nothing, appeared: [ "lo", "eth0" ] }] ]);
    });

    it("are told of once the receivers beside them are bound as well, so a question sent directly to the host is heard by the time anything is announced", async () => {
      await start("linux", [lo]);
      toldSince();
      held.add("192.0.2.5");
      await change(lo, networkInterface("eth0", { ipv4: "192.0.2.5" }));
      assert.deepEqual([ open(), toldSince() ], [ [ "receiver at 127.0.0.1", "receiver at nothing yet", "socket on 127.0.0.1", "socket on 192.0.2.5" ], [] ]);

      await finishBinds();
      assert.deepEqual([ open(), toldSince() ], [ calledFor(...interfaces), [{ ...nothing, appeared: ["eth0"] }] ]);
    });

    it("are told of once by two changes of which the second comes while the sockets of the first bind", async () => {
      await start("linux", [lo]);
      toldSince();
      held.add(EVERY_ADDRESS);
      await change(lo, eth0);
      await change(lo, { ...eth0, globallyRoutableIpv6: "2001:db8::5" }, eth1);
      assert.deepEqual(toldSince(), []);

      await finishBinds();

      const changes = toldSince();

      assert.deepEqual(changes.flatMap(({ appeared }) => appeared).sort(), [ "eth0", "eth1" ]);
      assert.deepEqual(changes.flatMap(({ gained }) => gained), at("eth0", "2001:db8::5"));
    });

    it("are told of again once they are opened in the place of others that something else closed", async () => {
      await start("linux", [ lo, eth0 ]);
      toldSince();
      openSockets().forEach(socket => socket.close());
      await settle();
      await change(lo, eth0, eth1);
      assert.deepEqual(toldSince(), [{ ...nothing, appeared: [ "lo", "eth0", "eth1" ] }]);
    });

    it("are told of to a handler that throws with a line on the console, and again at the next change", async () => {
      await start("darwin", [lo]);
      onTold = () => {
        throw new Error("The handler failed.");
      };
      await change(lo, eth0);
      await change(lo);
      assert.equal(told.length, 3);
      assert.deepEqual(lines.map(line => line.split("\n")[0]), Array(2).fill("warn: Error occurred handling a change of the network: Error: The handler failed."));
    });

    it("are told of no more once the server is shut down, though a change was still being followed", async () => {
      await start("linux", [lo]);
      toldSince();
      held.add(EVERY_ADDRESS);
      await change(lo, eth0);
      server.shutdown();
      await finishBinds();
      await clock.advanceWithJobs(300000);
      assert.deepEqual(toldSince(), []);
    });

    // Node drops a packet whose socket closes before it is handed over, and never calls back. The stand-in's send that does nothing models that.
    it("fail what is still being sent on them as they close, and nothing sent on another, with no line on the console", async () => {
      const packet = DNSPacket.createDNSResponsePacketsFromRRSet({ answers: [new AAAARecord("host.local.", "2001:db8::1")] })[0];
      const outcomes: string[] = [];

      await start("darwin", [ lo, networkInterface("eth0", { ipv4: "192.0.2.5" }), networkInterface("eth1", { ipv4: "198.51.100.5" }) ], {});
      await server.send(packet, "eth1");
      openSockets().forEach(({ send }) => send.mock.mockImplementation(() => undefined));
      for (const name of [ "lo", "eth0", "eth1" ]) {
        void server.send(packet, name).then(result => outcomes.push(name + " " + (result as SendRejectedResult).reason.message));
        server.sendResponse(packet, name);
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      assert.deepEqual(Array.from((server as any).sockets.values(), ({ sends }) => sends.size), [ 2, 2, 2 ]);

      await change(lo, networkInterface("eth1", { ipv4: "198.51.100.5" }));
      assert.deepEqual(outcomes, ["eth0 The socket closed before the packet was sent."]);
      server.shutdown();
      await settle();
      assert.deepEqual(outcomes, [ "eth0", "lo", "eth1" ].map(name => name + " The socket closed before the packet was sent."));
      assert.deepEqual(lines, []);
    });

    it("send to the group of their own address family, with a broadcast as with a packet given to one of them by its name", async () => {
      const service = { advertisesOnInterface: (name: string) => name.startsWith("eth0") } as CiaoService;

      await start("darwin", [ lo, eth0 ]);
      const [ , ...onEth0 ] = openSockets();
      // Where each socket of eth0, the IPv4 one first, sent to since this was last asked.
      const destinations = (): [string, number][][] => onEth0.map(({ send }) => {
        const sent = send.mock.calls.map(({ arguments: [ , port, address ] }): [string, number] => [ address, port ]);

        send.mock.resetCalls();
        return sent;
      });
      const groups = [ [[ "224.0.0.251", 5353 ]], [[ "FF02::FB", 5353 ]] ];

      await server.sendQueryBroadcast({ questions: [new Question("_hap._tcp.local.", QType.PTR)] }, service);
      assert.deepEqual(destinations(), groups);

      await Promise.all([ "eth0", "eth0/6" ].map(name => server.send(responseOf(100), name)));
      assert.deepEqual(destinations(), groups);
    });

    // RFC 6762 15.1. Another responder can share the port, and a unicast answer would then reach that one alone.
    it("ask for no unicast answer in any question of a broadcast", async () => {
      const service = { advertisesOnInterface: () => true } as unknown as CiaoService;

      await start("darwin", [ lo, eth0 ]);
      await server.sendQueryBroadcast({ questions: [ "a.local.", "b.local." ].map(name => new Question(name, QType.ANY, true)) }, service);

      const [ message ] = openSockets()[0].send.mock.calls[0].arguments;
      const { questions } = DNSPacket.decode({ address: "192.0.2.5", family: "IPv4", port: 5353 }, message);

      assert.deepEqual(Array.from(questions.values(), ({ unicastResponseFlag }) => unicastResponseFlag), [ false, false ]);
    });

    // RFC 6762 17. A packet takes 9000 octets at the most, 28 of them for the headers over IPv4 and 48 over IPv6.
    for (const [ name, largest ] of [ [ "eth0", 8972 ], [ "eth0/6", 8952 ] ] as const) {
      it("send a message of " + largest + " octets on " + name + ", and none that is longer", async () => {
        await start("darwin", [ lo, eth0 ]);
        assert.deepEqual(await server.send(responseOf(largest), name), { interface: name, status: "fulfilled" });
        assert.throws(() => server.send(responseOf(largest + 1), name), /DNS cannot exceed the size of 9000 bytes even with IP Fragmentation!/);
      });
    }

    it("are gone once the server is closed: a send is rejected, a broadcast has no result, an answer is dropped with no line, and none is bound again", async () => {
      await start("darwin", [ lo, eth0 ]);
      server.shutdown();

      for (const [ to, name ] of [ [ "eth0", "eth0" ], [ { address: "fe80::9%eth0", interface: "eth0/6", port: 5353 }, "eth0/6" ] ] as const) {
        assert.deepEqual(await server.send(responseOf(100), to), { interface: name, reason: new Error("Server is closed"), status: "rejected" });
      }
      assert.deepEqual(await server.sendQueryBroadcast({ questions: [] }, { advertisesOnInterface: () => true } as unknown as CiaoService), []);
      server.sendResponse(responseOf(100), "eth0");
      await settle();
      assert.deepEqual(lines, []);
      await assert.rejects(server.bind(), { message: "Cannot rebind closed server!" });
    });

    // Node's documentation of setMulticastInterface gives a zone as the interface's name on most platforms and as its number on Windows.
    for (const [ platform, zone ] of [ [ "linux", "eth0" ], [ "darwin", "eth0" ], [ "win32", "2" ] ] as const) {
      it("name the interface of an IPv6 address by its " + (platform === "win32" ? "number" : "name") + " as they join, send and move (" + platform + ")", async () => {
        await start(platform, [{ ...eth0, index: 2 }]);
        const [ , socket ] = openSockets();
        const on = "fe80::5%" + zone, moved = "fe80::7%" + zone;

        await change({ ...eth0, index: 2, ipv6: "fe80::7" });
        assert.deepEqual(socket.addMembership.mock.calls.map(call => call.arguments), [ [ MDNSServer.MULTICAST_IPV6, on ], [ MDNSServer.MULTICAST_IPV6, moved ] ]);
        assert.deepEqual(socket.setMulticastInterface.mock.calls.map(call => call.arguments), [ [on], [moved] ]);
        assert.deepEqual(socket.dropMembership.mock.calls.map(call => call.arguments), [[ MDNSServer.MULTICAST_IPV6, on ]]);
      });
    }

    it("are opened once however often the interfaces change while they bind, and join on the address held by then", async () => {
      held.add(EVERY_ADDRESS);
      await start("linux", [ lo, eth0 ]);
      await change(lo, { ...eth0, ipv4: "192.0.2.7" });
      await change(lo, { ...eth0, ipv4: "192.0.2.8" });
      assert.deepEqual([ kernel.opened.length, bound ], [ 3, false ]);

      await finishBinds();
      assert.deepEqual([ open(), bound, kernel.opened.length ], [ calledFor(...interfaces), true, 6 ]);
    });

    it("hand a direct packet on under the interface its source is on, when that has a socket of the family, and under the receiver's own otherwise", async () => {
      const query = queryFor(new Question("_hap._tcp.local.", QType.PTR)).encode();

      await start("linux", [ lo, eth0, eth1, networkInterface("wlan0", { ipv4: "203.0.113.5" }) ]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { handleQuery } = (server as any).handler as { handleQuery: Mock<(packet: DNSPacket, endpoint: { interface: string }) => void> };
      const receiver = openSockets().find(({ boundTo }) => boundTo === "fe80::5%eth0")!;

      // The last names an interface that has an IPv4 socket and no IPv6 one, so the packet stays with eth0, whose it is not.
      for (const address of [ "fe80::9%eth0", "fe80::9%eth1", "2001:db8::9", "fe80::9%wlan0" ]) {
        receiver.emit("message", query, { address, family: "IPv6", port: 5353, size: query.length });
      }
      assert.deepEqual(handleQuery.mock.calls.map(call => call.arguments[1].interface), [ "eth0/6", "eth1/6", "eth0/6" ]);
    });

    it("hand on a response that was sent directly to the host only from a network the host is on, and one to the group, or a question, from anywhere", async () => {
      const query = queryFor(new Question("_hap._tcp.local.", QType.PTR)).encode();
      const response = DNSPacket.createDNSResponsePacketsFromRRSet({ answers: [new AAAARecord("host.local.", "2001:db8::1")] })[0].encode();

      await start("linux", [
        { ...lo, ip4Netmask: "255.0.0.0", ipv4Netaddress: "127.0.0.0" }, { ...withOthers("203.0.113.5"), ip4Netmask: "255.255.255.0", ipv4Netaddress: "192.0.2.0" },
      ]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { handleQuery, handleResponse } = (server as any).handler as Record<string, Mock<(packet: DNSPacket, endpoint: { address: string }) => void>>;
      const heardFrom = (handler: typeof handleQuery): string[] => {
        const addresses = handler.mock.calls.map(call => call.arguments[1].address);

        handler.mock.resetCalls();
        return addresses;
      };

      for (const address of [ "192.0.2.9", "203.0.113.9", "127.0.0.1", "198.18.0.9" ]) {
        kernel.direct(response, { address }, "192.0.2.5");
      }
      assert.deepEqual(heardFrom(handleResponse), [ "192.0.2.9", "203.0.113.9", "127.0.0.1" ]);

      kernel.multicast(response, { address: "198.18.0.9" }, "192.0.2.5");
      kernel.direct(query, { address: "198.18.0.9" }, "192.0.2.5");
      assert.deepEqual([ heardFrom(handleResponse), heardFrom(handleQuery) ], [ ["198.18.0.9"], ["198.18.0.9"] ]);

      // A receiver of an IPv6 address stands at a link-local one, which only a neighbor reaches, whatever address the neighbor sends from.
      for (const address of [ "fe80::9", "2001:db8::9" ]) {
        kernel.direct(response, { address }, "fe80::5%eth0");
      }
      assert.deepEqual(heardFrom(handleResponse), [ "fe80::9%eth0", "2001:db8::9" ]);
    });

    it("go on with the receive buffer they have where the host refuses a larger one", async () => {
      held.add(EVERY_ADDRESS);
      await start("darwin", [lo]);
      kernel.opened[0].setRecvBufferSize.mock.mockImplementation(() => {
        throw new Error("Could not get or set buffer size: setsockopt ENOBUFS");
      });
      await finishBinds();
      assert.deepEqual([ open(), lines ], [ calledFor(lo), [] ]);
    });

    it("stay open when one meets an error once it is bound, a receiver as any other, and the error is logged unless it is a silenced one", async () => {
      await start("linux", [ lo, eth0 ]);

      for (const socket of openSockets()) {
        socket.emit("error", new Error("recvmsg ENOBUFS"));
        socket.emit("error", new Error("recvmsg EHOSTUNREACH"));
      }
      assert.deepEqual(open(), calledFor(lo, eth0));
      assert.deepEqual(lines.map(line => line.replace(/ : [^]*/, "")), [ "lo", "eth0", "eth0/6", "lo 127.0.0.1", "eth0 192.0.2.5", "eth0/6 fe80::5" ]
        .map(name => "warn: Encountered MDNS socket error on socket '" + name + "'"));
      assert.equal(retryTimers(), 0);
    });

    /* Node closes the sockets of a cluster worker itself when the worker disconnects, all of them in one turn, and each tells of its end in a later one. Such a worker
     * is on its way out, so none of them is opened again on that account.
     */
    it("are forgotten when something else closes them, a socket with its receivers, and opened again no sooner than the interfaces change", async () => {
      await start("linux", [ lo, eth0 ]);
      const { length } = kernel.opened;

      openSockets().find(({ sendsOn }) => sendsOn === "192.0.2.5")!.close();
      await settle();
      assert.deepEqual([ open(), [...server.getBoundInterfaceNames()] ], [ calledFor(lo, networkInterface("eth0", { ipv6: "fe80::5" })), [ "lo", "eth0/6" ] ]);

      openSockets().forEach(socket => socket.close());
      await clock.advanceWithJobs(300000);
      assert.deepEqual([ open(), [...server.getBoundInterfaceNames()], kernel.opened.length, retryTimers(), lines ], [ [], [], length, 0, [] ]);

      await change(lo, eth0, eth1);
      assert.deepEqual(open(), calledFor(...interfaces));
    });

    for (const [ event, ...present ] of [
      ["the server shuts down"], [ "their interface goes", lo ], [ "its address moves", lo, { ...eth0, ipv4: "192.0.2.7" } ],
    ] satisfies [string, ...NetworkInterface[]][]) {
      it("throw nothing when " + event + " in the turn in which something else closed them", async () => {
        await start("linux", [ lo, eth0 ]);
        openSockets().forEach(socket => socket.close());
        if (present.length > 0) {
          await change(...present);
          await change(...present, eth1);
          assert.deepEqual(open(), calledFor(...interfaces));
        }
        server.shutdown();
        await settle();
        assert.deepEqual([ open(), clock.timerCount, lines ], [ [], 0, [] ]);
      });
    }

    it("are opened again without a line when the host refused their address for the second in which it checked it for a duplicate", async () => {
      await start("linux", [lo]);
      refusals["fe80::5%eth0"] = "bind EADDRNOTAVAIL fe80::5%eth0:5353";
      await change(lo, eth0);
      await clock.advanceWithJobs(1500);
      refusals = {};
      await clock.advanceWithJobs(500);
      assert.deepEqual([ open(), refusedAt, retryTimers(), lines ], [ calledFor(lo, eth0), [0], 0, [] ]);
    });

    it("wait on one timer, however many are refused, and leave none once the server shuts down", async () => {
      refusals[EVERY_ADDRESS] = "bind EADDRINUSE 0.0.0.0:5353";
      await start("darwin", [ lo, eth0 ]);
      assert.deepEqual([ refusedAt, retryTimers() ], [ [ 0, 0, 0 ], 1 ]);

      server.shutdown();
      assert.equal(clock.timerCount, 0);
    });

    // A socket can be refused at its bind or at its join, and a receiver at its bind alone, as when its address is still being checked for a duplicate. Some of the
    // errors are silenced for a send, and none is here.
    for (const [ what, platform, refuse, name, reason ] of [
      [ "a socket whose bind is refused", "darwin", reason => refusals[EVERY_ADDRESS] = reason, "The IPv4 socket on eth0", "bind EADDRINUSE 0.0.0.0:5353" ],
      [ "a socket whose join is refused", "darwin", reason => joinRefusals["192.0.2.5"] = reason, "The IPv4 socket on eth0", "addMembership EADDRNOTAVAIL" ],
      [ "an IPv6 socket whose join is refused", "darwin", reason => joinRefusals["fe80::5%eth0"] = reason, "The IPv6 socket on eth0", "addMembership EADDRNOTAVAIL" ],
      [ "a receiver", "linux", reason => refusals["192.0.2.5"] = reason, "The socket for packets sent directly to 192.0.2.5 on eth0",
        "bind EADDRNOTAVAIL 192.0.2.5:5353" ],
      [ "an IPv6 receiver", "linux", reason => refusals["fe80::5%eth0"] = reason, "The socket for packets sent directly to fe80::5 on eth0",
        "bind EADDRNOTAVAIL fe80::5%eth0:5353" ],
    ] satisfies [string, "darwin" | "linux", (reason: string) => void, string, string][]) {
      it("are opened again until they stand as after a start, with a line when " + what + " fails twice and one when it opens (" + platform + ")", async () => {
        const present = [what.includes("IPv6") ? eth0 : networkInterface("eth0", { ipv4: "192.0.2.5" })];

        refuse(reason);
        await start(platform, present);
        assert.equal(bound, true);

        await clock.advanceWithJobs(1999);
        assert.deepEqual(lines, []);
        await clock.advanceWithJobs(198001);
        // The wait doubles from two seconds to a minute.
        assert.deepEqual(refusedAt, [ 0, 2, 6, 14, 30, 62, 122, 182 ]);
        assert.deepEqual(lines, ["warn: CIAO: " + name + " could not be opened. It is tried again until it is open. Reason: " + reason]);
        assert.deepEqual([ openSockets().length, retryTimers() ], [ calledFor(...present).length - 1, 1 ]);

        refusals = {};
        joinRefusals = {};
        await clock.advanceWithJobs(41999);
        assert.equal(lines.length, 1);
        await clock.advanceWithJobs(1);
        assert.deepEqual([ open(), retryTimers() ], [ calledFor(...present), 0 ]);
        assert.deepEqual(lines.slice(1), ["log: CIAO: " + name + " is open now."]);
        assert.deepEqual((setTimeout as Mock<typeof setTimeout>).mock.calls.filter(call => (call.result as NodeJS.Timeout).hasRef()), []);

        const { length } = kernel.opened;

        await clock.advanceWithJobs(300000);
        assert.equal(kernel.opened.length, length);
      });
    }

    it("wait two seconds again after a change of the interfaces, which may be what a refused one waited for, and once none is refused", async () => {
      refusals["192.0.2.5"] = "bind EADDRNOTAVAIL 192.0.2.5:5353";
      await start("linux", [ lo, eth0 ]);
      await clock.advanceWithJobs(70000);
      await change(lo, eth0, eth1);
      await clock.advanceWithJobs(7000);
      assert.deepEqual(refusedAt, [ 0, 2, 6, 14, 30, 62, 70, 72, 76 ]);

      refusals = {};
      await clock.advanceWithJobs(20000);
      assert.deepEqual([ open(), retryTimers(), lines.length ], [ calledFor(...interfaces), 0, 2 ]);

      refusals["fe80::7%eth0"] = "bind EADDRNOTAVAIL fe80::7%eth0:5353";
      refusedAt = [];
      await change(lo, { ...eth0, ipv6: "fe80::7" }, eth1);
      await clock.advanceWithJobs(6000);
      assert.deepEqual(refusedAt, [ 97, 99, 103 ]);
    });

    it("wait for nothing once the last that was refused is open, though a change opened it ahead of the wait", async () => {
      held.add("192.0.2.5");
      refusals["192.0.2.5"] = "bind EADDRNOTAVAIL 192.0.2.5:5353";
      await start("linux", [ lo, eth0 ]);

      // The receiver is refused while the change still waits for the socket of the interface that came, and the change opens it again once that has bound.
      held.add(EVERY_ADDRESS);
      await change(lo, eth0, eth1);
      kernel.opened.find(({ boundTo, type }) => boundTo === undefined && type === "udp4")!.finishBind();
      assert.deepEqual([ refusedAt.length, retryTimers() ], [ 1, 1 ]);

      refusals = {};
      await finishBinds();
      assert.deepEqual([ open(), lines, retryTimers() ], [ calledFor(...interfaces), [], 0 ]);
    });

    it("are waited for no longer once nothing calls for them, with a line where the failure had one, and are counted anew when they come back", async () => {
      const gone = " is no longer needed. Its interface or its address is gone.";

      refusals["192.0.2.5"] = "bind EADDRNOTAVAIL 192.0.2.5:5353";
      await start("linux", [ lo, eth0 ]);
      await change(lo);
      assert.deepEqual([ lines, retryTimers() ], [ [], 0 ]);

      await change(lo, eth0);
      assert.deepEqual([ lines, retryTimers() ], [ [], 1 ]);
      await clock.advanceWithJobs(2000);
      assert.equal(lines.splice(0).length, 1);
      await change(lo, { ...eth0, ipv4: "192.0.2.7" });
      assert.deepEqual([ lines.splice(0), retryTimers() ], [ ["log: CIAO: The socket for packets sent directly to 192.0.2.5 on eth0" + gone], 0 ]);

      joinRefusals["198.51.100.5"] = "addMembership ENODEV";
      await change(lo, eth1);
      await clock.advanceWithJobs(2000);
      assert.equal(lines.splice(0).length, 1);
      await change(lo);
      assert.deepEqual([ lines, retryTimers() ], [ ["log: CIAO: The IPv4 socket on eth1" + gone], 0 ]);
    });

    it("give a receiver to none that is refused, and print no line for the receiver", async () => {
      joinRefusals["192.0.2.5"] = "addMembership ENODEV";
      await start("linux", [ lo, eth0 ]);
      await clock.advanceWithJobs(2000);
      assert.deepEqual(open(), calledFor(lo, networkInterface("eth0", { ipv6: "fe80::5" })));
      assert.deepEqual(lines, ["warn: CIAO: The IPv4 socket on eth0 could not be opened. It is tried again until it is open. Reason: addMembership ENODEV"]);
    });

    it("say of a refused receiver that it is open, though its socket was closed and refused meanwhile", async () => {
      const names = [ "The socket for packets sent directly to 192.0.2.5 on eth0", "The IPv4 socket on eth0" ];

      refusals["192.0.2.5"] = "bind EADDRNOTAVAIL 192.0.2.5:5353";
      await start("linux", [ lo, eth0 ]);
      await clock.advanceWithJobs(2000);
      joinRefusals["192.0.2.5"] = "addMembership ENODEV";
      openSockets().find(({ sendsOn }) => sendsOn === "192.0.2.5")!.close();
      await clock.advanceWithJobs(12000);
      assert.deepEqual(lines.map(line => line.split(" could not")[0]), names.map(name => "warn: CIAO: " + name));

      refusals = {};
      joinRefusals = {};
      await clock.advanceWithJobs(16000);
      assert.deepEqual([ lines.slice(2), open() ], [ names.toReversed().map(name => "log: CIAO: " + name + " is open now."), calledFor(lo, eth0) ]);
    });

    /* Every moment a socket or its receiver can be at, from the start or on the way to being opened again, by what may end it there. Whatever does leaves what the
     * interfaces call for and no more: no socket and no timer of the server's own once it shut down, no socket that is opened later on and no wait without an end.
     */
    const moments: [string, () => Promise<void>][] = [
      [ "while the socket binds at the start", async () => {
        held.add(EVERY_ADDRESS);
        await start("linux", [ lo, eth0 ]);
      } ],
      [ "while its receiver binds at the start", async () => {
        held.add("192.0.2.5");
        await start("linux", [ lo, eth0 ]);
      } ],
      [ "while a refused socket waits to be opened again", async () => {
        joinRefusals["192.0.2.5"] = "addMembership ENODEV";
        await start("linux", [ lo, eth0 ]);
      } ],
      [ "while a refused socket binds again", async () => {
        joinRefusals["192.0.2.5"] = "addMembership ENODEV";
        await start("linux", [ lo, eth0 ]);
        held.add(EVERY_ADDRESS);
        await clock.advanceWithJobs(2000);
      } ],
      [ "while the receiver of a socket opened late binds", async () => {
        joinRefusals["192.0.2.5"] = "addMembership ENODEV";
        await start("linux", [ lo, eth0 ]);
        joinRefusals = {};
        held.add("192.0.2.5");
        await clock.advanceWithJobs(2000);
      } ],
      [ "while a refused receiver waits to be opened again", async () => {
        refusals["192.0.2.5"] = "bind EADDRNOTAVAIL 192.0.2.5:5353";
        await start("linux", [ lo, eth0 ]);
      } ],
      [ "while a refused receiver binds again", async () => {
        refusals["192.0.2.5"] = "bind EADDRNOTAVAIL 192.0.2.5:5353";
        await start("linux", [ lo, eth0 ]);
        held.add("192.0.2.5");
        await clock.advanceWithJobs(2000);
      } ],
      [ "once a socket opened late stands", async () => {
        joinRefusals["192.0.2.5"] = "addMembership ENODEV";
        await start("linux", [ lo, eth0 ]);
        joinRefusals = {};
        await clock.advanceWithJobs(2000);
        assert.deepEqual(open(), calledFor(lo, eth0));
      } ],
    ];

    for (const [ moment, reach ] of moments) {
      it("leave none open and no timer when the server shuts down " + moment, async () => {
        await reach();
        server.shutdown();
        assert.equal(clock.timerCount, 0);

        const { length } = kernel.opened;

        await finishBinds();
        await clock.advanceWithJobs(300000);
        assert.deepEqual([ open(), clock.timerCount, kernel.opened.length, bound ], [ [], 0, length, true ]);
      });

      for (const [ event, ...present ] of [
        [ "its interface goes", lo ], [ "its address goes", lo, networkInterface("eth0", { ipv6: "fe80::5" }) ],
        [ "its address moves", lo, { ...eth0, ipv4: "192.0.2.7" } ],
        [ "its interface is made again and its address moves", lo, { ...eth0, ipv4: "192.0.2.7", mac: "00:00:5e:00:53:02" } ],
      ] satisfies [string, ...NetworkInterface[]][]) {
        it("are those called for when " + event + " " + moment, async () => {
          await reach();
          await change(...present);
          await finishBinds();
          assert.deepEqual([ open(), retryTimers(), bound ], [ calledFor(...present), 0, true ]);

          const { length } = kernel.opened;

          await clock.advanceWithJobs(300000);
          assert.equal(kernel.opened.length, length);
        });
      }
    }
  });

  describe("sendQueryBroadcast aggregation", () => {
    // A probe for two names whose records take a packet each, and the addresses of the second so many that it takes up to the most octets a message may.
    const probe = (addresses: number, hostname = "Kitchen.local."): DNSProbeQueryDefinition => ({
      authorities: [
        new SRVRecord("Kitchen._hap._tcp.local.", hostname, 4711),
        ...Array.from({ length: addresses }, (_, index) => new ARecord(hostname, "10." + [ index >> 8, index & 0xff, 5 ].join("."))),
      ],
      questions: [ "Kitchen._hap._tcp.local.", hostname ].map(name => new Question(name, QType.ANY)),
    });

    // A server that sends on the sockets given by handing each message to the function given.
    function serverSending(names: string[], send: (name: string, message: Buffer) => Promise<TimedSendResult>): MDNSServer {
      return Object.assign(makeBareServer(), { sendOnSocket: mock.fn(send), socketNamesFor: () => names });
    }

    /* Whoever sends a query asks what reached each network, however many packets the query takes. A network that heard some of them alone did not hear the query, so the
     * first packet that did not leave there speaks for the socket.
     */
    it("gives one result for each socket, that of the first packet that did not leave on it", async () => {
      const outcomes: Record<string, TimedSendResult[]> = {
        eth0: [ { interface: "eth0", status: "fulfilled" }, { interface: "eth0", status: "timeout" } ],
        eth1: [ { interface: "eth1", reason: new Error("boom"), status: "rejected" }, { interface: "eth1", status: "fulfilled" } ],
        eth2: [ { interface: "eth2", status: "fulfilled" }, { interface: "eth2", status: "fulfilled" } ],
        eth3: [ { interface: "eth3", reason: new Error("first"), status: "rejected" }, { interface: "eth3", reason: new Error("second"), status: "rejected" } ],
      };
      const sent: Record<string, number> = {};
      const server = serverSending(Object.keys(outcomes), async name => outcomes[name][(sent[name] = (sent[name] ?? 0) + 1) - 1]);

      assert.deepEqual(await server.sendQueryBroadcast(probe(100), {} as CiaoService),
        [ outcomes.eth0[1], outcomes.eth1[0], outcomes.eth2[0], outcomes.eth3[0] ]);
      assert.deepEqual(sent, { eth0: 2, eth1: 2, eth2: 2, eth3: 2 });
    });

    // RFC 6762 17: 9000 octets with the headers, 48 of them over IPv6. The packet for the hostname takes 31 octets, with one more for each letter that "Kitchen.local."
    // does not have, and 16 for each address.
    for (const [ addresses, octets, leaves, hostname ] of [
      [ 557, 8943, true, "Kitchen.local." ], [ 557, 8952, true, "Kitchen-upstairs.local." ], [ 557, 8953, false, "Kitchen-in-winter.local." ],
      [ 558, 8959, false, "Kitchen.local." ],
    ] satisfies [number, number, boolean, string][]) {
      it((leaves ? "sends each packet of a probe whose larger one takes " : "sends no packet of a probe one of which would take ") + octets + " octets", async () => {
        const sent: number[] = [];
        const server = serverSending([ "eth0", "eth0/6" ], async (name, message) => {
          sent.push(message.length);
          return { interface: name, status: "fulfilled" };
        });
        const send = (): Promise<TimedSendResult[]> => server.sendQueryBroadcast(probe(addresses, hostname), {} as CiaoService);

        if (leaves) {
          assert.equal((await send()).length, 2);
          assert.deepEqual([ sent.length, Math.max(...sent) ], [ 4, octets ]);
        } else {
          assert.throws(send, /DNS cannot exceed the size of 9000 bytes even with IP Fragmentation!/);
          assert.deepEqual(sent, []);
        }
      });
    }

    it("propagates total socket failure rather than masking it as success", async () => {
      const server = makeBareServer();
      const packetsSpy = mock.method(DNSPacket, "createDNSQueryPackets", () => [{} as DNSPacket]);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sendOnAllNetworksForService = mock.fn(async () => [
        { status: "rejected", interface: "eth0", reason: new Error("a") },
        { status: "rejected", interface: "eth1", reason: new Error("b") },
      ] as TimedSendResult[]);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const results = await (server as any).sendQueryBroadcast({} as any, {} as any);

      assert.deepEqual(results.map(({ status }: TimedSendResult) => status), [ "rejected", "rejected" ]);

      packetsSpy.mock.restore();
    });
  });

  // These rows send through real sockets on the loopback address, as what is contained is Node's own refusal to send.
  describe("a send on a socket always answers with a result", () => {
    const packet = DNSPacket.createDNSResponsePacketsFromRRSet({ answers: [new AAAARecord("host.local.", "2001:db8::1")] })[0];
    let sockets: dgram.Socket[] = [];

    async function boundSocket(): Promise<dgram.Socket> {
      const socket = dgram.createSocket("udp4");

      sockets.push(socket);
      await new Promise<void>(resolve => socket.bind(0, "127.0.0.1", resolve));
      return socket;
    }

    function serverHolding(socket: dgram.Socket): MDNSServer {
      const server = makeBareServer();

      const open = { interfaceName: "lo0", sends: new Set(), socket };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).openSockets.set("lo0", open);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sockets.set("lo0", open);
      return server;
    }

    // Asserts that the send on the loopback socket was rejected, with Node's own error as the reason.
    function assertRefused(result: TimedSendResult, message: RegExp): void {
      const { reason, ...rest } = result as SendRejectedResult;

      assert.deepEqual(rest, { interface: "lo0", status: "rejected" });
      assert.match(reason.message, message);
    }

    afterEach(async () => {
      await Promise.all(sockets.map(socket => new Promise<void>(resolve => {
        try {
          socket.close(resolve);
        } catch (error) {
          // The row closed this socket itself.
          resolve();
        }
      })));
      sockets = [];
    });

    it("send() to port 0 is rejected with Node's reason, while a send to a listening port is fulfilled and arrives", async () => {
      const receiver = await boundSocket();
      const server = serverHolding(await boundSocket());
      const received = new Promise<Buffer>(resolve => receiver.once("message", resolve));

      assertRefused(await server.send(packet, { address: "127.0.0.1", interface: "lo0", port: 0 }), /Port should be > 0 and < 65536/);
      // Nothing went out, so there is nothing of ours to recognize when it loops back.
      assert.equal(sentPacketsMap(server).size, 0);

      assert.deepEqual(await server.send(packet, { address: "127.0.0.1", interface: "lo0", port: receiver.address().port }), { interface: "lo0", status: "fulfilled" });
      assert.deepEqual(await received, packet.encode());
      assert.equal(sentPacketsMap(server).size, 1);

      server.shutdown();
    });

    it("send() on a socket that the server closes in the same turn is rejected, where Node never calls back", async () => {
      const server = serverHolding(await boundSocket());
      const sending = server.send(packet, { address: "127.0.0.1", interface: "lo0", port: 9 });

      server.shutdown();
      assertRefused(await sending, /The socket closed before the packet was sent\./);
    });

    it("a broadcast over a closed socket is rejected for that socket", async () => {
      const socket = await boundSocket();
      const server = serverHolding(socket);

      await new Promise<void>(resolve => socket.close(resolve));
      Object.assign(server, {
        advertiseFamilies: ["IPv4"], networkManager: { getInterfaceMap: () => new Map([[ "lo0", { ipv4: "127.0.0.1", loopback: true, mac: "", name: "lo0" } ]]) },
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const results: TimedSendResult[] = await (server as any).sendOnAllNetworksForService([packet], { advertisesOnInterface: () => true });

      assert.equal(results.length, 1);
      assertRefused(results[0], /Not running/);
    });
  });

  describe("a send whose socket reports that the host cannot be reached", () => {
    // The host is out of reach while a network change waits to be noticed, and the next send works again, so the console hears nothing of it, whoever sent it.
    it("is rejected with the error, prints nothing, and records no packet to be recognized when it loops back, as none went out", async () => {
      const warn = mock.method(console, "warn", () => { /* capture */ });
      const server = makeBareServer();
      const packet = DNSPacket.createDNSResponsePacketsFromRRSet({ answers: [new AAAARecord("host.local.", "2001:db8::1")] })[0];
      const send = mock.fn((_message: Buffer, _port: number, _address: string, done: (error: Error) => void) => done(new Error("send EHOSTUNREACH 224.0.0.251:5353")));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sockets.set("eth0", { sends: new Set(), socket: { send } });

      const { reason, ...rest } = await server.send(packet, "eth0") as SendRejectedResult;

      assert.deepEqual([ reason.message, rest ], [ "send EHOSTUNREACH 224.0.0.251:5353", { interface: "eth0", status: "rejected" } ]);
      server.sendResponse(packet, "eth0");
      await settle();
      assert.deepEqual([ send.mock.callCount(), sentPacketsMap(server).size, warn.mock.callCount() ], [ 2, 0, 0 ]);
      warn.mock.restore();
    });
  });

  describe("a datagram from source port 0", () => {
    it("reaches no handler, while the same bytes from a port that can be answered do", () => {
      const server = makeBareServer();
      const handler = { handleNetworkChange: mock.fn(), handleQuery: mock.fn(), handleResponse: mock.fn() };
      const query = queryFor(new Question("_hap._tcp.local.", QType.PTR)).encode();
      /* eslint-disable @typescript-eslint/no-explicit-any */
      (server as any).handler = handler;
      (server as any).networkManager = {
        getInterface: () => ({ name: "eth0", loopback: false, mac: "00:00:5e:00:53:01", ipv4: "192.0.2.1", ip4Netmask: "255.255.255.0" }),
        acceptsSource: () => true,
      };
      const receiveFrom = (port: number) => (server as any).handleMessage("eth0", query, { address: "192.0.2.9", family: "IPv4", port, size: query.length }, "IPv4");
      /* eslint-enable @typescript-eslint/no-explicit-any */

      receiveFrom(0);
      assert.equal(handler.handleQuery.mock.callCount(), 0);

      receiveFrom(49152);
      assert.equal(handler.handleQuery.mock.callCount(), 1);
    });
  });

  describe("a packet that belongs to another interface", () => {
    afterEach(() => {
      mock.reset();
    });

    it("reaches no handler and costs neither a hash nor a decode, while one of the interface's own costs both", () => {
      const server = makeBareServer();
      const handler = { handleNetworkChange: mock.fn(), handleQuery: mock.fn(), handleResponse: mock.fn() };
      const query = queryFor(new Question("_hap._tcp.local.", QType.PTR)).encode();
      const decoded = mock.method(DNSPacket, "decode");
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const hashed = mock.method(MDNSServer as any, "hashPacket");
      (server as any).handler = handler;
      (server as any).networkManager = { acceptsSource: (name: string, source: string) => name === "eth0" && source === "192.0.2.9", getInterface: () => ({}) };
      const receiveOn = (name: string) => (server as any).handleMessage(name, query, { address: "192.0.2.9", family: "IPv4", port: 5353, size: query.length }, "IPv4");
      /* eslint-enable @typescript-eslint/no-explicit-any */
      const costs = (): number[] => [ hashed, decoded, handler.handleQuery ].map(spy => spy.mock.callCount());

      // The hash is made only once the server has a packet of its own to compare with.
      remember(server, Buffer.from([1]));
      hashed.mock.resetCalls();

      receiveOn("docker0");
      assert.deepEqual(costs(), [ 0, 0, 0 ]);

      receiveOn("eth0");
      assert.deepEqual(costs(), [ 1, 1, 1 ]);
    });
  });

  describe("a datagram that a socket hands the server", () => {
    let decoded: Mock<typeof DNSPacket.decode>;
    let handler: Record<"handleNetworkChange" | "handleQuery" | "handleResponse", Mock<() => void>>;
    let hashed: Mock<(packet: Buffer) => string>;
    let server: MDNSServer;
    let warn: Mock<typeof console.warn>;

    beforeEach(() => {
      clock = new FakeClock();
      handler = { handleNetworkChange: mock.fn(), handleQuery: mock.fn(), handleResponse: mock.fn() };
      server = Object.assign(makeBareServer(), {
        handler, networkManager: { acceptsSource: () => true, getInterface: (name: string) => name === "eth0" ? {} : undefined },
      });
      // The server hashes what it hears only once it has a packet of its own to compare with.
      remember(server, Buffer.from([1]));
      decoded = mock.method(DNSPacket, "decode");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      hashed = mock.method(MDNSServer as any, "hashPacket") as typeof hashed;
      warn = mock.method(console, "warn", () => { /* capture */ });
    });

    afterEach(() => {
      mock.reset();
    });

    /* Hands the server a datagram, as the listener of a socket does, and gives what came of it: how often it was hashed, decoded, and handed on as a query and as a
     * response.
     */
    function heard(message: Buffer, { name = "eth0", port = 5353 } = {}): number[] {
      const spies = [ hashed, decoded, handler.handleQuery, handler.handleResponse ];

      spies.forEach(spy => spy.mock.resetCalls());
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).handleMessage(name, message, { address: "192.0.2.9", family: "IPv4", port, size: message.length }, "IPv4", false);
      return spies.map(spy => spy.mock.callCount());
    }

    // A response that reaches the handler as it is, with bits of its flags set.
    const withFlags = (flags: number): Buffer => {
      const message = responseOf(100).encode();

      message.writeUInt16BE(message.readUInt16BE(2) | flags, 2);
      return message;
    };

    for (const [ what, ...messages ] of [
      [ "of 9001 octets", responseOf(9001).encode() ],
      [ "of 11 octets, one short of a header", Buffer.alloc(11) ],
      [ "of 3 octets, which ends within the flags", Buffer.alloc(3) ],
      [ "with an opcode, whichever of its bits is set", ...[ 1, 2, 4, 8 ].map(opcode => withFlags(opcode << 11)) ],
      [ "with a response code, whichever of its bits is set", ...[ 1, 2, 4, 8 ].map(withFlags) ],
    ] satisfies [string, ...Buffer[]][]) {
      it(what + " reaches no handler and costs neither a hash nor a decode", () => {
        assert.deepEqual(messages.map(message => heard(message)), messages.map(() => [ 0, 0, 0, 0 ]));
      });
    }

    // RFC 6762 18.6 to 18.10 have a receiver ignore the RD, RA, Z, AD and CD bits. The AA and TC bits, set here as well, keep no packet from being read either.
    it("with every bit of its flags set but those of the opcode and of the response code is handed on", () => {
      assert.deepEqual(heard(withFlags(0x07f0)), [ 1, 1, 0, 1 ]);
    });

    it("of 9000 octets is handed on, and so is a header alone", () => {
      const largest = responseOf(9000).encode();

      assert.equal(largest.length, 9000);
      assert.deepEqual([ heard(largest), heard(Buffer.alloc(12)) ], [ [ 1, 1, 0, 1 ], [ 1, 1, 1, 0 ] ]);
    });

    it("that cannot be decoded ends there with nothing thrown, and is written out for its debug line only while that is read", () => {
      const cutShort = queryFor(new Question("_hap._tcp.local.", QType.PTR)).encode().subarray(0, -1);
      const lines = mock.method(createDebug, "log", () => undefined);
      const written = mock.method(cutShort, "toString");
      const namespaces = createDebug.disable();
      // What the datagram came to, how often it was written out, and the lines there were.
      const outcome = (): unknown[] => [ heard(cutShort), written.mock.calls.filter(call => call.arguments[0] === "base64").length, lines.mock.callCount() ];

      try {
        assert.deepEqual(outcome(), [ [ 1, 1, 0, 0 ], 0, 0 ]);
        createDebug.enable("ciao:MDNSServer");
        assert.deepEqual(outcome(), [ [ 1, 1, 0, 0 ], 1, 1 ]);
      } finally {
        createDebug.enable(namespaces);
      }
    });

    // RFC 6762 6. A response comes from the port of Multicast DNS, and a question from any.
    it("is handed on as a response only when it comes from port 5353", () => {
      assert.deepEqual([ 49152, 5353 ].map(port => heard(responseOf(100).encode(), { port })), [ [ 1, 1, 0, 0 ], [ 1, 1, 0, 1 ] ]);
    });

    it("ahead of the end of the bind reaches no handler and costs nothing", () => {
      Object.assign(server, { bound: false });
      assert.deepEqual(heard(responseOf(100).encode()), [ 0, 0, 0, 0 ]);
    });

    it("for an interface that is gone reaches no handler and costs nothing", () => {
      assert.deepEqual(heard(responseOf(100).encode(), { name: "eth1" }), [ 0, 0, 0, 0 ]);
    });

    it("on which the handler throws leaves one line on the console and the server hearing", () => {
      for (const [ kind, handle, message ] of [
        [ "query", handler.handleQuery, queryFor(new Question("_hap._tcp.local.", QType.PTR)).encode() ],
        [ "response", handler.handleResponse, responseOf(100).encode() ],
      ] as const) {
        handle.mock.mockImplementationOnce(() => {
          throw new Error("The handler failed.");
        });
        warn.mock.resetCalls();
        assert.deepEqual([ heard(message), heard(message) ], Array(2).fill([ 1, 1, Number(kind === "query"), Number(kind === "response") ]));
        assert.deepEqual(warn.mock.calls.map(call => String(call.arguments[0]).split("\n")[0]),
          ["Error occurred handling incoming (on eth0) dns " + kind + " packet: Error: The handler failed."]);
      }
    });
  });

  describe("sendResponse error reporting", () => {
    it("tells the console once of a fault that an answer met", async () => {
      const warn = mock.method(console, "warn", () => { /* capture */ });
      const server = makeBareServer();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).send = mock.fn(async () => ({
        status: "rejected",
        interface: "eth7",
        reason: new Error("send ENOBUFS"),
      }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sendResponse({}, "eth7");
      await settle();
      assert.deepEqual(warn.mock.calls.map(call => String(call.arguments[0]).split("\n")[0]),
        ["Encountered MDNS socket error on socket 'eth7' : Error: send ENOBUFS"]);
      warn.mock.restore();
    });
  });

  /* The sockets a service's packets go out on are those its interfaces call for, one that is not open among them. A broadcast reached a network when one of them off
   * the loopback sent it, or the loopback's where that is all there is.
   */
  describe("what a broadcast reached", () => {
    const interfaces = [
      { ipv4: "127.0.0.1", ipv6: "fe80::1", loopback: true, name: "lo" }, { ipv4: "192.0.2.5", ipv6: "fe80::5", loopback: false, name: "eth0" },
      { ipv6: "fe80::6", loopback: false, name: "eth1" },
    ].map(present => ({ mac: "00:00:5e:00:53:01", ...present })) satisfies NetworkInterface[];
    const sent = (name: string): TimedSendResult => ({ interface: name, status: "fulfilled" });
    const failed = (name: string, message = "send ENETUNREACH"): TimedSendResult => ({ interface: name, reason: new Error(message), status: "rejected" });

    function serverOn(present: NetworkInterface[], advertiseFamilies: string[] = [ "IPv4", "IPv6" ]): MDNSServer {
      return Object.assign(makeBareServer(), { advertiseFamilies, networkManager: { getInterfaceMap: () => new Map(present.map(held => [ held.name, held ])) } });
    }

    it("is asked of the sockets called for, open or not, on the interfaces the service is advertised on", () => {
      const names = (server: MDNSServer, advertised: string[]): string[] =>
        server.socketNamesFor({ advertisesOnInterface: (name: string) => advertised.includes(name.split("/")[0]) } as CiaoService);

      assert.deepEqual(names(serverOn(interfaces), [ "lo", "eth0", "eth1" ]), [ "lo", "lo/6", "eth0", "eth0/6", "eth1/6" ]);
      assert.deepEqual(names(serverOn(interfaces, ["IPv4"]), [ "lo", "eth0", "eth1" ]), [ "lo", "eth0" ]);
      assert.deepEqual([ names(serverOn(interfaces), ["eth1"]), names(serverOn(interfaces), ["eth5"]) ], [ ["eth1/6"], [] ]);
    });

    for (const [ what, reached, results ] of [
      [ "each interface", true, [ sent("lo"), sent("eth0") ] ],
      [ "one interface off the loopback and not another", true, [ sent("lo"), failed("eth0"), sent("eth1/6") ] ],
      [ "the loopback alone, where there is no other", true, [ sent("lo"), failed("lo/6") ] ],
      [ "the loopback alone, while another failed", false, [ sent("lo"), failed("eth0") ] ],
      [ "the loopback alone, while another timed out", false, [ sent("lo"), sent("lo/6"), { interface: "eth0", status: "timeout" } ] ],
      [ "no interface, as each failed", false, [ failed("lo"), failed("eth0") ] ], [ "no interface, as there is none", false, [] ],
    ] satisfies [string, boolean, TimedSendResult[]][]) {
      it("is " + (reached ? "a" : "no") + " network when it left on " + what, () => {
        assert.equal(serverOn(interfaces).reachedNetwork(results), reached);
      });
    }

    it("is told by its failure, with what each interface gave or that there was none", () => {
      const results = [ sent("lo"), failed("eth0") ];
      const failure = broadcastFailure("The probe", results);

      assert.equal(failure.message, "The probe reached no network (1/2):\n- Failed to send packet on interface eth0: send ENETUNREACH");
      assert.equal(failure.cause, results);
      assert.equal(broadcastFailure("The probe", []).message,
        "The probe reached no network: there is no interface to send on yet, or none with an address that the service is restricted to.");
    });

    it("is told by its failure with a line on each send that timed out", () => {
      const results = [ sent("lo"), ...[ "eth0", "eth1/6" ].map((name): TimedSendResult => ({ interface: name, status: "timeout" })) ];

      assert.equal(broadcastFailure("The probe", results).message,
        "The probe reached no network (2/3):\n- Sending packet on interface eth0 timed out!\n- Sending packet on interface eth1/6 timed out!");
    });

    it("is a fault to report when a send timed out or met an error the network being away does not explain", () => {
      const reasons = [ "EADDRNOTAVAIL", "EHOSTDOWN", "EHOSTUNREACH", "EINVAL", "ENETDOWN", "ENETUNREACH", "EPERM", "ENOBUFS" ];

      assert.deepEqual(reasons.filter(reason => isFaultToReport(failed("eth0", "send " + reason))), ["ENOBUFS"]);
      assert.equal(isFaultToReport({ interface: "eth0", reason: new InterfaceNotFoundError("The socket is not open."), status: "rejected" }), false);
      assert.deepEqual([ isFaultToReport({ interface: "eth0", status: "timeout" }), isFaultToReport(sent("eth0")) ], [ true, false ]);
    });
  });

  describe("hashPacket", () => {
    it("produces the same hash for byte-equal buffers from different backing memory", () => {
      const a = Buffer.from([0, 1, 2, 3, 0xff, 0x80, 0x7f]);
      const b = Buffer.from([0, 1, 2, 3, 0xff, 0x80, 0x7f]);
      assert.notEqual(a, b);
      assert.equal(hashPacket(a), hashPacket(b));
    });

    it("distinguishes buffers that differ by a single byte", () => {
      const a = Buffer.from([0, 1, 2, 3]);
      const b = Buffer.from([0, 1, 2, 4]);
      assert.notEqual(hashPacket(a), hashPacket(b));
    });

    it("preserves all byte values (no lossy UTF-8 collapse for invalid sequences)", () => {
      // Two different invalid UTF-8 sequences would collapse to U+FFFD if hashed via
      // toString("utf-8"); over raw bytes they must remain distinct.
      const a = Buffer.from([0xff, 0xfe]);
      const b = Buffer.from([0xfe, 0xff]);
      assert.notEqual(hashPacket(a), hashPacket(b));
    });
  });

  describe("the packets a server knows for its own", () => {
    beforeEach(() => {
      clock = new FakeClock();
    });

    afterEach(() => {
      mock.reset();
    });

    it("are those it sent, however often one comes back, until five seconds have passed", () => {
      const server = makeBareServer();
      const packet = Buffer.from([1, 2, 3, 4, 5]);

      remember(server, packet);
      assert.deepEqual([ packet, packet, packet ].map(copy => isOwn(server, copy)), [ true, true, true ]);

      clock.advance(4999);
      assert.equal(isOwn(server, packet), true);

      clock.advance(1);
      assert.equal(isOwn(server, packet), false);
    });

    it("do not include one it never sent", () => {
      const server = makeBareServer();

      remember(server, Buffer.from([1]));
      assert.equal(isOwn(server, Buffer.from([9, 9, 9])), false);
    });

    it("are kept from the last time each was sent, as a probe goes out three times with the same bytes", () => {
      const server = makeBareServer();
      const packet = Buffer.from([0xde, 0xad, 0xbe, 0xef]);

      remember(server, packet);
      clock.advance(3000);
      remember(server, packet);

      clock.advance(MDNSServer.SENT_PACKETS_TTL - 1);
      assert.equal(isOwn(server, packet), true);

      clock.advance(1);
      assert.equal(isOwn(server, packet), false);
    });

    it("cost no hash of a packet heard while there are none", () => {
      const server = makeBareServer();
      const packet = Buffer.from([1, 2, 3]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const hashed = mock.method(MDNSServer as any, "hashPacket");

      assert.equal(isOwn(server, packet), false);
      assert.equal(hashed.mock.callCount(), 0);

      remember(server, packet);
      clock.advance(MDNSServer.SENT_PACKETS_TTL);
      hashed.mock.resetCalls();
      assert.equal(isOwn(server, packet), false);
      assert.equal(hashed.mock.callCount(), 0);
    });

    it("reach no handler from an interface's IPv6 socket, while another host's do", () => {
      const server = makeBareServer();
      const handler = { handleNetworkChange: mock.fn(), handleQuery: mock.fn(), handleResponse: mock.fn() };
      /* eslint-disable @typescript-eslint/no-explicit-any */
      (server as any).handler = handler;
      (server as any).networkManager = {
        acceptsSource: () => true,
        getInterface: () => ({ name: "eth0", loopback: false, mac: "00:00:00:00:00:00", ipv6: "fe80::1" }),
      };
      const ours = DNSPacket.createDNSResponsePacketsFromRRSet({
        answers: [new AAAARecord("host.local.", "fe80::1")],
      })[0].encode();
      const theirs = DNSPacket.createDNSResponsePacketsFromRRSet({
        answers: [new AAAARecord("other.local.", "fe80::2")],
      })[0].encode();
      const receive = (packet: Buffer) => (server as any).handleMessage(
        "eth0", packet, { address: "fe80::2%eth0", family: "IPv6", port: 5353, size: packet.length }, "IPv6",
      );
      /* eslint-enable @typescript-eslint/no-explicit-any */

      remember(server, ours);
      receive(ours);
      assert.equal(handler.handleResponse.mock.callCount(), 0);

      receive(theirs);
      assert.equal(handler.handleResponse.mock.callCount(), 1);
    });
  });

  describe("sentPackets cleanup timer", () => {
    beforeEach(() => {
      clock = new FakeClock();
    });
    afterEach(() => {
      mock.reset();
    });

    it("drops the entries that have lapsed", () => {
      const server = makeBareServer();

      remember(server, Buffer.from([1, 2, 3]));
      assert.equal(sentPacketsMap(server).size, 1);

      clock.advance(MDNSServer.SENT_PACKETS_TTL);
      assert.equal(sentPacketsMap(server).size, 0);
    });

    it("reschedules itself while younger entries remain", () => {
      const server = makeBareServer();
      const oldPacket = Buffer.from([1]);
      const youngPacket = Buffer.from([2]);

      remember(server, oldPacket);
      // Age the first entry partway through its TTL, then record a second packet.
      clock.advance(MDNSServer.SENT_PACKETS_TTL / 2);
      remember(server, youngPacket);

      // First cleanup fires at t = TTL: oldPacket has lapsed, youngPacket is half-expired and should survive.
      clock.advance(MDNSServer.SENT_PACKETS_TTL / 2);
      assert.deepEqual([...sentPacketsMap(server).keys()], [hashPacket(youngPacket)]);

      // Advance past the reschedule so the remaining entry also expires.
      clock.advance(MDNSServer.SENT_PACKETS_TTL);
      assert.equal(sentPacketsMap(server).size, 0);
    });

    it("stops rescheduling once the store is drained", () => {
      const server = makeBareServer();
      remember(server, Buffer.from([1]));

      clock.advance(MDNSServer.SENT_PACKETS_TTL);
      assert.equal(sentPacketsMap(server).size, 0);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      assert.equal((server as any).sentPacketsCleanupTimer, undefined);
      assert.equal(clock.timerCount, 0);
    });
  });

  describe("bind", () => {
    afterEach(() => {
      mock.reset();
    });

    for (const loopbackFirst of [true, false]) {
      it(`delivers direct LAN and local questions on Linux (loopback first: ${loopbackFirst})`, async () => {
        const lan = { name: "uplink", loopback: false, ipv4: "192.0.2.1", ip4Netmask: "255.255.255.0", ipv4Netaddress: "192.0.2.0" };
        const local = { name: "local", loopback: true, ipv4: "127.0.0.1", ip4Netmask: "255.0.0.0", ipv4Netaddress: "127.0.0.0" };
        const interfaces = new Map((loopbackFirst ? [local, lan] : [lan, local]).map(iface => [iface.name, iface]));
        const handleQuery = mock.fn();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mock.method(NetworkManager.prototype as any, "getCurrentNetworkInterfaces", async () => interfaces);
        const server = new MDNSServer({ handleNetworkChange: mock.fn(), handleQuery, handleResponse: mock.fn() });

        const kernel = new FakeKernel({ delivery: "linux" });
        mock.method(os, "platform", () => "linux");
        await server.bind();
        assert.deepEqual(new Set(server.getBoundInterfaceNames()), new Set(interfaces.keys()));
        const query = queryFor(new Question("test._hap._tcp.local", QType.SRV, true));
        for (const [destination, source] of [[lan.ipv4, "192.0.2.2"], [local.ipv4, local.ipv4]]) {
          kernel.direct(query.encode(), { address: source }, destination);
        }
        assert.deepEqual(handleQuery.mock.calls.map(call => call.arguments[1].interface), [lan.name, local.name]);
        server.shutdown();
      });
    }

    it("asks for IPv6 alone on an IPv6 socket, and on no IPv4 one, which Node refuses to bind with it", async () => {
      const en0 = {
        name: "en0", loopback: false, mac: "00:00:5e:00:53:01", ip4Netmask: "255.255.255.0", ipv4: "192.0.2.1", ipv4Netaddress: "192.0.2.0", ipv6: "fe80::1",
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mock.method(NetworkManager.prototype as any, "getCurrentNetworkInterfaces", async () => new Map([[ en0.name, en0 ]]));
      const kernel = new FakeKernel();
      const server = new MDNSServer({ handleNetworkChange: mock.fn(), handleQuery: mock.fn(), handleResponse: mock.fn() }, { advertiseIpv6: true });

      await server.bind();
      assert.deepEqual(new Set(kernel.sockets.map(({ ipv6Only, type }) => type + ", IPv6 alone: " + ipv6Only)),
        new Set([ "udp4, IPv6 alone: false", "udp6, IPv6 alone: true" ]));
      server.shutdown();
    });

    const reported = (address: string, internal = false): os.NetworkInterfaceInfo[] => [
      { address, cidr: address + "/24", family: "IPv4", internal, mac: "00:00:5e:00:53:01", netmask: "255.255.255.0" },
    ];
    const reportedIpv6 = (address: string, scopeid: number): os.NetworkInterfaceInfo[] => [
      { address, cidr: address + "/64", family: "IPv6", internal: false, mac: "00:00:5e:00:53:01", netmask: "ffff:ffff:ffff:ffff::", scopeid },
    ];

    for (const [ options, joinedOn ] of [
      [ {}, [ "192.0.2.5", "fe80::5%en0", "fe80::6%en1", "127.0.0.1" ] ],
      [ { disableIpv6: true }, [ "192.0.2.5", "127.0.0.1" ] ],
      [ { excludeIpv6Only: true }, [ "192.0.2.5", "fe80::5%en0", "127.0.0.1" ] ],
    ] satisfies [MDNSServerOptions, string[]][]) {
      it("opens the sockets that " + JSON.stringify(options) + " leaves of an interface with both kinds of address and one with IPv6 alone", async () => {
        mock.method(os, "networkInterfaces", () => ({
          en0: [ ...reported("192.0.2.5"), ...reportedIpv6("fe80::5", 4) ], en1: reportedIpv6("fe80::6", 5), lo0: reported("127.0.0.1", true),
        }));
        mock.method(os, "platform", () => "darwin");
        const kernel = new FakeKernel();
        const server = new MDNSServer({ handleNetworkChange: mock.fn(), handleQuery: mock.fn(), handleResponse: mock.fn() },
          { advertiseIpv6: true, interface: [ "en0", "en1" ], ...options });

        await server.bind();
        assert.deepEqual(kernel.sockets.flatMap(socket => [...socket.joinedOn]), joinedOn);
        server.shutdown();
      });
    }

    it("opens the loopback's sockets alone while no interface holds the address it is given, and those of the interface as well once one does", async () => {
      const present = { en0: reported("192.0.2.5"), lo0: reported("127.0.0.1", true) };
      const networkInterfaces = mock.method(os, "networkInterfaces", () => present);
      const kernel = new FakeKernel();
      const joinedOn = (): string[] => kernel.sockets.flatMap(socket => [...socket.joinedOn]);

      clock = new FakeClock(0);
      mock.method(console, "log", () => { /* swallow */ });
      mock.method(os, "platform", () => "darwin");
      const server = new MDNSServer({ handleNetworkChange: mock.fn(), handleQuery: mock.fn(), handleResponse: mock.fn() }, { interface: "203.0.113.9" });

      await server.bind();
      assert.deepEqual(joinedOn(), ["127.0.0.1"]);

      networkInterfaces.mock.mockImplementation(() => ({ ...present, en1: reported("203.0.113.9") }));
      await clock.advanceWithJobs(15000);
      assert.deepEqual(joinedOn(), [ "127.0.0.1", "203.0.113.9" ]);
      server.shutdown();
    });
  });

  describe("bind racing shutdown (#27)", () => {
    const networkInterface = { name: "en0", loopback: false, mac: "00:00:00:00:00:00", ipv4: "192.168.1.2" };

    /* eslint-disable @typescript-eslint/no-explicit-any */
    function makeServer(waitForInit: () => Promise<void>): MDNSServer {
      const server = makeBareServer();
      (server as any).advertiseFamilies = ["IPv4"];
      (server as any).networkManager = {
        shutdown: () => { /* no-op */ },
        waitForInit,
        getInterfaceMap: () => new Map([[networkInterface.name, networkInterface]]),
        getInterface: () => networkInterface,
      };
      return server;
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */

    afterEach(() => {
      mock.reset();
    });

    it("opens no socket when shut down while waiting for the network interfaces", async () => {
      let finishInit!: () => void;
      const server = makeServer(() => new Promise(resolve => {
        finishInit = resolve;
      }));
      const createSocket = mock.method(dgram, "createSocket");

      const bound = server.bind();
      server.shutdown();
      finishInit();
      await bound;

      assert.equal(createSocket.mock.callCount(), 0);
    });

    it("closes a socket whose bind completes after shutdown", async () => {
      const server = makeServer(() => Promise.resolve());
      const socket = new FakeSocket({ holdBind: () => true });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mock.method(dgram, "createSocket", () => socket as any);

      const bound = server.bind();
      // let bind() get past waitForInit() and start binding the socket
      await new Promise(resolve => setImmediate(resolve));
      server.shutdown();
      socket.finishBind();
      await bound;

      assert.ok(socket.close.mock.callCount() > 0);
      assert.equal(socket.addMembership.mock.callCount(), 0);
      assert.deepEqual(Array.from(server.getBoundInterfaceNames()), []);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      assert.equal((server as any).bound, false);
    });
  });
});

describe("withSendTimeout", () => {
  afterEach(() => {
    mock.reset();
  });

  // These look at the one timer withSendTimeout starts, not at how many timers exist. A server made by an earlier
  // test can still be starting its interface polling (on Linux it waits for `ip -o link show`), and that timer
  // then lands on the fake clock while one of these tests is waiting.
  function sendTimeoutTimers() {
    // The clock's stand-ins are mocks themselves, and keep the calls made to them.
    const start = setTimeout as Mock<typeof setTimeout>;
    const stop = clearTimeout as Mock<typeof clearTimeout>;

    return {
      started: () => start.mock.calls.filter(call => call.arguments[1] === MDNSServer.SEND_TIMEOUT).map(call => call.result),
      stopped: () => stop.mock.calls.map(call => call.arguments[0]),
    };
  }

  it("settles with the result of a send that finishes in time, and stops its timer", async () => {
    new FakeClock();

    const timers = sendTimeoutTimers();
    const result: TimedSendResult = { interface: "en0", status: "fulfilled" };

    assert.equal(await withSendTimeout(Promise.resolve(result), "en0"), result);

    assert.equal(timers.started().length, 1);
    assert.ok(timers.stopped().includes(timers.started()[0]));
  });

  it("settles with a timeout naming the socket once the send has taken longer than the send timeout", async () => {
    const clock = new FakeClock();
    const timers = sendTimeoutTimers();
    const timed = withSendTimeout(new Promise<TimedSendResult>(() => { /* never settles */ }), "en0/6");

    await clock.advanceWithJobs(MDNSServer.SEND_TIMEOUT);
    assert.deepEqual(await timed, { interface: "en0/6", status: "timeout" });

    assert.equal(timers.started().length, 1);
    assert.ok(timers.stopped().includes(timers.started()[0]));
  });

  it("settles with the timeout 200 milliseconds after the send began, and no sooner", async () => {
    const clock = new FakeClock();
    let settled = false;

    void withSendTimeout(new Promise<TimedSendResult>(() => { /* never settles */ }), "en0").then(() => settled = true);
    await clock.advanceWithJobs(199);
    assert.equal(settled, false);
    await clock.advanceWithJobs(1);
    assert.equal(settled, true);
  });

  it("does not hold the event loop open while the send is pending", () => {
    const setTimeoutSpy = mock.method(globalThis, "setTimeout");

    void withSendTimeout(new Promise<TimedSendResult>(() => { /* never settles */ }), "en0");

    const timer = setTimeoutSpy.mock.calls[0].result as NodeJS.Timeout;

    assert.equal(timer.hasRef(), false);
    clearTimeout(timer);
  });
});
