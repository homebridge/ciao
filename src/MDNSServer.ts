import assert from "assert";
import os from "os";
import { createHash } from "crypto";
import createDebug from "debug";
import type { Socket } from "dgram";
import dgram from "dgram";
import type { AddressInfo } from "net";
import type { CiaoService } from "./CiaoService.ts";
import type {
  DNSProbeQueryDefinition,
  DNSQueryDefinition,
  DNSResponseDefinition,
} from "./coder/DNSPacket.ts";
import { OpCode, PacketType, RCode } from "./coder/dns-constants.ts";
import { DNSPacket } from "./coder/DNSPacket.ts";
import type {
  InterfaceName,
  IPAddress,
  NetworkInterface,
  NetworkUpdate,
} from "./NetworkManager.ts";
import {
  IPFamily,
  NetworkManager,
  NetworkManagerEvent,
} from "./NetworkManager.ts";
import { getNetAddress } from "./util/domain-formatter.ts";
import { errorMessage, errorStack, InterfaceNotFoundError, toError } from "./util/errors.ts";

const debug = createDebug("ciao:MDNSServer");

export interface EndpointInfo {
  address: string;
  port: number;
  interface: string;
}

export interface SendFulfilledResult {
  status: "fulfilled",
  interface: InterfaceName,
}

export interface SendRejectedResult {
  status: "rejected",
  interface: InterfaceName,
  reason: Error,
}

export interface SendTimeoutResult {
  status: "timeout",
  interface: InterfaceName,
}

export type SendResult = SendFulfilledResult | SendRejectedResult;
export type TimedSendResult = SendFulfilledResult | SendRejectedResult | SendTimeoutResult;

export type SendCallback = (error?: Error | null) => void;

/**
 * Returns the ration of rejected SendResults in the array.
 * A ratio of 0 indicates all sends were successful.
 * A ration of 1 indicates all sends failed.
 * A number in between signals that some of the sends failed.
 *
 * @param results - Array of {@link SendResult}
 */
export function SendResultFailedRatio(results: SendResult[] | TimedSendResult[]): number {
  if (results.length === 0) {
    return 0;
  }

  let failedCount = 0;

  for (const result of results) {
    if (result.status !== "fulfilled") {
      failedCount++;
    }
  }

  return failedCount / results.length;
}

export function SendResultFormatError(results: SendResult[] | TimedSendResult[], prefix?: string, includeStack = false): string {
  let failedCount = 0;
  for (const result of results) {
    if (result.status !== "fulfilled") {
      failedCount++;
    }
  }

  if (!prefix) {
    prefix = "Failed to send packets";
  }

  if (failedCount < results.length) {
    prefix += ` (${failedCount}/${results.length}):`;
  } else {
    prefix += ":";
  }

  if (includeStack) {
    let string = "=============================\n" + prefix;

    for (const result of results) {
      if (result.status === "rejected") {
        string += "\n--------------------\n" +
          "Failed to send packet on interface " + result.interface + ": " + result.reason.stack;
      } else if (result.status === "timeout") {
        string += "\n--------------------\n" +
          "Sending packet on interface " + result.interface + " timed out!";
      }
    }

    string += "\n=============================";

    return string;
  } else {
    let string = prefix;

    for (const result of results) {
      if (result.status === "rejected") {
        string += "\n- Failed to send packet on interface " + result.interface + ": " + result.reason.message;
      } else if (result.status === "timeout") {
        string += "\n- Sending packet on interface " + result.interface + " timed out!";
      }
    }

    return string;
  }
}

/**
 * Settles with the result of a send, or with a timeout result once the send has taken longer than {@link MDNSServer.SEND_TIMEOUT}.
 * The timer is stopped as soon as the send settles, and it never holds the event loop open, so a send leaves no timer behind.
 *
 * @param send - The pending send.
 * @param name - The name of the socket the packet is sent on, reported with a timeout.
 */
export function withSendTimeout(send: Promise<TimedSendResult>, name: InterfaceName): Promise<TimedSendResult> {
  let timer: NodeJS.Timeout | undefined = undefined;

  const timeout = new Promise<SendTimeoutResult>(resolve => {
    timer = setTimeout(() => resolve({ status: "timeout", interface: name }), MDNSServer.SEND_TIMEOUT);
    timer.unref();
  });

  return Promise.race([ send, timeout ]).finally(() => clearTimeout(timer));
}

/**
 * Defines the options passed to the underlying mdns server.
 */
