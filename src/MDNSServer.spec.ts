import os from "os";
import dgram from "dgram";
import { MDNSServer, SendResultFailedRatio, TimedSendResult, withSendTimeout } from "./MDNSServer";
import { NetworkUpdate } from "./NetworkManager";
import { EventEmitter } from "events";
import { Question } from "./coder/Question";
import { DNSPacket, QType } from "./coder/DNSPacket";
import { AAAARecord } from "./coder/records/AAAARecord";

// Build an MDNSServer with only the state needed for sent-packet bookkeeping.
// The real constructor spins up a NetworkManager (enumerates OS interfaces) and
// arranges sockets — neither is needed for exercising loopback-suppression logic
// in isolation.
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
  (server as any).networkManager = { shutdown: () => { /* no-op */ } };
  return server;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const maintain = (s: MDNSServer, iface: string, buf: Buffer) =>
  (s as any).maintainSentPacketsInterface(iface, buf);
const check = (s: MDNSServer, iface: string, buf: Buffer): boolean =>
  (s as any).checkIfPacketWasPreviouslySentFromUs(iface, buf);
const hashPacket = (buf: Buffer): string => (MDNSServer as any).hashPacket(buf);
const sentPacketsMap = (s: MDNSServer): Map<string, Map<string, number[]>> =>
  (s as any).sentPackets;
/* eslint-enable @typescript-eslint/no-explicit-any */