export interface MDNSServerOptions {
  /**
   * If specified, the mdns server will only listen on the specified interfaces (allowlist).
   * It can be supplied as a string (representing a single interface) or as an array of strings
   * to define multiple interfaces.
   * The interface can be defined by specifying the interface name (like 'en0') or
   * by specifying an ip address.
   */
  interface?: string | string[];
  /**
   * If specified, the mdns server will not include any IPv6 (AAAA) address records.
   * This option does not affect advertising on IPv6. Defaults to false.
   */
  disableIpv6?: boolean;
  /**
   * Do not advertise on IPv6-only networks. Defaults to false.
   */
  excludeIpv6Only?: boolean;
  /**
   * If specified, the mDNS server will advertise on IPv4.
   * Defaults to true.
   */
  advertiseIpv4?: boolean;
  /**
   * If set to true, the mDNS server will advertise on IPv6.
   * Defaults to false — IPv6 advertising is opt-in.
   */
  advertiseIpv6?: boolean;
}

export interface PacketHandler {

  handleQuery(packet: DNSPacket, rinfo: EndpointInfo): void;

  handleResponse(packet: DNSPacket, rinfo: EndpointInfo): void;

}

/**
 * This class can be used to create a mdns server to send and receive mdns packets on the local network.
 *
 * It binds one udp4 socket for every interface that holds an IPv4 address, and one udp6 socket for every interface that holds a link-local IPv6
 * address when {@link MDNSServerOptions.advertiseIpv6} is set. An IPv6 socket goes by the interface's name with "/6" appended.
 */
export class MDNSServer {

  public static readonly DEFAULT_IP4_HEADER = 20;
  public static readonly DEFAULT_IP6_HEADER = 40;
  public static readonly UDP_HEADER = 8;

  public static readonly MDNS_PORT = 5353;
  public static readonly MDNS_TTL = 255;
  public static readonly MULTICAST_IPV4 = "224.0.0.251";
  public static readonly MULTICAST_IPV6 = "FF02::FB";

  public static readonly SEND_TIMEOUT = 200; // milliseconds
  // Sent packets are tracked to suppress multicast loopback. Entries older than this
  // are pruned: loopback normally completes in <1ms, so 5s gives ample headroom while
  // preventing unbounded growth when packets never loop back (observed on some Linux
  // setups and busy mDNS networks).
  public static readonly SENT_PACKETS_TTL = 5000; // milliseconds

  private readonly handler: PacketHandler;
  private readonly networkManager: NetworkManager;

  private readonly sockets: Map<InterfaceName, Socket> = new Map();
  // Per-interface map of packet-hash -> array of send timestamps. An array (not a single
  // timestamp) is required so that duplicate packets sent in quick succession each have a
  // corresponding loopback suppression — matching the original array-based semantics.
  private readonly sentPackets: Map<InterfaceName, Map<string, number[]>> = new Map();
  private sentPacketsCleanupTimer: NodeJS.Timeout | undefined;

  // RFC 6762 15.1. If we are not the first responder bound to 5353 we can't receive unicast responses
  // thus the QU flag must not be used in queries. Responders are only affected when sending probe queries.
  // Probe queries should be sent with QU set, though can't be sent with QU when we can't receive unicast responses.
  private suppressUnicastResponseFlag = false;

  private bound = false;
  private closed = false;

  private advertiseFamilies: Array<IPFamily> = [];

  constructor(handler: PacketHandler, options?: MDNSServerOptions) {
    assert(handler, "handler cannot be undefined");
    this.handler = handler;

    this.networkManager = new NetworkManager({
      interface: options && options.interface,
      excludeIpv6: options && options.disableIpv6,
      excludeIpv6Only: options && options.excludeIpv6Only,
    });

    if (!(options && options.advertiseIpv4 === false)) {
      // IPv4 advertisements default to on
      this.advertiseFamilies.push(IPFamily.IPv4);
    }
    if (options && options.advertiseIpv6) {
      // IPv6 advertisements default to off
      this.advertiseFamilies.push(IPFamily.IPv6);
    }

    this.networkManager.on(NetworkManagerEvent.NETWORK_UPDATE, this.handleUpdatedNetworkInterfaces.bind(this));
  }

  public getNetworkManager(): NetworkManager {
    return this.networkManager;
  }

  public getBoundInterfaceNames(): IterableIterator<InterfaceName> {
    return this.sockets.keys();
  }

  public async bind(): Promise<void> {
    if (this.closed) {
      throw new Error("Cannot rebind closed server!");
    }

    // RFC 6762 15.1. suggest that we probe if we are not the only socket.
    // though as ciao will probably always be installed besides an existing mdns responder, we just assume that without probing
    // As it only affects probe queries, impact isn't that big.
    this.suppressUnicastResponseFlag = true;

    // wait for the first network interfaces to be discovered
    await this.networkManager.waitForInit();

    // shutdown() may have run while we were waiting. It only closes the sockets it can see,
    // so any socket opened from here on would stay open and keep the process alive (#27).
    if (this.closed) {
      return;
    }

    const promises: Promise<void>[] = [];

    const interfaces = Array.from(this.networkManager.getInterfaceMap().values());

    // Linux delivers direct unicast (RFC 6762 §5.5) to the last matching wildcard
    // socket. If loopback binds last, its source filter discards LAN questions.
    // Only prefer a LAN when there is exactly one IPv4 interface to choose.
    const lan = interfaces.filter(iface => iface.ipv4 && !iface.loopback);
    const loopback = os.platform() === "linux" && lan.length === 1 && this.advertiseFamilies.includes(IPFamily.IPv4)
      ? interfaces.find(iface => iface.ipv4 && iface.loopback)
      : undefined;
    if (loopback) {
      await this.bindInterface(loopback.name, IPFamily.IPv4);
      const socket = this.sockets.get(loopback.name);
      if (socket) {
        promises.push(this.bindLocalUnicast(socket, loopback));
      }
    }

    for (const iface of interfaces) {
      for (const family of this.advertiseFamilies) {
        if (iface === loopback && family === IPFamily.IPv4) {
          continue;
        }
        promises.push(this.bindInterface(iface.name, family));
      }
    }

    return Promise.all(promises).then(() => {
      // shutdown() may have run while the sockets were binding, and a closed server is never bound.
      this.bound = !this.closed;
      // map void[] to void
    });
  }

  // Keep direct localhost questions off the LAN wildcard socket. An
  // address-specific bind wins over a wildcard without joining multicast.
  private bindLocalUnicast(owner: Socket, iface: NetworkInterface): Promise<void> {
    return new Promise(resolve => {
      const receiver = this.createDgramSocket(iface.name, true, "udp4");
      const close = (): void => {
        receiver.removeListener("error", close);
        owner.removeListener("close", close);
        receiver.close();
        resolve();
      };
      owner.once("close", close);
      receiver.once("error", close);
      receiver.bind(MDNSServer.MDNS_PORT, iface.ipv4!, () => {
        receiver.removeListener("error", close);
        resolve();
      });
    });
  }

  public shutdown(): void {
    this.networkManager.shutdown();

    for (const socket of this.sockets.values()) {
      socket.close();
    }

    if (this.sentPacketsCleanupTimer !== undefined) {
      clearTimeout(this.sentPacketsCleanupTimer);
      this.sentPacketsCleanupTimer = undefined;
    }

    this.bound = false;
    this.closed = true;

    this.sockets.clear();
    this.sentPackets.clear();
  }

  public sendQueryBroadcast(query: DNSQueryDefinition | DNSProbeQueryDefinition, service: CiaoService): Promise<TimedSendResult[]> {
    const packets = DNSPacket.createDNSQueryPackets(query);
    if (packets.length > 1) {
      debug("Query broadcast is split into %d packets!", packets.length);
    }

    const promises: Promise<TimedSendResult[]>[] = [];
    for (const packet of packets) {
      promises.push(this.sendOnAllNetworksForService(packet, service));
    }

    return Promise.all(promises).then((values: TimedSendResult[][]) => {
      const results: TimedSendResult[] = [];

      for (const value of values) {
        // Array.concat returns a new array without mutating; use push so per-packet
        // results are actually accumulated. The previous form silently produced an
        // empty array, hiding socket failures from probe/query failure-ratio checks.
        results.push(...value);
      }

      return results;
    });
  }

  public sendResponseBroadcast(response: DNSResponseDefinition, service: CiaoService): Promise<TimedSendResult[]> {
    const packet = DNSPacket.createDNSResponsePacketsFromRRSet(response);
    return this.sendOnAllNetworksForService(packet, service);
  }

  public sendResponse(response: DNSPacket, endpoint: EndpointInfo, callback?: SendCallback): void;
  public sendResponse(response: DNSPacket, interfaceName: InterfaceName, callback?: SendCallback): void;
  public sendResponse(response: DNSPacket, endpointOrInterface: EndpointInfo | InterfaceName, callback?: SendCallback): void {
    if (this.closed) {
      // silently drop responses during shutdown
      if (callback) {
        callback();
      }
      return;
    }

    this.send(response, endpointOrInterface).then(result => {
      if (result.status === "rejected") {
        if (callback) {
          callback(new Error("Encountered socket error on " + result.interface + ": " + result.reason.message));
        } else {
          MDNSServer.logSocketError(result.interface, result.reason);
        }
      } else if (callback) {
        callback();
      }
    });
  }