describe(MDNSServer, () => {
  describe("handleUpdatedNetworkInterfaces - IPv4 transitions", () => {
    let server: MDNSServer;

    beforeEach(() => {
      // Create server without binding - no real sockets are opened
      server = new MDNSServer({ handleQuery: () => {}, handleResponse: () => {} });
    });

    afterEach(() => {
      server.getNetworkManager().removeAllListeners();
    });

    it("should handle IPv4 appearing on interface (undefined → address) without crashing", () => {
      const update: NetworkUpdate = {
        changes: [{
          name: "en0",
          outdatedIpv4: undefined,
          updatedIpv4: "192.168.1.100",
        }],
      };

      // This server never ran its network detection; a real change event only comes after it has.
      // With no socket for the interface, the handler now asks for the interface to bind a new one
      jest.spyOn(server.getNetworkManager(), "getInterface").mockReturnValue(undefined);

      // Should not throw - before fix this hit assert.fail()
      expect(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (server as any).handleUpdatedNetworkInterfaces(update);
      }).not.toThrow();
    });

    it("should handle IPv4 disappearing on interface (address → undefined) without crashing", () => {
      const update: NetworkUpdate = {
        changes: [{
          name: "en0",
          outdatedIpv4: "192.168.1.100",
          updatedIpv4: undefined,
        }],
      };

      // Should not throw - before fix this hit assert.fail()
      expect(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (server as any).handleUpdatedNetworkInterfaces(update);
      }).not.toThrow();
    });

    it("should handle both IPv4 undefined (undefined → undefined) without crashing", () => {
      const update: NetworkUpdate = {
        changes: [{
          name: "en0",
          outdatedIpv4: undefined,
          updatedIpv4: undefined,
        }],
      };

      // No-op case: no IPv4 on either side
      expect(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (server as any).handleUpdatedNetworkInterfaces(update);
      }).not.toThrow();
    });
  });

  describe("an address family's socket exists only while its interface holds an address of that family", () => {
    // An interface's address families come and go independently: at boot the IPv6 link-local address is up long before
    // DHCP has handed out an IPv4 one, and a lease can lapse while the link stays up. An advertised family binds a socket
    // when it gains an address, the socket follows the address as it changes and is closed when the address goes, and a
    // change to one family leaves the other family's socket alone.
    /* eslint-disable @typescript-eslint/no-explicit-any */
    function serverWith(families: string[], sockets: string[] = []) {
      const server = makeBareServer();
      (server as any).advertiseFamilies = families;
      for (const name of sockets) {
        (server as any).sockets.set(name, { addMembership: jest.fn(), setMulticastInterface: jest.fn(), dropMembership: jest.fn(), close: jest.fn() });
      }
      (server as any).networkManager = {
        getInterface: (name: string) => ({ name, loopback: false, mac: "00:00:00:00:00:00", ipv4: "192.168.1.100", ip4Netmask: "255.255.255.0", ipv6: "fe80::1" }),
      };
      const created: string[] = [];
      jest.spyOn(server as any, "createDgramSocket").mockImplementation((name: unknown, reuse: unknown, type: unknown) => {
        created.push(name + ":" + type);
        return {};
      });
      const bindSocket = jest.spyOn(server as any, "bindSocket").mockResolvedValue(undefined);
      return { server, created, bindSocket };
    }
    const change = (server: MDNSServer, update: NetworkUpdate) => (server as any).handleUpdatedNetworkInterfaces(update);
    const eth0 = { name: "eth0", loopback: false, mac: "00:00:00:00:00:00", ipv4: "192.168.1.100", ip4Netmask: "255.255.255.0" };

    // A socket is registered when its bind completes, and a network change can take or move its address, or register another socket under its name, before
    // that. A pending bind holds its callback past such a change, as the bind racing shutdown row holds it past shutdown, and the network manager reports
    // whichever record the row sets. A row can instead fail the bind by emitting the error a failed bind emits.
    function pendingBind(record: object) {
      const server = makeBareServer();
      const network: { record?: object } = { record };
      (server as any).networkManager = { getInterface: () => network.record };
      let finishBind!: () => void;
      let emitClose!: () => void;
      let emitError!: (error: Error) => void;
      const socket = {
        on: (event: string, listener: () => void) => {
          if (event === "close") {
            emitClose = listener;
          }
          return socket;
        },
        once: (event: string, listener: (error: Error) => void) => {
          if (event === "error") {
            emitError = listener;
          }
          return socket;
        },
        removeListener: () => socket,
        bind: (port: number, callback: () => void) => {
          finishBind = callback;
        },
        close: jest.fn(),
        setRecvBufferSize: jest.fn(),
        addMembership: jest.fn(),
        setMulticastInterface: jest.fn(),
        setMulticastTTL: jest.fn(),
        setTTL: jest.fn(),
        setMulticastLoopback: jest.fn(),
      };
      const bound: Promise<void> = (server as any).bindSocket(socket, record, "IPv4");
      return { server, network, socket, bound, finishBind: () => finishBind(), emitClose: () => emitClose(), emitError: (error: Error) => emitError(error) };
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */

    it("binds an IPv4 socket for an IPv4 address that arrives later", () => {
      const { server, created, bindSocket } = serverWith(["IPv4"]);
      change(server, { changes: [{ name: "eth0", updatedIpv4: "192.168.1.100" }] });

      expect(created).toEqual(["eth0:udp4"]);
      expect(bindSocket).toHaveBeenCalledTimes(1);
    });

    it("binds an IPv6 socket for an IPv6 address that arrives later, when IPv6 is advertised", () => {
      const { server, created } = serverWith(["IPv4", "IPv6"], ["eth0"]);
      change(server, { changes: [{ name: "eth0", updatedIpv6: "fe80::1" }] });

      expect(created).toEqual(["eth0:udp6"]);
    });

    it("binds an IPv4 socket for a changed IPv4 address when no IPv4 socket is held", () => {
      const { server, created, bindSocket } = serverWith(["IPv4"]);
      change(server, { changes: [{ name: "eth0", outdatedIpv4: "192.168.1.50", updatedIpv4: "192.168.1.100" }] });

      expect(created).toEqual(["eth0:udp4"]);
      expect(bindSocket).toHaveBeenCalledTimes(1);
    });

    it("binds nothing for a family that isn't advertised", () => {
      const { server, created } = serverWith(["IPv4"], ["eth0"]);
      change(server, { changes: [{ name: "eth0", updatedIpv6: "fe80::1" }] });

      expect(created).toEqual([]);
    });

    it("binds each advertised family of an added interface", () => {
      const { server, created } = serverWith(["IPv4", "IPv6"]);
      change(server, { added: [{ name: "eth0", loopback: false, mac: "00:00:00:00:00:00", ipv4: "192.168.1.100", ipv6: "fe80::1" }] });

      expect(created).toEqual(["eth0:udp4", "eth0:udp6"]);
    });

    it("re-joins on the existing socket rather than opening a second one", () => {
      const { server, created } = serverWith(["IPv4"], ["eth0"]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const socket = (server as any).sockets.get("eth0");
      change(server, { changes: [{ name: "eth0", outdatedIpv4: "192.168.1.50", updatedIpv4: "192.168.1.100" }] });

      expect(created).toEqual([]);
      expect(socket.dropMembership).toHaveBeenCalledWith(MDNSServer.MULTICAST_IPV4, "192.168.1.50");
      expect(socket.addMembership).toHaveBeenCalledWith(MDNSServer.MULTICAST_IPV4, "192.168.1.100");
      expect(socket.setMulticastInterface).toHaveBeenCalledWith("192.168.1.100");
    });

    it("sets the multicast interface and drops the outdated membership on the existing socket when the join fails", () => {
      const { server } = serverWith(["IPv4"], ["eth0"]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const socket = (server as any).sockets.get("eth0");
      socket.addMembership.mockImplementation(() => {
        throw new Error("addMembership EADDRNOTAVAIL");
      });
      change(server, { changes: [{ name: "eth0", outdatedIpv4: "192.168.1.50", updatedIpv4: "192.168.1.100" }] });

      expect(socket.addMembership).toHaveBeenCalledWith(MDNSServer.MULTICAST_IPV4, "192.168.1.100");
      expect(socket.dropMembership).toHaveBeenCalledWith(MDNSServer.MULTICAST_IPV4, "192.168.1.50");
      expect(socket.setMulticastInterface).toHaveBeenCalledWith("192.168.1.100");
    });

    it("adds the updated membership and sets the multicast interface on the existing socket when the leave fails", () => {
      const { server } = serverWith(["IPv4"], ["eth0"]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const socket = (server as any).sockets.get("eth0");
      socket.dropMembership.mockImplementation(() => {
        throw new Error("dropMembership EADDRNOTAVAIL");
      });
      change(server, { changes: [{ name: "eth0", outdatedIpv4: "192.168.1.50", updatedIpv4: "192.168.1.100" }] });

      expect(socket.dropMembership).toHaveBeenCalledWith(MDNSServer.MULTICAST_IPV4, "192.168.1.50");
      expect(socket.addMembership).toHaveBeenCalledWith(MDNSServer.MULTICAST_IPV4, "192.168.1.100");
      expect(socket.setMulticastInterface).toHaveBeenCalledWith("192.168.1.100");
    });

    it("closes and forgets the IPv6 socket when the IPv6 address goes away", () => {
      const { server } = serverWith(["IPv4", "IPv6"], ["eth0/6"]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const socket = (server as any).sockets.get("eth0/6");
      sentPacketsMap(server).set("eth0/6", new Map([["packet", [0]]]));
      change(server, { changes: [{ name: "eth0", outdatedIpv6: "fe80::1" }] });

      expect(socket.close).toHaveBeenCalledTimes(1);
      expect(Array.from(server.getBoundInterfaceNames())).toStrictEqual([]);
      expect(sentPacketsMap(server).has("eth0/6")).toBe(false);
    });

    it("closes and forgets the IPv4 socket when the IPv4 address goes away", () => {
      const { server } = serverWith(["IPv4"], ["eth0"]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const socket = (server as any).sockets.get("eth0");
      sentPacketsMap(server).set("eth0", new Map([["packet", [0]]]));
      change(server, { changes: [{ name: "eth0", outdatedIpv4: "192.168.1.100" }] });

      expect(socket.close).toHaveBeenCalledTimes(1);
      expect(Array.from(server.getBoundInterfaceNames())).toStrictEqual([]);
      expect(sentPacketsMap(server).has("eth0")).toBe(false);
    });

    it("closes and forgets each socket of a removed interface", () => {
      const { server } = serverWith(["IPv4", "IPv6"], ["eth0", "eth0/6"]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ipv4Socket = (server as any).sockets.get("eth0");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ipv6Socket = (server as any).sockets.get("eth0/6");
      sentPacketsMap(server).set("eth0", new Map([["packet", [0]]]));
      sentPacketsMap(server).set("eth0/6", new Map([["packet", [0]]]));
      change(server, { removed: [{ name: "eth0", loopback: false, mac: "00:00:00:00:00:00" }] });

      expect(ipv4Socket.close).toHaveBeenCalledTimes(1);
      expect(ipv6Socket.close).toHaveBeenCalledTimes(1);
      expect(Array.from(server.getBoundInterfaceNames())).toStrictEqual([]);
      expect(sentPacketsMap(server).size).toBe(0);
    });

    it("leaves the IPv4 socket alone on an IPv6-only change", () => {
      const { server, created } = serverWith(["IPv4", "IPv6"], ["eth0", "eth0/6"]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const socket = (server as any).sockets.get("eth0");
      change(server, { changes: [{ name: "eth0", outdatedIpv6: "fe80::1", updatedIpv6: "fe80::2" }] });

      expect(created).toEqual([]);
      expect(socket.close).not.toHaveBeenCalled();
      expect(socket.dropMembership).not.toHaveBeenCalled();
      expect(socket.addMembership).not.toHaveBeenCalled();
      expect(socket.setMulticastInterface).not.toHaveBeenCalled();
      expect(Array.from(server.getBoundInterfaceNames())).toStrictEqual(["eth0", "eth0/6"]);
    });

    it("closes and leaves unregistered a socket whose bind completes after its interface lost the address", async () => {
      const { server, network, socket, bound, finishBind } = pendingBind(eth0);
      network.record = { name: "eth0", loopback: false, mac: "00:00:00:00:00:00" };
      finishBind();
      await bound;

      expect(socket.close).toHaveBeenCalledTimes(1);
      expect(socket.addMembership).not.toHaveBeenCalled();
      expect(Array.from(server.getBoundInterfaceNames())).toStrictEqual([]);
    });

    it("closes and leaves unregistered a socket whose bind completes after its interface's address changed", async () => {
      const { server, network, socket, bound, finishBind } = pendingBind(eth0);
      network.record = { ...eth0, ipv4: "192.168.1.101" };
      finishBind();
      await bound;

      expect(socket.close).toHaveBeenCalledTimes(1);
      expect(socket.addMembership).not.toHaveBeenCalled();
      expect(Array.from(server.getBoundInterfaceNames())).toStrictEqual([]);
    });

    it("closes and leaves unregistered a socket whose bind completes after its interface was removed", async () => {
      const { server, network, socket, bound, finishBind } = pendingBind(eth0);
      network.record = undefined;
      finishBind();
      await bound;

      expect(socket.close).toHaveBeenCalledTimes(1);
      expect(socket.addMembership).not.toHaveBeenCalled();
      expect(Array.from(server.getBoundInterfaceNames())).toStrictEqual([]);
    });

    it("closes a socket whose bind completes while its name holds a socket, and keeps the holder registered", async () => {
      const { server, socket, bound, finishBind } = pendingBind(eth0);
      const holder = { close: jest.fn() };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sockets.set("eth0", holder);
      finishBind();
      await bound;

      expect(socket.close).toHaveBeenCalledTimes(1);
      expect(socket.addMembership).not.toHaveBeenCalled();
      expect(holder.close).not.toHaveBeenCalled();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((server as any).sockets.get("eth0")).toBe(holder);
    });

    it("keeps the holder registered when a socket closed at bind completion emits its close", async () => {
      // The address moved while the socket was binding, and the socket the change bound for the new address registered first.
      const { server, network, socket, bound, finishBind, emitClose } = pendingBind(eth0);
      const holder = { close: jest.fn() };
      network.record = { ...eth0, ipv4: "192.168.1.101" };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sockets.set("eth0", holder);
      finishBind();
      await bound;
      emitClose();

      expect(socket.close).toHaveBeenCalledTimes(1);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((server as any).sockets.get("eth0")).toBe(holder);
    });

    it("closes and leaves unregistered a socket whose bind fails, and rejects", async () => {
      const { server, socket, bound, emitError } = pendingBind(eth0);
      emitError(new Error("bind EADDRINUSE 0.0.0.0:5353"));

      await expect(bound).rejects.toThrow("Failed to bind on interface eth0: bind EADDRINUSE 0.0.0.0:5353");
      expect(socket.close).toHaveBeenCalledTimes(1);
      expect(socket.addMembership).not.toHaveBeenCalled();
      expect(Array.from(server.getBoundInterfaceNames())).toStrictEqual([]);
    });

    it("registers a socket whose receive buffer size the host refuses", async () => {
      const { server, socket, bound, finishBind } = pendingBind(eth0);
      socket.setRecvBufferSize.mockImplementation(() => {
        throw new Error("Could not get or set buffer size: setsockopt ENOBUFS");
      });
      finishBind();
      await bound;

      expect(socket.close).not.toHaveBeenCalled();
      expect(socket.addMembership).toHaveBeenCalledWith(MDNSServer.MULTICAST_IPV4, "192.168.1.100");
      expect(Array.from(server.getBoundInterfaceNames())).toStrictEqual(["eth0"]);
    });
  });

  describe("sendQueryBroadcast aggregation", () => {
    // Regression: the inner loop used results.concat(value) — concat returns a
    // *new* array without mutating, so per-packet results were dropped. Empty
    // results then short-circuited SendResultFailedRatio to 0, hiding total
    // socket failure as a clean success.
    it("accumulates per-packet results across multiple split packets", async () => {
      const server = makeBareServer();
      const packetA = {} as DNSPacket;
      const packetB = {} as DNSPacket;
      const packetsSpy = jest
        .spyOn(DNSPacket, "createDNSQueryPackets")
        .mockReturnValue([packetA, packetB]);

      const perPacketResults: Map<DNSPacket, TimedSendResult[]> = new Map([
        [packetA, [
          { status: "fulfilled", interface: "eth0" },
          { status: "rejected", interface: "eth1", reason: new Error("boom") },
        ]],
        [packetB, [
          { status: "timeout", interface: "eth0" },
          { status: "fulfilled", interface: "eth1" },
        ]],
      ]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sendOnAllNetworksForService = jest.fn(
        (packet: DNSPacket) => Promise.resolve(perPacketResults.get(packet)!),
      );

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const results = await (server as any).sendQueryBroadcast({} as any, {} as any);

      expect(results).toHaveLength(4);
      // SendResultFailedRatio must now see the real outcomes — old behaviour
      // returned [] which silently rounded to 0.
      expect(SendResultFailedRatio(results)).toBeGreaterThan(0);

      packetsSpy.mockRestore();
    });

    it("propagates total socket failure rather than masking it as success", async () => {
      const server = makeBareServer();
      const packetsSpy = jest
        .spyOn(DNSPacket, "createDNSQueryPackets")
        .mockReturnValue([{} as DNSPacket]);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sendOnAllNetworksForService = jest.fn().mockResolvedValue([
        { status: "rejected", interface: "eth0", reason: new Error("a") },
        { status: "rejected", interface: "eth1", reason: new Error("b") },
      ] as TimedSendResult[]);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const results = await (server as any).sendQueryBroadcast({} as any, {} as any);

      expect(SendResultFailedRatio(results)).toBe(1);

      packetsSpy.mockRestore();
    });
  });

  // These rows send through real sockets on the loopback address, as what is contained is Node's own refusal to send.
  describe("a send on a socket always answers with a result", () => {
    const packet = DNSPacket.createDNSResponsePacketsFromRRSet({ answers: [new AAAARecord("host.local.", "2001:db8::1")] });
    let sockets: dgram.Socket[] = [];

    async function boundSocket(): Promise<dgram.Socket> {
      const socket = dgram.createSocket("udp4");

      sockets.push(socket);
      await new Promise<void>(resolve => socket.bind(0, "127.0.0.1", resolve));
      return socket;
    }

    function serverHolding(socket: dgram.Socket): MDNSServer {
      const server = makeBareServer();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sockets.set("lo0", socket);
      return server;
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

      await expect(server.send(packet, { address: "127.0.0.1", interface: "lo0", port: 0 })).resolves.toEqual({
        interface: "lo0",
        reason: expect.objectContaining({ message: expect.stringContaining("Port should be > 0 and < 65536") }),
        status: "rejected",
      });
      // Nothing went out, so there is nothing of ours to recognize when it loops back.
      expect(sentPacketsMap(server).size).toBe(0);

      await expect(server.send(packet, { address: "127.0.0.1", interface: "lo0", port: receiver.address().port }))
        .resolves.toEqual({ interface: "lo0", status: "fulfilled" });
      await expect(received).resolves.toEqual(packet.encode());
      expect(sentPacketsMap(server).get("lo0")!.size).toBe(1);

      server.shutdown();
    });

    it("a broadcast over a closed socket is rejected for that socket", async () => {
      const socket = await boundSocket();
      const server = serverHolding(socket);

      await new Promise<void>(resolve => socket.close(resolve));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await expect((server as any).sendOnAllNetworksForService(packet, { advertisesOnInterface: () => true })).resolves.toEqual([{
        interface: "lo0",
        reason: expect.objectContaining({ message: expect.stringContaining("Not running") }),
        status: "rejected",
      }]);
    });
  });

  describe("a send whose socket reports that the host cannot be reached", () => {
    // The host is out of reach while a network change waits to be noticed, and the next send works again, so the error is silenced and the send reads as done.
    it("is fulfilled, and records no packet to be recognized when it loops back, as none went out", async () => {
      const server = makeBareServer();
      const packet = DNSPacket.createDNSResponsePacketsFromRRSet({ answers: [new AAAARecord("host.local.", "2001:db8::1")] });
      const send = jest.fn((_message: Buffer, _port: number, _address: string, done: (error: Error) => void) => done(new Error("send EHOSTUNREACH 224.0.0.251:5353")));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sockets.set("eth0", { send });

      await expect(server.send(packet, "eth0")).resolves.toEqual({ interface: "eth0", status: "fulfilled" });
      expect(send).toHaveBeenCalledTimes(1);
      expect(sentPacketsMap(server).size).toBe(0);
    });
  });

  describe("a datagram from source port 0", () => {
    it("reaches no handler, while the same bytes from a port that can be answered do", () => {
      const server = makeBareServer();
      const handler = { handleQuery: jest.fn(), handleResponse: jest.fn() };
      const query = DNSPacket.createDNSQueryPacket({ questions: [new Question("_hap._tcp.local.", QType.PTR)] }).encode();
      /* eslint-disable @typescript-eslint/no-explicit-any */
      (server as any).handler = handler;
      (server as any).networkManager = {
        getInterface: () => ({ name: "eth0", loopback: false, mac: "00:00:5e:00:53:01", ipv4: "192.0.2.1", ip4Netmask: "255.255.255.0" }),
        isLoopbackNetaddressV4: () => false,
      };
      const receiveFrom = (port: number) => (server as any).handleMessage("eth0", query, { address: "192.0.2.9", family: "IPv4", port, size: query.length }, "IPv4");
      /* eslint-enable @typescript-eslint/no-explicit-any */

      receiveFrom(0);
      expect(handler.handleQuery).not.toHaveBeenCalled();

      receiveFrom(49152);
      expect(handler.handleQuery).toHaveBeenCalledTimes(1);
    });
  });

  describe("sendResponse error reporting", () => {
    // Regression: the constructed Error used result.reason.name (always the
    // string "Error") instead of result.interface, so callers couldn't tell
    // which socket actually failed.
    it("identifies the failing interface in the callback error", done => {
      const server = makeBareServer();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).send = jest.fn().mockResolvedValue({
        status: "rejected",
        interface: "eth7",
        reason: new Error("EHOSTUNREACH"),
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sendResponse({}, "eth7", (err?: Error) => {
        expect(err).toBeDefined();
        expect(err!.message).toContain("on eth7");
        expect(err!.message).toContain("EHOSTUNREACH");
        // Old form started with "Encountered socket error on Error:" because
        // result.reason.name evaluates to "Error" — guard against regression.
        expect(err!.message).not.toMatch(/on Error:/);
        done();
      });
    });

    it("preserves the underlying reason message verbatim", done => {
      const server = makeBareServer();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).send = jest.fn().mockResolvedValue({
        status: "rejected",
        interface: "lo0",
        reason: new Error("send EBADF"),
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sendResponse({}, "lo0", (err?: Error) => {
        expect(err!.message).toBe("Encountered socket error on lo0: send EBADF");
        done();
      });
    });
  });

  it("SendResultFailedRatio", () => {
    expect(SendResultFailedRatio([
      { status: "fulfilled", interface: "eth0"},
      { status: "fulfilled", interface: "eth0"},
      { status: "fulfilled", interface: "eth0"},
      { status: "fulfilled", interface: "eth0"},
      { status: "fulfilled", interface: "eth0"},
    ])).toBe(0);

    expect(SendResultFailedRatio([
      { status: "rejected", interface: "eth0", reason: new Error()},
      { status: "fulfilled", interface: "eth0"},
      { status: "rejected", interface: "eth0", reason: new Error()},
      { status: "fulfilled", interface: "eth0"},
      { status: "timeout", interface: "eth0"},
    ])).toBe(0.6);

    expect(SendResultFailedRatio([
      { status: "rejected", interface: "eth0", reason: new Error()},
      { status: "rejected", interface: "eth0", reason: new Error()},
      { status: "timeout", interface: "eth0"},
      { status: "rejected", interface: "eth0", reason: new Error()},
      { status: "rejected", interface: "eth0", reason: new Error()},
    ])).toBe(1);

    expect(SendResultFailedRatio([])).toBe(0);
  });

  describe("hashPacket", () => {
    it("produces the same hash for byte-equal buffers from different backing memory", () => {
      const a = Buffer.from([0, 1, 2, 3, 0xff, 0x80, 0x7f]);
      const b = Buffer.from([0, 1, 2, 3, 0xff, 0x80, 0x7f]);
      expect(a).not.toBe(b);
      expect(hashPacket(a)).toBe(hashPacket(b));
    });

    it("distinguishes buffers that differ by a single byte", () => {
      const a = Buffer.from([0, 1, 2, 3]);
      const b = Buffer.from([0, 1, 2, 4]);
      expect(hashPacket(a)).not.toBe(hashPacket(b));
    });

    it("preserves all byte values (no lossy UTF-8 collapse for invalid sequences)", () => {
      // Two different invalid UTF-8 sequences would collapse to U+FFFD if hashed via
      // toString("utf-8"); over raw bytes they must remain distinct.
      const a = Buffer.from([0xff, 0xfe]);
      const b = Buffer.from([0xfe, 0xff]);
      expect(hashPacket(a)).not.toBe(hashPacket(b));
    });
  });

  describe("sentPackets loopback suppression", () => {
    it("matches a previously maintained packet exactly once", () => {
      const server = makeBareServer();
      const packet = Buffer.from([1, 2, 3, 4, 5]);

      maintain(server, "eth0", packet);
      expect(check(server, "eth0", packet)).toBe(true);
      // A second loopback of the same packet must not be silenced — we only sent it once.
      expect(check(server, "eth0", packet)).toBe(false);
    });

    it("returns false for a packet never sent on that interface", () => {
      const server = makeBareServer();
      expect(check(server, "eth0", Buffer.from([9, 9, 9]))).toBe(false);
    });

    it("preserves duplicate-packet semantics (two sends -> two matches)", () => {
      // Regression guard: if the store collapses duplicates to a single key/timestamp,
      // the second loopback of a rapidly-repeated packet would be handed to the handler
      // as if it were a legitimate incoming query.
      const server = makeBareServer();
      const packet = Buffer.from([0xde, 0xad, 0xbe, 0xef]);

      maintain(server, "eth0", packet);
      maintain(server, "eth0", packet);

      expect(check(server, "eth0", packet)).toBe(true);
      expect(check(server, "eth0", packet)).toBe(true);
      expect(check(server, "eth0", packet)).toBe(false);
    });

    it("isolates tracking per interface", () => {
      const server = makeBareServer();
      const packet = Buffer.from([7, 7, 7]);

      maintain(server, "eth0", packet);
      expect(check(server, "eth1", packet)).toBe(false);
      expect(check(server, "eth0", packet)).toBe(true);
    });

    it("removes the hash key once its timestamp array is drained", () => {
      const server = makeBareServer();
      const packet = Buffer.from([1, 2, 3]);

      maintain(server, "eth0", packet);
      const ifaceMap = sentPacketsMap(server).get("eth0")!;
      expect(ifaceMap.size).toBe(1);

      check(server, "eth0", packet);
      expect(ifaceMap.size).toBe(0);
    });

    it("silences our own packet looped back to an interface's IPv6 socket", () => {
      // A packet sent on the IPv6 socket is kept under "<name>/6", while the socket hands what it
      // receives on with the interface's own name. Unsilenced, an announcement comes back as
      // another host's, and a service with an empty TXT record takes its own TXT for a conflict.
      const server = makeBareServer();
      const handler = { handleQuery: jest.fn(), handleResponse: jest.fn() };
      /* eslint-disable @typescript-eslint/no-explicit-any */
      (server as any).handler = handler;
      (server as any).networkManager = {
        getInterface: () => ({ name: "eth0", loopback: false, mac: "00:00:00:00:00:00", ipv6: "fe80::1" }),
      };
      const ours = DNSPacket.createDNSResponsePacketsFromRRSet({
        answers: [new AAAARecord("host.local.", "fe80::1")],
      }).encode();
      const theirs = DNSPacket.createDNSResponsePacketsFromRRSet({
        answers: [new AAAARecord("other.local.", "fe80::2")],
      }).encode();
      const receive = (packet: Buffer) => (server as any).handleMessage(
        "eth0", packet, { address: "fe80::2%eth0", family: "IPv6", port: 5353, size: packet.length }, "IPv6",
      );
      /* eslint-enable @typescript-eslint/no-explicit-any */

      maintain(server, "eth0/6", ours);
      receive(ours);
      expect(handler.handleResponse).not.toHaveBeenCalled();

      receive(theirs);
      expect(handler.handleResponse).toHaveBeenCalledTimes(1);
    });
  });

  describe("sentPackets cleanup timer", () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it("evicts unmatched entries once they exceed SENT_PACKETS_TTL", () => {
      const server = makeBareServer();
      const packet = Buffer.from([1, 2, 3]);

      maintain(server, "eth0", packet);
      expect(sentPacketsMap(server).get("eth0")!.size).toBe(1);

      // One full TTL gets the cleanup pass to fire; a hair beyond TTL makes every
      // recorded timestamp strictly older than the cutoff.
      jest.advanceTimersByTime(MDNSServer.SENT_PACKETS_TTL + 1);

      expect(sentPacketsMap(server).get("eth0")!.size).toBe(0);
      // The previously-tracked packet must no longer be silenced — if it arrived now
      // it is a genuine external packet as far as we can tell.
      expect(check(server, "eth0", packet)).toBe(false);
    });

    it("reschedules itself while younger entries remain", () => {
      const server = makeBareServer();
      const oldPacket = Buffer.from([1]);
      const youngPacket = Buffer.from([2]);

      maintain(server, "eth0", oldPacket);
      // Age the first entry partway through its TTL, then record a second packet.
      jest.advanceTimersByTime(MDNSServer.SENT_PACKETS_TTL / 2);
      maintain(server, "eth0", youngPacket);

      // First cleanup fires at t = TTL: oldPacket is now past its cutoff, youngPacket
      // is half-expired and should survive.
      jest.advanceTimersByTime(MDNSServer.SENT_PACKETS_TTL / 2 + 1);
      const ifaceMap = sentPacketsMap(server).get("eth0")!;
      expect(ifaceMap.has(hashPacket(oldPacket))).toBe(false);
      expect(ifaceMap.has(hashPacket(youngPacket))).toBe(true);

      // Advance past the reschedule so the remaining entry also expires.
      jest.advanceTimersByTime(MDNSServer.SENT_PACKETS_TTL);
      expect(ifaceMap.size).toBe(0);
    });

    it("stops rescheduling once the store is drained", () => {
      const server = makeBareServer();
      maintain(server, "eth0", Buffer.from([1]));

      jest.advanceTimersByTime(MDNSServer.SENT_PACKETS_TTL + 1);
      expect(sentPacketsMap(server).get("eth0")!.size).toBe(0);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((server as any).sentPacketsCleanupTimer).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe("bindSocket - interface with no address for the family", () => {
    /**
     * A dual-stack host routinely has interfaces carrying only one family, and
     * the bind path treats that as normal - it closes the socket and resolves.
     * It must therefore not write to the console: it fires once per interface
     * per family at bind time and again on every network change, so on a
     * healthy default start it would print several times, which is what broke
     * quiet-console consumers in #72.
     */
    it("reports a missing address through debug, not the console", async () => {
      const server = makeBareServer();
      const networkInterface = { name: "en0", loopback: false, mac: "00:00:00:00:00:00" };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).networkManager = { getInterface: () => networkInterface };
      let closed = false;
      const socket = {
        once: () => socket,
        on: () => socket,
        removeListener: () => socket,
        setRecvBufferSize: () => { /* no-op */ },
        close: () => {
          closed = true;
        },
        bind: (port: number, callback: () => void) => callback(),
      };

      const logSpy = jest.spyOn(console, "log").mockImplementation(() => { /* capture */ });
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => { /* capture */ });

      try {
        // "IPv4" is IPFamily.IPv4; the enum is `const`, so its value is inlined
        // rather than importable at runtime from a spec.
        /* eslint-disable @typescript-eslint/no-explicit-any */
        await (server as any).bindSocket(
          socket as any,
          networkInterface as any,
          "IPv4" as any,
        );
        /* eslint-enable @typescript-eslint/no-explicit-any */

        expect(logSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
        // The socket is still cleaned up - going quiet must not mean doing less.
        expect(closed).toBe(true);
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });
  });

  describe("bind", () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each([true, false])("delivers direct LAN and local questions on Linux (loopback first: %s)", async loopbackFirst => {
      const lan = { name: "uplink", loopback: false, ipv4: "192.0.2.1", ip4Netmask: "255.255.255.0" };
      const local = { name: "local", loopback: true, ipv4: "127.0.0.1", ip4Netmask: "255.0.0.0", ipv4Netaddress: "127.0.0.0" };
      const interfaces = new Map((loopbackFirst ? [local, lan] : [lan, local]).map(iface => [iface.name, iface]));
      const handleQuery = jest.fn();
      const server = makeBareServer();
      Object.assign(server, {
        handler: { handleQuery },
        advertiseFamilies: ["IPv4"],
        networkManager: {
          shutdown: jest.fn(),
          waitForInit: () => Promise.resolve(),
          getInterfaceMap: () => interfaces,
          getInterface: (name: string) => interfaces.get(name),
          isLoopbackNetaddressV4: (address: string) => address === local.ipv4Netaddress,
        },
      });

      // Linux delivers direct unicast to the most recently bound wildcard socket.
      const receivers = new Map<string, dgram.Socket>();
      jest.spyOn(os, "platform").mockReturnValue("linux");
      jest.spyOn(dgram, "createSocket").mockImplementation(() => {
        const socket = Object.assign(new EventEmitter(), {
          bind: (_port: number, address: string | (() => void), done?: () => void) => {
            const key = typeof address === "string" ? address : "*";
            receivers.set(key, socket);
            if (typeof address === "function") {
              address();
            } else {
              done?.();
            }
          },
          close: () => socket.emit("close"),
          setRecvBufferSize: jest.fn(), addMembership: jest.fn(), setMulticastInterface: jest.fn(),
          setTTL: jest.fn(), setMulticastTTL: jest.fn(), setMulticastLoopback: jest.fn(),
        }) as unknown as dgram.Socket;
        return socket;
      });
      await server.bind();
      expect(new Set(server.getBoundInterfaceNames())).toEqual(new Set(interfaces.keys()));
      const query = DNSPacket.createDNSQueryPacket({ questions: [new Question("test._hap._tcp.local", QType.SRV, true)] });
      for (const [destination, source] of [[lan.ipv4, "192.0.2.2"], [local.ipv4, local.ipv4]]) {
        const receiver = receivers.get(destination) ?? receivers.get("*")!;
        receiver.emit("message", query.encode(), { address: source, port: 5353 });
      }
      expect(handleQuery.mock.calls.map(([, endpoint]) => endpoint.interface)).toEqual([lan.name, local.name]);
      server.shutdown();
    });

    it("binds each advertised family of each interface through bindInterface and leaves the server bound", async () => {
      const networkInterface = { name: "en0", loopback: false, mac: "00:00:00:00:00:00", ipv4: "192.168.1.2", ipv6: "fe80::1" };
      const server = makeBareServer();
      /* eslint-disable @typescript-eslint/no-explicit-any */
      (server as any).bound = false;
      (server as any).advertiseFamilies = ["IPv4", "IPv6"];
      (server as any).networkManager = {
        waitForInit: () => Promise.resolve(),
        getInterfaceMap: () => new Map([[networkInterface.name, networkInterface]]),
        getInterface: () => networkInterface,
      };
      jest.spyOn(server as any, "createDgramSocket").mockReturnValue({});
      const bindSocket = jest.spyOn(server as any, "bindSocket").mockResolvedValue(undefined);
      const bindInterface = jest.spyOn(server as any, "bindInterface");

      await server.bind();

      expect(bindInterface.mock.calls).toStrictEqual([["en0", "IPv4"], ["en0", "IPv6"]]);
      expect(bindSocket).toHaveBeenCalledTimes(2);
      expect((server as any).bound).toBe(true);
      /* eslint-enable @typescript-eslint/no-explicit-any */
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
      jest.restoreAllMocks();
    });

    it("opens no socket when shut down while waiting for the network interfaces", async () => {
      let finishInit!: () => void;
      const server = makeServer(() => new Promise(resolve => {
        finishInit = resolve;
      }));
      const createSocket = jest.spyOn(dgram, "createSocket");

      const bound = server.bind();
      server.shutdown();
      finishInit();
      await bound;

      expect(createSocket).not.toHaveBeenCalled();
    });

    it("closes a socket whose bind completes after shutdown", async () => {
      const server = makeServer(() => Promise.resolve());
      let finishBind!: () => void;
      const socket = {
        on: () => socket,
        once: () => socket,
        removeListener: () => socket,
        bind: (port: number, callback: () => void) => {
          finishBind = callback;
        },
        close: jest.fn(),
        setRecvBufferSize: jest.fn(),
        addMembership: jest.fn(),
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      jest.spyOn(dgram, "createSocket").mockReturnValue(socket as any);

      const bound = server.bind();
      // let bind() get past waitForInit() and start binding the socket
      await new Promise(resolve => setImmediate(resolve));
      server.shutdown();
      finishBind();
      await bound;

      expect(socket.close).toHaveBeenCalled();
      expect(socket.addMembership).not.toHaveBeenCalled();
      expect(Array.from(server.getBoundInterfaceNames())).toStrictEqual([]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((server as any).bound).toBe(false);
    });
  });

  describe("IPv6 multicast membership - joined on the socket's own interface", () => {
    /**
     * A link-local address carries no scope by itself, so a membership joined by it alone is joined
     * at scope 0: the kernel picks the default multicast interface, which may be another one (a
     * loopback socket ends up on the Wi-Fi interface), or refuses with EADDRNOTAVAIL where there is
     * none. The zone names the interface, as setMulticastInterface already does.
     */
    function membershipSocket() {
      const calls = {
        addMembership: [] as string[][],
        dropMembership: [] as string[][],
        setMulticastInterface: [] as string[][],
      };
      const socket = {
        calls,
        once: () => socket,
        on: () => socket,
        removeListener: () => socket,
        setRecvBufferSize: () => { /* no-op */ },
        setMulticastInterface: (...args: string[]) => {
          calls.setMulticastInterface.push(args);
        },
        setMulticastTTL: () => { /* no-op */ },
        setTTL: () => { /* no-op */ },
        setMulticastLoopback: () => { /* no-op */ },
        close: () => { /* no-op */ },
        bind: (port: number, callback: () => void) => callback(),
        addMembership: (...args: string[]) => {
          calls.addMembership.push(args);
        },
        dropMembership: (...args: string[]) => {
          calls.dropMembership.push(args);
        },
      };
      return socket;
    }

    it("joins the IPv6 group on the interface the socket is bound for", async () => {
      const server = makeBareServer();
      const socket = membershipSocket();
      const networkInterface = { name: "eth0", loopback: false, mac: "00:00:00:00:00:00", ipv6: "fe80::1" };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).networkManager = { getInterface: () => networkInterface };

      // "IPv6" is IPFamily.IPv6; the enum is `const`, so its value is inlined
      // rather than importable at runtime from a spec.
      /* eslint-disable @typescript-eslint/no-explicit-any */
      await (server as any).bindSocket(
        socket as any,
        networkInterface as any,
        "IPv6" as any,
      );
      /* eslint-enable @typescript-eslint/no-explicit-any */

      expect(socket.calls.addMembership).toStrictEqual([[MDNSServer.MULTICAST_IPV6, "fe80::1%eth0"]]);
    });

    it("keeps joining the IPv4 group by the interface's address", async () => {
      const server = makeBareServer();
      const socket = membershipSocket();
      const networkInterface = { name: "eth0", loopback: false, mac: "00:00:00:00:00:00", ipv4: "192.0.2.1" };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).networkManager = { getInterface: () => networkInterface };

      /* eslint-disable @typescript-eslint/no-explicit-any */
      await (server as any).bindSocket(
        socket as any,
        networkInterface as any,
        "IPv4" as any,
      );
      /* eslint-enable @typescript-eslint/no-explicit-any */

      expect(socket.calls.addMembership).toStrictEqual([[MDNSServer.MULTICAST_IPV4, "192.0.2.1"]]);
    });

    it("drops and joins again on the interface when its link-local address changes", () => {
      const server = makeBareServer();
      const socket = membershipSocket();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).sockets.set("eth0/6", socket);
      const update: NetworkUpdate = {
        changes: [{
          name: "eth0",
          outdatedIpv6: "fe80::1",
          updatedIpv6: "fe80::2",
        }],
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server as any).handleUpdatedNetworkInterfaces(update);

      expect(socket.calls.dropMembership).toStrictEqual([[MDNSServer.MULTICAST_IPV6, "fe80::1%eth0"]]);
      expect(socket.calls.addMembership).toStrictEqual([[MDNSServer.MULTICAST_IPV6, "fe80::2%eth0"]]);
      expect(socket.calls.setMulticastInterface).toStrictEqual([["fe80::2%eth0"]]);
    });
  });
});

describe(withSendTimeout, () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  // These look at the one timer withSendTimeout starts, not at how many timers exist. A server made by an earlier
  // test can still be starting its interface polling (on Linux it waits for `ip -o link show`), and that timer
  // then lands on the fake clock while one of these tests is waiting.
  function sendTimeoutTimers() {
    const setTimeoutSpy = jest.spyOn(global, "setTimeout");
    const clearTimeoutSpy = jest.spyOn(global, "clearTimeout");

    return {
      started: () => setTimeoutSpy.mock.results
        .filter((_result, index) => setTimeoutSpy.mock.calls[index][1] === MDNSServer.SEND_TIMEOUT)
        .map(result => result.value as NodeJS.Timeout),
      stopped: () => clearTimeoutSpy.mock.calls.map(call => call[0]),
      restore: () => {
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
      },
    };
  }

  it("settles with the result of a send that finishes in time, and stops its timer", async () => {
    jest.useFakeTimers();
    const timers = sendTimeoutTimers();

    try {
      const result: TimedSendResult = { interface: "en0", status: "fulfilled" };

      await expect(withSendTimeout(Promise.resolve(result), "en0")).resolves.toBe(result);

      expect(timers.started()).toHaveLength(1);
      expect(timers.stopped()).toContain(timers.started()[0]);
    } finally {
      timers.restore();
    }
  });

  it("settles with a timeout naming the socket once the send has taken longer than the send timeout", async () => {
    jest.useFakeTimers();
    const timers = sendTimeoutTimers();

    try {
      const timed = withSendTimeout(new Promise<TimedSendResult>(() => { /* never settles */ }), "en0/6");

      await jest.advanceTimersByTimeAsync(MDNSServer.SEND_TIMEOUT);
      await expect(timed).resolves.toEqual({ interface: "en0/6", status: "timeout" });

      expect(timers.started()).toHaveLength(1);
      expect(timers.stopped()).toContain(timers.started()[0]);
    } finally {
      timers.restore();
    }
  });

  it("does not hold the event loop open while the send is pending", () => {
    const setTimeoutSpy = jest.spyOn(global, "setTimeout");

    try {
      void withSendTimeout(new Promise<TimedSendResult>(() => { /* never settles */ }), "en0");

      const timer = setTimeoutSpy.mock.results[0].value as NodeJS.Timeout;

      expect(timer.hasRef()).toBe(false);
      clearTimeout(timer);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});