  private sendOnAllNetworksForService(packet: DNSPacket, service: CiaoService): Promise<TimedSendResult[]> {
    if (this.closed) {
      return Promise.resolve([]); // silently drop broadcasts during shutdown
    }

    this.checkUnicastResponseFlag(packet);

    const message = packet.encode();
    this.assertBeforeSend(message, IPFamily.IPv4);

    const promises: Promise<TimedSendResult>[] = [];
    for (const [name, socket] of this.sockets) {
      if (!service.advertisesOnInterface(name)) {
        // I don't like the fact that we put the check inside the MDNSServer, as it should be independent of the above layer.
        // Though I think this is currently the easiest approach.
        continue;
      }

      const isIPv6 = name.endsWith("/6");

      const send = this.sendOnSocket(socket, name, message, MDNSServer.MDNS_PORT, isIPv6 ? MDNSServer.MULTICAST_IPV6 : MDNSServer.MULTICAST_IPV4);

      promises.push(withSendTimeout(send, name));
    }

    return Promise.all(promises);
  }

  public send(packet: DNSPacket, endpointOrInterface: EndpointInfo | InterfaceName): Promise<SendResult> {
    if (this.closed) {
      const name = typeof endpointOrInterface === "string" ? endpointOrInterface : endpointOrInterface.interface;
      return Promise.resolve({ status: "rejected", interface: name, reason: new Error("Server is closed") });
    }

    this.checkUnicastResponseFlag(packet);

    const message = packet.encode();

    let address: string;
    let port: number;
    let name: string;

    let isIPv6;

    if (typeof endpointOrInterface === "string") { // its a network interface name
      isIPv6 = endpointOrInterface.endsWith("/6");
      address = isIPv6 ? MDNSServer.MULTICAST_IPV6 : MDNSServer.MULTICAST_IPV4;
      port = MDNSServer.MDNS_PORT;
      name = endpointOrInterface;
    } else {
      isIPv6 = endpointOrInterface.interface.endsWith("/6");
      address = endpointOrInterface.address;
      port = endpointOrInterface.port;
      name = endpointOrInterface.interface;
    }

    this.assertBeforeSend(message, isIPv6 ? IPFamily.IPv6 : IPFamily.IPv4);

    const socket = this.sockets.get(name);
    if (!socket) {
      throw new InterfaceNotFoundError(`Could not find socket for given network interface '${name}'`);
    }

    return this.sendOnSocket(socket, name, message, port, address);
  }

  /**
   * Sends one message on one socket and settles with the outcome. The returned promise never rejects: the socket reports a failed send to its callback but
   * throws for a destination it refuses, port zero among them, and for a socket that is closed, and both arrive here as a rejected result carrying the reason.
   * Whoever waits on a send therefore reads one answer and needs no rejection handler of its own.
   *
   * @param socket - The socket to send on.
   * @param name - The name the socket is held under, reported with the result.
   * @param message - The encoded packet.
   * @param port - The destination port.
   * @param address - The destination address.
   */
  private sendOnSocket(socket: Socket, name: InterfaceName, message: Buffer, port: number, address: string): Promise<SendResult> {
    return new Promise(resolve => {
      const reject = (reason: Error): void => resolve({ status: "rejected", interface: name, reason: reason });

      try {
        socket.send(message, port, address, error => {
          if (error && !MDNSServer.isSilencedSocketError(error)) {
            reject(error);
            return;
          }

          // Only a packet that went out can loop back to us, so a silenced error records none.
          if (!error) {
            this.maintainSentPacketsInterface(name, message);
          }

          resolve({ status: "fulfilled", interface: name });
        });
      } catch (error) {
        reject(toError(error));
      }
    });
  }

  private checkUnicastResponseFlag(packet: DNSPacket): void {
    if (this.suppressUnicastResponseFlag && packet.type === PacketType.QUERY) {
      packet.questions.forEach(record => record.unicastResponseFlag = false);
    }
  }

  private assertBeforeSend(message: Buffer, family: IPFamily): void {
    assert(this.bound, "Cannot send packets before server is not bound!");

    const ipHeaderSize = family === IPFamily.IPv4? MDNSServer.DEFAULT_IP4_HEADER: MDNSServer.DEFAULT_IP6_HEADER;

    // RFC 6762 17.
    assert(ipHeaderSize + MDNSServer.UDP_HEADER + message.length <= 9000,
      "DNS cannot exceed the size of 9000 bytes even with IP Fragmentation!");
  }

  private maintainSentPacketsInterface(name: InterfaceName, packet: Buffer): void {
    const hash = MDNSServer.hashPacket(packet);
    let packets = this.sentPackets.get(name);
    if (!packets) {
      packets = new Map<string, number[]>();
      this.sentPackets.set(name, packets);
    }

    const timestamps = packets.get(hash);
    if (timestamps) {
      timestamps.push(Date.now());
    } else {
      packets.set(hash, [Date.now()]);
    }

    this.scheduleSentPacketsCleanup();
  }

  private checkIfPacketWasPreviouslySentFromUs(name: InterfaceName, packet: Buffer): boolean {
    const packets = this.sentPackets.get(name);
    if (!packets) {
      return false;
    }

    const hash = MDNSServer.hashPacket(packet);
    const timestamps = packets.get(hash);
    if (timestamps && timestamps.length > 0) {
      timestamps.shift(); // remove exactly one entry, preserving duplicate-packet semantics
      if (timestamps.length === 0) {
        packets.delete(hash);
      }
      return true;
    }

    return false;
  }

  /**
   * Schedules a one-shot cleanup pass that prunes {@link sentPackets} entries older than
   * {@link SENT_PACKETS_TTL}. Reschedules itself while entries remain. Does nothing if a
   * pass is already scheduled or the server is closed.
   *
   * Opportunistic pruning on receive would not suffice: on setups where some packets
   * never loop back (RFC 6762 doesn't guarantee loopback delivery over UDP), the map
   * would otherwise grow without bound on quiet or outbound-heavy interfaces.
   */
  private scheduleSentPacketsCleanup(): void {
    if (this.sentPacketsCleanupTimer !== undefined || this.closed) {
      return;
    }

    this.sentPacketsCleanupTimer = setTimeout(() => {
      this.sentPacketsCleanupTimer = undefined;

      const cutoff = Date.now() - MDNSServer.SENT_PACKETS_TTL;
      let remaining = 0;

      for (const packets of this.sentPackets.values()) {
        for (const [hash, timestamps] of packets) {
          while (timestamps.length > 0 && timestamps[0] <= cutoff) {
            timestamps.shift();
          }
          if (timestamps.length === 0) {
            packets.delete(hash);
          } else {
            remaining += timestamps.length;
          }
        }
      }

      if (remaining > 0) {
        this.scheduleSentPacketsCleanup();
      }
    }, MDNSServer.SENT_PACKETS_TTL);

    // Don't let the cleanup timer hold the event loop open on otherwise-idle processes.
    this.sentPacketsCleanupTimer.unref?.();
  }

  private static hashPacket(packet: Buffer): string {
    // md5 over raw bytes: non-cryptographic use (loopback dedup only), operates on the
    // buffer directly (no lossy UTF-8 conversion), and ~2-3x faster than sha256 for the
    // small DNS packets we handle in this hot path.
    return createHash("md5").update(packet).digest("base64");
  }

  private createDgramSocket(name: InterfaceName, reuseAddr = false, type: "udp4" | "udp6" = "udp4"): Socket {
    const socket = dgram.createSocket({
      type: type,
      reuseAddr: reuseAddr,
    });

    socket.on("message", (data: Buffer, rinfo: AddressInfo) => this.handleMessage(name, data, rinfo, type === "udp6" ? IPFamily.IPv6 : IPFamily.IPv4));
    socket.on("error", error => {
      if (!MDNSServer.isSilencedSocketError(error)) {
        MDNSServer.logSocketError(name, error);
      }
    });

    return socket;
  }

  private bindSocket(socket: Socket, networkInterface: NetworkInterface, family: IPFamily): Promise<void> {
    return new Promise((resolve, reject) => {
      // A socket whose bind fails is never registered, so neither closeSocket nor shutdown would ever close it, and the failure closes it here before rejecting.
      const errorHandler = (error: Error): void => {
        try {
          socket.close();
        } catch (error) {
          // Ignore
        }
        reject(new Error("Failed to bind on interface " + networkInterface.name + ": " + error.message));
      };
      const isIPv6 = family === IPFamily.IPv6;
      const socketName = isIPv6 ? networkInterface.name + "/6" : networkInterface.name;

      socket.once("error", errorHandler);

      // By the time a socket's close arrives its name may belong to another socket: the one already registered when this socket was refused at bind
      // completion, or one registered after this socket was closed. So a close forgets the name only while the name still maps to this socket.
      socket.on("close", () => {
        if (this.sockets.get(socketName) === socket) {
          this.sockets.delete(socketName);
        }
      });

      socket.bind(MDNSServer.MDNS_PORT, () => {
        socket.removeListener("error", errorHandler);

        if (this.closed) {
          // shutdown() ran while this socket was binding, and it isn't in this.sockets yet,
          // so nothing else would ever close it (#27)
          try {
            socket.close();
          } catch (error) {
            // Ignore
          }
          resolve();
          return;
        }

        const interfaceAddress = isIPv6 ? networkInterface.ipv6 : networkInterface.ipv4;

        /* This is the one place a socket is registered, so the rule that a family's socket exists only while its interface holds that family's address is
         * held here. A network change can arrive while the socket binds and remove the interface, or take or change the address the bind started for. That
         * change finds no socket to close or move, so where an address remains it binds a fresh socket of its own. The socket is therefore registered only
         * when the interface's current record holds the very address it is about to join and no socket holds its name yet, and is closed otherwise. A bind
         * started without an address of its family is closed whatever the current record holds: here when the record has gained one, and by the branch below
         * when it has not.
         */
        const currentInterface = this.networkManager.getInterface(networkInterface.name);
        const currentAddress = isIPv6 ? currentInterface?.ipv6 : currentInterface?.ipv4;

        if (currentAddress !== interfaceAddress || this.sockets.has(socketName)) {
          debug("Closing the %s socket that finished binding on %s, as the interface's current address differs from the one the socket was bound for or its " +
            "name is taken: %o", family, networkInterface.name, { boundAddress: interfaceAddress, currentAddress: currentAddress });
          try {
            socket.close();
          } catch (error) {
            // Ignore
          }
          resolve();
          return;
        }

        // A host can refuse a receive buffer this large. The buffer only keeps a burst of packets from being dropped, so the socket goes on with the size it has.
        try {
          socket.setRecvBufferSize(800*1024); // setting max recv buffer size to 800KiB (Pi will max out at 352KiB)
        } catch (error) {
          debug("Failed to set the receive buffer size of the %s socket on %s: %s", family, networkInterface.name, errorMessage(error));
        }

        const multicastAddress = isIPv6 ? MDNSServer.MULTICAST_IPV6 : MDNSServer.MULTICAST_IPV4;

        if (!interfaceAddress) {
          // There isn't necessarily an IPv4 and IPv6 address assigned to every interface even on dual-stack systems.
          // Because that is normal rather than a fault, it goes to debug: this fires once per interface per family
          // at bind time, and again on every network change, so on a dual-stack host with several adapters it would
          // otherwise print on a perfectly healthy default start - which is exactly what a quiet-console consumer
          // cannot have (#72).
          debug("Warning: no " + (isIPv6 ? "IPv6" : "IPv4") + " address available on " + networkInterface.name);
          try {
            socket.close();
          } catch (error) {
            // Ignore
          }
          resolve();
          return;
        }

        try {
          // an IPv6 membership is joined on the interface the zone names; the link-local address alone
          // carries no scope, so the kernel would pick the default multicast interface, or refuse (EADDRNOTAVAIL)
          socket.addMembership(multicastAddress, isIPv6 ? interfaceAddress + "%" + networkInterface.name : interfaceAddress!);

          socket.setMulticastInterface(isIPv6 ? interfaceAddress + "%" + networkInterface.name : interfaceAddress!);

          socket.setMulticastTTL(MDNSServer.MDNS_TTL); // outgoing multicast datagrams
          socket.setTTL(MDNSServer.MDNS_TTL); // outgoing unicast datagrams

          socket.setMulticastLoopback(true); // We can't disable multicast loopback, as otherwise queriers on the same host won't receive our packets

          this.sockets.set(socketName, socket);
          resolve();
        } catch (error) {
          try {
            socket.close();
          } catch (closeError) {
            debug("Error while closing socket which failed to bind. Error may be expected: " + errorMessage(closeError));
          }
          reject(new Error("Error binding socket on " + networkInterface.name + ": " + errorStack(error)));
        }
      });
    });
  }

  private handleMessage(name: InterfaceName, buffer: Buffer, rinfo: AddressInfo, family: IPFamily): void {
    if (!this.bound) {
      return;
    }

    // Source port zero is how a UDP sender says it has no port to reply to (RFC 768), so no answer can reach it. Where packets can go is decided here, so such
    // a datagram ends here, before it costs a decode, and the handler is only ever given an endpoint it can answer.
    if (rinfo.port === 0) {
      return;
    }

    const networkInterface = this.networkManager.getInterface(name);
    if (!networkInterface) {
      debug("Received packet on non existing network interface: %s!", name);
      return;
    }
    // a sent packet is kept under the name of the socket it went out on, "<name>/6" for an IPv6 one
    const socketName = family === IPFamily.IPv6 ? networkInterface.name + "/6" : networkInterface.name;
    if (this.checkIfPacketWasPreviouslySentFromUs(socketName, buffer)) {
      // multicastLoopback is enabled for every interface, meaning we would receive our own response
      // packets here. Thus, we silence them. We can't disable multicast loopback, as otherwise
      // queriers on the same host won't receive our packets
      return;
    }

    // We have the following problem on linux based platforms:
    // When setting up a socket like above (binding on 0.0.0.0:5353) and then adding membership for 224.0.0.251 for
    // A CERTAIN! interface, we will nonetheless receive packets from ALL other interfaces even the loopback interfaces.
    // This is not the case on platforms like e.g. macOS. There stuff is properly filtered, and we only receive packets
    // for the given interface we specified in our membership.
    // This has the problem, that when receiving packets from other interfaces, that we leak addresses which don't
    // exist on the given interface. We can't do much about it, as in typically multiple subnet networks, it is valid
    // that we receive a packet from an ip address which doesn't belong into the subnet of our given interface.
    // What we can do at least, is the following two things:
    // * if we are listening on the loopback interface, we filter out any traffic which doesn't belong to the loopback interface
    // * if we receive a packet from the loopback interface, we filter those out as well.
    // With that we at least ensure that the loopback address is never sent out to the network.
    // This is what we do below:

    const isIPv6 = family === IPFamily.IPv6;

    if (isIPv6) {
      if (networkInterface.loopback !== rinfo.address.includes("%lo")) {
        debug(
          "Received packet on a %s interface (%s) which is coming from a %s interface (%s)",
          networkInterface.loopback ? "loopback" : "non-loopback",
          name,
          rinfo.address.includes("%lo") ? "loopback" : "non-loopback",
          rinfo.address,
        );
        // return;
      }
    } else {
      // bindSocket registers an IPv4 socket only when its interface holds the address it joins, and a change that takes the address closes it, so the netmask
      // is present.
      const ip4Netaddress = getNetAddress(rinfo.address, networkInterface.ip4Netmask!);
      if (networkInterface.loopback) {
        if (ip4Netaddress !== networkInterface.ipv4Netaddress) {
          return;
        }
      } else if (this.networkManager.isLoopbackNetaddressV4(ip4Netaddress)) {
        debug("Received packet on interface '%s' which is not coming from the same subnet: %o", name,
          {address: rinfo.address, netaddress: ip4Netaddress, interface: networkInterface.ipv4});
        return;
      }
    }

    let packet: DNSPacket;
    try {
      packet = DNSPacket.decode(rinfo, buffer);
    } catch (error) {
      debug("Received a malformed packet from %o on interface %s. This might or might not be a problem. " +
        "Here is the received packet for debugging purposes '%s'. " +
        "Packet decoding failed with %s", rinfo, name, buffer.toString("base64"), errorStack(error));
      return;
    }

    if (packet.opcode !== OpCode.QUERY) {
      // RFC 6762 18.3 we MUST ignore messages with opcodes other than zero (QUERY)
      return;
    }

    if (packet.rcode !== RCode.NoError) {
      // RFC 6762 18.3 we MUST ignore messages with response code other than zero (NoError)
      return;
    }

    const endpoint: EndpointInfo = {
      address: rinfo.address,
      port: rinfo.port,
      interface: name + (isIPv6 ? "/6" : ""),
    };

    if (packet.type === PacketType.QUERY) {
      try {
        this.handler.handleQuery(packet, endpoint);
      } catch (error) {
        console.warn("Error occurred handling incoming (on " + name + ") dns query packet: " + errorStack(error));
      }
    } else if (packet.type === PacketType.RESPONSE) {
      if (rinfo.port !== MDNSServer.MDNS_PORT) {
        // RFC 6762 6.  Multicast DNS implementations MUST silently ignore any Multicast DNS responses
        //    they receive where the source UDP port is not 5353.
        return;
      }

      try {
        this.handler.handleResponse(packet, endpoint);
      } catch (error) {
        console.warn("Error occurred handling incoming (on " + name + ") dns response packet: " + errorStack(error));
      }
    }
  }

  private static isSilencedSocketError(error: Error): boolean {
    // silence those errors
    // they happen when the host is not reachable (EADDRNOTAVAIL for 224.0.0.251 or EHOSTDOWN for any unicast traffic)
    // caused by yet undetected network changes.
    // as we listen to 0.0.0.0 and the socket stays valid, this is not a problem
    const silenced = error.message.includes("EADDRNOTAVAIL") || error.message.includes("EHOSTDOWN")
      || error.message.includes("ENETUNREACH") || error.message.includes("EHOSTUNREACH")
      || error.message.includes("EPERM") || error.message.includes("EINVAL");
    if (silenced) {
      debug ("Silenced and ignored error (This is/should not be a problem, this message is only for informational purposes): " + error.message);
    }
    return silenced;
  }

  private static logSocketError(name: InterfaceName, error: Error): void {
    console.warn(`Encountered MDNS socket error on socket '${name}' : ${error.stack}`);
    return;
  }

  private handleUpdatedNetworkInterfaces(networkUpdate: NetworkUpdate): void {
    if (networkUpdate.removed) {
      for (const networkInterface of networkUpdate.removed) {
        this.closeSocket(networkInterface.name);
        this.closeSocket(networkInterface.name + "/6");
      }
    }

    if (networkUpdate.changes) {
      for (const change of networkUpdate.changes) {
        this.handleAddressChange(change.name, IPFamily.IPv4, change.outdatedIpv4, change.updatedIpv4);
        this.handleAddressChange(change.name, IPFamily.IPv6, change.outdatedIpv6, change.updatedIpv6);
      }
    }

    if (networkUpdate.added) {
      for (const networkInterface of networkUpdate.added) {
        for (const family of this.advertiseFamilies) {
          void this.bindInterface(networkInterface.name, family);
        }
      }
    }
  }

  /**
   * Keeps one address family's socket in step with an interface change, by the rule that a family's socket exists only while its interface holds an address
   * of that family, and an advertised family binds one when it gains an address. A family whose address went has its socket closed, a family that holds an
   * address and has no socket binds one, and a kept socket moves its membership and multicast interface to the new address. A change record carries a
   * family's addresses only when they changed, so a family with neither is left alone.
   */
  private handleAddressChange(name: InterfaceName, family: IPFamily, outdatedAddress?: IPAddress, updatedAddress?: IPAddress): void {
    if (!outdatedAddress && !updatedAddress) {
      return;
    }

    const isIPv6 = family === IPFamily.IPv6;
    const socketName = isIPv6 ? name + "/6" : name;

    if (!updatedAddress) {
      debug("Interface %s has lost its %s address %s. Closing that family's socket, if one is open.", name, family, outdatedAddress);
      this.closeSocket(socketName);
      return;
    }

    const socket = this.sockets.get(socketName);
    if (!socket) {
      debug("Interface %s holds the %s address %s and no socket for that family. Binding one, if the family is advertised.", name, family, updatedAddress);
      void this.bindInterface(name, family);
      return;
    }

    // As in bindSocket, an IPv6 membership and multicast interface name the interface by its zone, and an IPv4 one by the address alone.
    const membershipAddress = (address: IPAddress): string => isIPv6 ? address + "%" + name : address;
    const multicastAddress = isIPv6 ? MDNSServer.MULTICAST_IPV6 : MDNSServer.MULTICAST_IPV4;

    const attemptStep = (step: string, run: () => void): void => {
      try {
        run();
      } catch (error) {
        debug("Error %s for the %s socket on %s: %s", step, family, name, errorMessage(error));
      }
    };

    /* Each step of the move is attempted on its own, so a step that fails leaves the rest to run. The membership governs what the socket receives and the
     * multicast interface governs where it sends: they are independent kernel settings, so a failed join must not keep outgoing traffic on the outdated
     * address. A socket exists only while its family holds an address, so a kept socket always has an outdated address to leave.
     */
    attemptStep("dropping the outdated membership", () => socket.dropMembership(multicastAddress, membershipAddress(outdatedAddress!)));
    attemptStep("adding the updated membership", () => socket.addMembership(multicastAddress, membershipAddress(updatedAddress)));
    attemptStep("setting the multicast interface", () => socket.setMulticastInterface(membershipAddress(updatedAddress)));
  }

  /**
   * Closes the socket held under a socket name, the interface's name for IPv4 and that name with "/6" appended for IPv6, and forgets the name in the
   * socket map and the sent-packet record. A name with no socket is only forgotten.
   */
  private closeSocket(socketName: InterfaceName): void {
    const socket = this.sockets.get(socketName);
    this.sockets.delete(socketName);
    this.sentPackets.delete(socketName);
    if (socket) {
      socket.close();
    }
  }

  /**
   * Opens and binds the socket for one address family of an interface the server is not yet bound on.
   * Does nothing when that family is not advertised, or the interface is no longer known.
   * The returned promise never rejects: it resolves once the bind has completed or failed, and a failed bind is logged here.
   */
  private async bindInterface(name: InterfaceName, family: IPFamily): Promise<void> {
    if (this.closed || !this.advertiseFamilies.includes(family)) {
      return;
    }
    const networkInterface = this.networkManager.getInterface(name);
    if (!networkInterface) {
      return;
    }

    const socket = this.createDgramSocket(networkInterface.name, true, family === IPFamily.IPv6 ? "udp6" : "udp4");
    try {
      await this.bindSocket(socket, networkInterface, family);
    } catch (reason) {
      // A failed bind is not retried on its own; the family binds again when its address next changes and an address of that family remains.
      console.log("Could not bind detected network interface: " + errorStack(reason));
    }
  }

}
