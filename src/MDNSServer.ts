import assert from "assert";
import { createHash } from "crypto";
import createDebug from "debug";
import type { Socket } from "dgram";
import dgram from "dgram";
import type { AddressInfo } from "net";
import type { CiaoService } from "./CiaoService.ts";
import type {
  DNSProbeQueryDefinition,
  DNSQueryDefinition,
} from "./coder/DNSPacket.ts";
import { OpCode, PacketType, RCode } from "./coder/dns-constants.ts";
import { DNSPacket } from "./coder/DNSPacket.ts";
import type {
  InterfaceChange,
  InterfaceName,
  IPAddress,
  NetworkInterface,
  NetworkUpdate,
} from "./NetworkManager.ts";
import {
  IPFamily,
  NetworkManager,
  NetworkManagerEvent,
  socketsHearOtherInterfaces,
  zoneNaming,
} from "./NetworkManager.ts";
import { ERR_INTERFACE_NOT_FOUND, errorMessage, errorStack, InterfaceNotFoundError, toError } from "./util/errors.ts";

const debug = createDebug("ciao:MDNSServer");

export interface EndpointInfo {
  address: string;
  port: number;
  interface: string;
  /**
   * Whether the packet is known to have been sent to this host alone and not to the group. A receiver alone knows it, and there are those on Linux only. What any other
   * socket hears reads as sent to the group.
   */
  direct?: boolean;
}

interface SendFulfilledResult {
  status: "fulfilled",
  interface: InterfaceName,
}

export interface SendRejectedResult {
  status: "rejected",
  interface: InterfaceName,
  reason: Error,
}

interface SendTimeoutResult {
  status: "timeout",
  interface: InterfaceName,
}

export type SendResult = SendFulfilledResult | SendRejectedResult;
export type TimedSendResult = SendFulfilledResult | SendRejectedResult | SendTimeoutResult;

/**
 * Whether the console is to hear of a send that failed. The errors that a network which is away gives are no fault to report, and the server itself tells of a
 * socket that is not open. A send that timed out, or met any other error, is a fault.
 */
export function isFaultToReport(result: TimedSendResult): boolean {
  return result.status === "timeout" || (result.status === "rejected" && !MDNSServer.isSilencedSocketError(result.reason));
}

export function SendResultFormatError(results: SendResult[] | TimedSendResult[], prefix: string): string {
  let failedCount = 0;
  for (const result of results) {
    if (result.status !== "fulfilled") {
      failedCount++;
    }
  }

  let string = prefix + (failedCount < results.length ? ` (${failedCount}/${results.length}):` : ":");

  for (const result of results) {
    if (result.status === "rejected") {
      string += "\n- Failed to send packet on interface " + result.interface + ": " + result.reason.message;
    } else if (result.status === "timeout") {
      string += "\n- Sending packet on interface " + result.interface + " timed out!";
    }
  }

  return string;
}

/**
 * The error of a broadcast that reached no network (see {@link MDNSServer.reachedNetwork}). Its message says what each interface gave, and its cause holds the results.
 *
 * @param what - What was broadcast, as the subject of the message.
 * @param results - The outcome of each send, none when there was nothing to send on.
 */
export function broadcastFailure(what: string, results: TimedSendResult[]): Error {
  return new Error(results.length > 0
    ? SendResultFormatError(results, what + " reached no network")
    : what + " reached no network: there is no interface to send on yet, or none with an address that the service is restricted to.", { cause: results });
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
   * The network interfaces the mdns server uses, one as a string or several as an array of strings. The loopback interface is used beside whatever is given.
   *
   * An entry is the name of an interface (like 'en0') or an ip address, which stands for the interface that is found to hold it first, wherever the address
   * goes later. Either may be one the host does not have yet. It is then looked for while the server runs, and nothing is advertised there until it is found.
   *
   * Where none is named, ciao uses on Linux every interface that holds an address it can use, and elsewhere every such interface on which the host knows an IPv4
   * neighbor. Where the host tells of none, it uses every interface that holds an IPv4 address or an IPv6 one beyond the link. An empty array is read the same way, and
   * so is an unspecified address ('0.0.0.0' or '::') with no other entry beside it.
   */
  interface?: string | string[];
  /**
   * If set to true, no IPv6 address of the host is used: no AAAA record is advertised and no IPv6 socket is opened, whatever {@link advertiseIpv6} says.
   * Defaults to false.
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
   * Defaults to false, as IPv6 advertising is opt-in.
   */
  advertiseIpv6?: boolean;
}

/** An address of this host, with the interface it is on. */
export interface InterfaceAddress {
  address: IPAddress;
  interfaceName: InterfaceName;
}

/**
 * What the sockets of the server stand for that they did not when its handler was last told. An interface without a socket is not in it, as nothing can be sent there.
 */
export interface NetworkChange {
  /** The interfaces a socket was opened on: one that is new, one that was made again, and one whose socket could not be opened until now. */
  appeared: InterfaceName[];
  /** The addresses that came to an interface, in place of another or beside those it had. */
  gained: InterfaceAddress[];
  /** The addresses that went from an interface, one that another took the place of among them. */
  lost: InterfaceAddress[];
}

/** The layer above the server, which is handed what the server hears: the packets of other hosts, and what a change of this host's network came to. */
export interface PacketHandler {

  handleQuery(packet: DNSPacket, rinfo: EndpointInfo): void;

  handleResponse(packet: DNSPacket, rinfo: EndpointInfo): void;

  /** Called once the sockets have followed a change of the network, or one was opened late, so whatever is sent from here on leaves by them. */
  handleNetworkChange(change: NetworkChange): void;

}

/** A socket that an interface calls for: one that joins the group there, or a receiver, which hears what is sent directly to one address of the interface. */
interface WantedSocket {
  /** The address the socket joins the group on and sends from, or the one a receiver is bound to. */
  address: IPAddress;
  /** The name of the socket that answers what a receiver hears. Only a receiver has one. */
  beside?: InterfaceName;
  family: IPFamily;
  interfaceName: InterfaceName;
  /** What names the interface beside an IPv6 address. */
  zone: string;
}

/** A socket that is called for and could not be opened. */
interface FailedSocket {
  /** What the socket is, as a line on it says. */
  description: string;
  /** Whether the console was told of it. */
  reported: boolean;
}

/** A socket the server has opened. */
interface OpenSocket {
  /** The address the socket stands on, as {@link WantedSocket} has it. None while the socket still binds. */
  address?: IPAddress;
  beside?: InterfaceName;
  /** Whether the handler was told of the socket. A socket opened in the place of another is told of again. */
  handlerTold: boolean;
  interfaceName: InterfaceName;
  /** What fails each send that is under way, for when the socket closes first. Node drops the packet then and never calls back. */
  sends: Set<() => void>;
  /** Settles once the socket stands, or is closed. */
  settled: Promise<void>;
  socket: Socket;
}

// What the name of an interface's IPv6 socket has after the name of the interface. An IPv4 socket goes by the interface's name alone.
const IPV6_SOCKET_SUFFIX = "/6";

// The name of an interface's socket for one address family, which the handler is given with a packet and gives back to send one.
function socketNameOf(name: InterfaceName, family: IPFamily): InterfaceName {
  return family === IPFamily.IPv6 ? name + IPV6_SOCKET_SUFFIX : name;
}

// The address family of the socket that goes by a name.
function familyOf(socketName: InterfaceName): IPFamily {
  return socketName.endsWith(IPV6_SOCKET_SUFFIX) ? IPFamily.IPv6 : IPFamily.IPv4;
}

// The address a socket of the family joins the group on. An interface often has none of one family, on a healthy dual-stack host too, so nothing is said of it (#72).
function addressOf(networkInterface: NetworkInterface, family: IPFamily): IPAddress | undefined {
  return family === IPFamily.IPv6 ? networkInterface.ipv6 : networkInterface.ipv4;
}

/**
 * This class can be used to create a mdns server to send and receive mdns packets on the local network.
 *
 * It binds one udp4 socket for every interface that holds an IPv4 address, and one udp6 socket for every interface that holds a link-local IPv6
 * address when {@link MDNSServerOptions.advertiseIpv6} is set. An IPv6 socket goes by the interface's name with "/6" appended. On Linux receivers
 * stand beside them, a socket for each IPv4 address of the interface and one for its link-local IPv6 address, each of which hears what is sent directly to it.
 */
export class MDNSServer {

  public static readonly DEFAULT_IP4_HEADER = 20;
  public static readonly DEFAULT_IP6_HEADER = 40;
  public static readonly UDP_HEADER = 8;
  public static readonly DNS_HEADER = 12;
  /* The most octets a packet may take, "including IP and UDP headers" (RFC 6762 17). What the server sends is held to it with the headers, those of the address family it
   * goes out on. What the server hears is held to it without them. The section binds the sender, and one number for both families drops nothing that a sender which keeps
   * to it can make, while a datagram of the 65507 octets that UDP allows would cost its whole decode.
   */
  public static readonly LARGEST_PACKET = 9000;

  public static readonly MDNS_PORT = 5353;
  public static readonly MDNS_TTL = 255;
  public static readonly MULTICAST_IPV4 = "224.0.0.251";
  public static readonly MULTICAST_IPV6 = "FF02::FB";

  public static readonly SEND_TIMEOUT = 200; // milliseconds
  // How long a packet we sent is known for our own when it comes back. The kernel's copy is back within a millisecond, while one that a second interface on the
  // same network hears has been across that network, where an access point can hold it for a while. The span leaves room for that and bounds what is kept.
  public static readonly SENT_PACKETS_TTL = 5000; // milliseconds
  // How long a socket that could not be opened waits to be opened again. Each time it fails again the wait doubles, up to the longest.
  public static readonly RETRY_DELAY = 2000; // milliseconds
  public static readonly LONGEST_RETRY_DELAY = 60 * 1000; // milliseconds

  private readonly handler: PacketHandler;
  private readonly networkManager: NetworkManager;

  /* Every socket the server has open, from the moment it is opened, so whatever closes an interface or the server closes a socket that still binds as well. One
   * that joins the group goes by its interface's name for the family, and a receiver by the name of the socket it stands beside with its address after it.
   *
   * Only Linux has receivers. It hands a direct packet to one socket alone, the one bound last of those bound to every address, across every program on the host. A
   * socket bound to the address itself comes ahead of them all, so a direct question (RFC 6762 5.5) reaches us unless another program binds that address after we
   * did. A receiver joins no group and sends nothing. It hears everything sent directly to its address, the unicast answers another program here asked for among it
   * (RFC 6762 15.1). Such a program asks for a multicast answer the next time (RFC 6762 5.4), which every socket hears. On macOS the program that would lose its
   * first answers is the system's own responder, which every other program there finds devices through.
   */
  private readonly openSockets: Map<string, OpenSocket> = new Map();
  // Those of the open sockets that have joined the group, which are the ones a packet is sent on.
  private readonly sockets: Map<InterfaceName, OpenSocket> = new Map();
  // The sockets that are called for and could not be opened, by their names. While there are any, one timer runs that has them all opened again.
  private readonly failedSockets: Map<string, FailedSocket> = new Map();
  private retryDelay = MDNSServer.RETRY_DELAY;
  private retryTimer: NodeJS.Timeout | undefined;
  /* The packets we sent within the last SENT_PACKETS_TTL, by the hash of their bytes, each with the time it lapses. One record serves every socket and a match
   * uses nothing up, because how often a packet comes back, and on which socket, is the platform's to decide: Linux hands each socket on the port every copy, and
   * a host with two interfaces on one network hears on each what it sent on the other. A packet of another host with these very bytes carries our own records,
   * which RFC 6762 8.2 and 9 call no conflict, so taking it for ours loses nothing.
   */
  private readonly sentPackets: Map<string, number> = new Map();
  private sentPacketsCleanupTimer: NodeJS.Timeout | undefined;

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

  /**
   * The names of the sockets a service's packets go out on: those its interfaces call for, open or not. A send on one that is not open fails, so whoever broadcasts
   * for the service sees that an interface was left out.
   */
  public socketNamesFor(service: CiaoService): InterfaceName[] {
    // The server asks the service, which alone knows the interfaces and the addresses it is restricted to. A receiver is no socket to send on.
    return Array.from(this.wantedSockets()).filter(([ name, { beside } ]) => beside === undefined && service.advertisesOnInterface(name)).map(([name]) => name);
  }

  /**
   * Whether a broadcast reached a network. What goes out on the loopback nearly always leaves and is heard by this host alone, so it counts only where the loopback was
   * all there was to send on, as on a host without a network. A broadcast with nothing to send on reached nobody.
   *
   * @param results - The outcome of the send on each socket that {@link socketNamesFor} names.
   */
  public reachedNetwork(results: TimedSendResult[]): boolean {
    const loopbacks = new Set(Array.from(this.networkManager.getInterfaceMap().values()).filter(({ loopback }) => loopback)
      .flatMap(({ name }) => this.advertiseFamilies.map(family => socketNameOf(name, family))));
    const beyondThisHost = results.filter(({ interface: name }) => !loopbacks.has(name));

    return (beyondThisHost.length > 0 ? beyondThisHost : results).some(({ status }) => status === "fulfilled");
  }

  public async bind(): Promise<void> {
    if (this.closed) {
      throw new Error("Cannot rebind closed server!");
    }

    // wait for the first network interfaces to be discovered
    await this.networkManager.waitForInit();

    await this.followInterfaces();

    // shutdown() may have run while we were waiting, and a closed server is never bound.
    this.bound = !this.closed;
  }

  public shutdown(): void {
    this.networkManager.shutdown();

    for (const name of this.openSockets.keys()) {
      this.closeSocket(name);
    }

    this.startRetriesOver();

    if (this.sentPacketsCleanupTimer !== undefined) {
      clearTimeout(this.sentPacketsCleanupTimer);
      this.sentPacketsCleanupTimer = undefined;
    }

    this.bound = false;
    this.closed = true;

    this.failedSockets.clear();
    this.sentPackets.clear();
  }

  public sendQueryBroadcast(query: DNSQueryDefinition | DNSProbeQueryDefinition, service: CiaoService): Promise<TimedSendResult[]> {
    const packets = DNSPacket.createDNSQueryPackets(query);
    if (packets.length > 1) {
      debug("Query broadcast is split into %d packets!", packets.length);
    }

    return this.sendOnAllNetworksForService(packets, service);
  }

  public sendResponse(response: DNSPacket, endpointOrInterface: EndpointInfo | InterfaceName): void {
    // An answer that is still to go out during the shutdown is dropped, and nothing says so.
    if (this.closed) {
      return;
    }

    void this.send(response, endpointOrInterface).then(result => {
      if (result.status === "rejected" && isFaultToReport(result)) {
        MDNSServer.logSocketError(result.interface, result.reason);
      }
    });
  }

  /* Sends the packets of one broadcast on each socket of a service and answers one outcome for each socket: that of the first packet that did not leave there, and
   * otherwise that of the first one. A network that a part of the broadcast did not reach has not heard it.
   */
  private sendOnAllNetworksForService(packets: DNSPacket[], service: CiaoService): Promise<TimedSendResult[]> {
    if (this.closed) {
      return Promise.resolve([]); // silently drop broadcasts during shutdown
    }

    // Every packet is encoded and checked before the first one leaves, so no part of a broadcast goes out that cannot go out whole. One message serves both families, so
    // it is held to the size that the larger header, the one of IPv6, leaves it.
    const messages = packets.map(packet => {
      // RFC 6762 15.1. No question asks for a unicast answer (QU), one of a probe among them, as this host cannot be sure to receive it: another responder can hold the
      // port as well and be handed the answer in our place, and only on Linux do the receivers hear what is sent directly to an address.
      for (const question of packet.questions.values()) {
        question.unicastResponseFlag = false;
      }

      const message = packet.encode();

      this.assertBeforeSend(message, IPFamily.IPv6);
      return message;
    });

    return Promise.all(this.socketNamesFor(service).map(async name => {
      const group = MDNSServer.groupOf(familyOf(name));
      const results = await Promise.all(messages.map(message => withSendTimeout(this.sendOnSocket(name, message, MDNSServer.MDNS_PORT, group), name)));

      return results.find(({ status }) => status !== "fulfilled") ?? results[0];
    }));
  }

  public send(packet: DNSPacket, endpointOrInterface: EndpointInfo | InterfaceName): Promise<SendResult> {
    const name = typeof endpointOrInterface === "string" ? endpointOrInterface : endpointOrInterface.interface;

    if (this.closed) {
      return Promise.resolve({ status: "rejected", interface: name, reason: new Error("Server is closed") });
    }

    const family = familyOf(name);
    const message = packet.encode();

    this.assertBeforeSend(message, family);

    if (!this.sockets.has(name)) {
      throw new InterfaceNotFoundError(`Could not find socket for given network interface '${name}'`);
    }

    // The name of a socket alone stands for the group that the socket has joined.
    const { address, port } = typeof endpointOrInterface === "string" ? { address: MDNSServer.groupOf(family), port: MDNSServer.MDNS_PORT } : endpointOrInterface;

    return this.sendOnSocket(name, message, port, address);
  }

  /**
   * Sends one message on one socket and settles with the outcome. The returned promise never rejects: the socket reports a failed send to its callback but
   * throws for a destination it refuses, port zero among them, and for a socket that is closed, and says nothing of a packet that it closes ahead of. Each arrives
   * here as a rejected result carrying the reason, as does a socket that is not open. Whoever waits on a send therefore reads one answer and needs no rejection
   * handler of its own.
   *
   * @param name - The name the socket is held under, reported with the result.
   * @param message - The encoded packet.
   * @param port - The destination port.
   * @param address - The destination address.
   */
  private sendOnSocket(name: InterfaceName, message: Buffer, port: number, address: string): Promise<SendResult> {
    const open = this.sockets.get(name);
    const { promise, resolve } = Promise.withResolvers<SendResult>();
    const reject = (reason: Error): void => resolve({ status: "rejected", interface: name, reason: reason });
    const fail = (): void => reject(new InterfaceNotFoundError("The socket closed before the packet was sent."));

    if (!open) {
      reject(new InterfaceNotFoundError("The socket is not open."));
      return promise;
    }

    open.sends.add(fail);
    void promise.then(() => open.sends.delete(fail));

    try {
      open.socket.send(message, port, address, error => {
        if (error) {
          reject(error);
          return;
        }

        // Only a packet that went out can loop back to us.
        this.rememberSentPacket(message);
        resolve({ status: "fulfilled", interface: name });
      });
    } catch (error) {
      reject(toError(error));
    }

    return promise;
  }

  private assertBeforeSend(message: Buffer, family: IPFamily): void {
    assert(this.bound, "Cannot send packets before server is not bound!");

    const ipHeaderSize = family === IPFamily.IPv4? MDNSServer.DEFAULT_IP4_HEADER: MDNSServer.DEFAULT_IP6_HEADER;

    assert(ipHeaderSize + MDNSServer.UDP_HEADER + message.length <= MDNSServer.LARGEST_PACKET,
      "DNS cannot exceed the size of 9000 bytes even with IP Fragmentation!");
  }

  private rememberSentPacket(packet: Buffer): void {
    this.sentPackets.set(MDNSServer.hashPacket(packet), Date.now() + MDNSServer.SENT_PACKETS_TTL);
    this.scheduleSentPacketsCleanup();
  }

  private isOwnPacket(packet: Buffer): boolean {
    // This runs for every packet on the network, and a server that has sent nothing lately has nothing to compare one with, so it hashes none.
    if (this.sentPackets.size === 0) {
      return false;
    }

    const lapsesAt = this.sentPackets.get(MDNSServer.hashPacket(packet));

    return lapsesAt !== undefined && lapsesAt > Date.now();
  }

  /**
   * Schedules a one-shot cleanup pass that drops the {@link sentPackets} entries that have lapsed. Reschedules itself while entries remain. Does nothing if a
   * pass is already scheduled or the server is closed.
   *
   * Dropping an entry when its packet comes back would not suffice: some packets never do (RFC 6762 doesn't guarantee loopback delivery over UDP), and the map
   * would otherwise grow without bound on quiet or outbound-heavy interfaces.
   */
  private scheduleSentPacketsCleanup(): void {
    if (this.sentPacketsCleanupTimer !== undefined || this.closed) {
      return;
    }

    this.sentPacketsCleanupTimer = setTimeout(() => {
      this.sentPacketsCleanupTimer = undefined;

      const now = Date.now();

      for (const [ hash, lapsesAt ] of this.sentPackets) {
        if (lapsesAt <= now) {
          this.sentPackets.delete(hash);
        }
      }

      if (this.sentPackets.size > 0) {
        this.scheduleSentPacketsCleanup();
      }
    }, MDNSServer.SENT_PACKETS_TTL);

    // Don't let the cleanup timer hold the event loop open on otherwise-idle processes.
    this.sentPacketsCleanupTimer.unref?.();
  }

  private static hashPacket(packet: Buffer): string {
    // MD5 serves here, as the hash tells our own packets from those of other hosts and guards nothing. It is taken over the octets as they are, since text made of them
    // would have one character stand for every octet that is no valid UTF-8, and two packets could then read alike.
    return createHash("md5").update(packet).digest("base64");
  }

  private handleMessage(name: InterfaceName, buffer: Buffer, rinfo: AddressInfo, family: IPFamily, direct: boolean): void {
    if (!this.bound) {
      return;
    }

    // Source port zero is how a UDP sender says it has no port to reply to (RFC 768), so no answer can reach it. Where packets can go is decided here, so such
    // a datagram ends here, before it costs a decode, and the handler is only ever given an endpoint it can answer.
    if (rinfo.port === 0) {
      return;
    }

    if (!this.networkManager.getInterface(name)) {
      debug("Received packet on non existing network interface: %s!", name);
      return;
    }

    // Linux hands a multicast packet to the sockets of every interface, whichever it arrived on. Only the interface it belongs to answers it, with addresses that
    // are valid there, so over IPv4 neither does the loopback's address leave this host nor another's reach the loopback. This stays ahead of the hash and the
    // decode, as the copies dropped here are most of what a host with several interfaces hears.
    if (!this.networkManager.acceptsSource(name, rinfo.address)) {
      return;
    }

    // A datagram past either size is no packet of Multicast DNS, so it ends here, ahead of the hash and the decode, whose cost grows with its length. The length comes
    // first: the codes are read from the header, and reading them from a datagram that is shorter would throw out of the socket's listener, which ends the process.
    if (buffer.length > MDNSServer.LARGEST_PACKET || buffer.length < MDNSServer.DNS_HEADER) {
      debug("Dropped a datagram of %d octets from %s on interface %s.", buffer.length, rinfo.address, name);
      return;
    }

    // The header says by itself whether the rest is to be read. No packet of our own has either code set or is past either size, so each of them comes to the hash below.
    const flags = buffer.readUInt16BE(2);

    // RFC 6762 18.3. A message with an opcode other than zero (QUERY) "MUST be silently ignored".
    if (((flags >> 11) & 0xf) !== OpCode.QUERY) {
      return;
    }

    // RFC 6762 18.11. The same holds for a message with a response code other than zero (NoError).
    if ((flags & 0xf) !== RCode.NoError) {
      return;
    }

    if (this.isOwnPacket(buffer)) {
      // multicastLoopback is enabled for every interface, meaning we would receive our own response
      // packets here. Thus, we silence them. We can't disable multicast loopback, as otherwise
      // queriers on the same host won't receive our packets
      return;
    }

    let packet: DNSPacket;
    try {
      packet = DNSPacket.decode(rinfo, buffer);
    } catch (error) {
      // The line holds the whole packet, which is written out only where somebody reads it.
      if (debug.enabled) {
        debug("Received a malformed packet from %o on interface %s. This might or might not be a problem. " +
          "Here is the received packet for debugging purposes '%s'. " +
          "Packet decoding failed with %s", rinfo, name, buffer.toString("base64"), errorStack(error));
      }
      return;
    }

    const endpoint: EndpointInfo = {
      address: rinfo.address,
      port: rinfo.port,
      interface: socketNameOf(name, family),
      direct,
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

      // RFC 6762 11. A response sent to the group is taken whatever its source, as it cannot have come from off the link, and one sent directly to us only from the
      // local link. A receiver alone knows that a packet was sent directly, so a direct response that any other socket hears goes unchecked. The section judges by
      // the networks of the interface the packet arrived on, which Node does not tell, so any network this host is on will do. Over IPv6 a receiver is bound to a
      // link-local address, which is out of reach from off the link, so there is nothing to check, and the networks we know are IPv4 ones.
      if (direct && family === IPFamily.IPv4 && this.networkManager.interfacesHolding(rinfo.address).length === 0) {
        return;
      }

      try {
        this.handler.handleResponse(packet, endpoint);
      } catch (error) {
        console.warn("Error occurred handling incoming (on " + name + ") dns response packet: " + errorStack(error));
      }
    }
  }

  /** Whether an error of a socket stays off the console. A send that met one failed all the same (see {@link isFaultToReport}). */
  public static isSilencedSocketError(error: Error): boolean {
    // silence those errors
    // they happen when the host is not reachable (EADDRNOTAVAIL for 224.0.0.251, EHOSTDOWN for any unicast traffic, or ENETDOWN on an interface that is down)
    // caused by yet undetected network changes.
    // A socket stays valid through them once it is bound, so they are no problem there. One that is refused with such an error never hears anything, a receiver
    // whose address is not there yet above all, so a refusal is never silenced and openSocket reports it.
    // Of a socket that is not open the console has heard from there, and one that closed under a packet was closed for a network change or for the shutdown.
    const silenced = error.name === ERR_INTERFACE_NOT_FOUND || error.message.includes("EADDRNOTAVAIL") || error.message.includes("EHOSTDOWN")
      || error.message.includes("ENETUNREACH") || error.message.includes("EHOSTUNREACH") || error.message.includes("ENETDOWN")
      || error.message.includes("EPERM") || error.message.includes("EINVAL");
    if (silenced) {
      debug("Kept a socket error off the console, as it says no more than that the network is away: %s", error.message);
    }
    return silenced;
  }

  private static logSocketError(name: InterfaceName, error: Error): void {
    console.warn(`Encountered MDNS socket error on socket '${name}' : ${error.stack}`);
  }

  private handleUpdatedNetworkInterfaces({ changes = [] }: NetworkUpdate): void {
    // What was joined on an interface may have ended with it, and a socket tells nothing of that. Its sockets are closed here, and opened as for one that is new.
    for (const { madeAgain, name } of changes) {
      if (madeAgain) {
        this.advertiseFamilies.forEach(family => this.closeSocket(socketNameOf(name, family)));
      }
    }

    // The change may be what a failed socket was waiting for, and a socket that fails from here on waits out no delay that others brought about.
    this.startRetriesOver();
    void this.followInterfaces(changes);
  }

  /**
   * Opens, moves and closes sockets until those that are open are the ones the interfaces call for. It runs at the start, at a network change and after a failure, and
   * no socket is opened or moved but here, so one that is opened late stands as it would have at the start.
   *
   * The returned promise never rejects. It settles once every socket that was still to open stands or is closed. One that could not be opened is reported, and
   * opened again after a delay (see {@link noteFailure}). The handler is told last, so it hears of nothing while a socket binds, on whichever interface.
   *
   * @param changes - What changed on the interfaces the host had already, for a run that follows a change of the network.
   */
  private async followInterfaces(changes?: InterfaceChange[]): Promise<void> {
    // The receivers come second, as one is opened only beside a socket that stands. What is called for is read again for them, because a network change or a
    // shutdown can land while the sockets bind.
    for (const receivers of [ false, true ]) {
      const wanted = this.wantedSockets();

      for (const name of this.openSockets.keys()) {
        if (!wanted.has(name)) {
          this.closeSocket(name);
        }
      }
      for (const name of this.failedSockets.keys()) {
        if (!wanted.has(name)) {
          this.endFailure(name, "is no longer needed. Its interface or its address is gone.");
        }
      }

      await Promise.all(Array.from(wanted, ([ name, socket ]) => (socket.beside !== undefined) === receivers ? this.provideSocket(name, socket) : undefined));
    }

    this.tellHandler(changes);
  }

  /* Tells the handler what the sockets that stand now bring with them. A change of the network is always told, as the handler's records follow the interfaces, and a
   * run that follows none is told when a socket was opened. An address that came to an interface without a socket is left out: the socket that is opened there in the
   * end has the interface told as one that appeared.
   */
  private tellHandler(changes?: InterfaceChange[]): void {
    const untold = Array.from(this.sockets.values()).filter(({ handlerTold }) => !handlerTold);

    if (this.closed || (!changes && untold.length === 0)) {
      return;
    }

    for (const open of untold) {
      open.handlerTold = true;
    }

    const standing = new Set(Array.from(this.sockets.values(), ({ interfaceName }) => interfaceName));
    const change: NetworkChange = { appeared: Array.from(new Set(untold.map(({ interfaceName }) => interfaceName))), gained: [], lost: [] };

    for (const { name: interfaceName, ...addresses } of (changes ?? []).filter(({ name }) => standing.has(name))) {
      const at = (...held: (IPAddress | undefined)[]): InterfaceAddress[] =>
        held.filter(address => address !== undefined).map(address => ({ address, interfaceName }));

      change.gained.push(...at(addresses.updatedIpv4, addresses.updatedIpv6, addresses.updatedGloballyRoutableIpv6, addresses.updatedUniqueLocalIpv6));
      change.lost.push(...at(addresses.outdatedIpv4, addresses.outdatedIpv6, addresses.outdatedGloballyRoutableIpv6, addresses.outdatedUniqueLocalIpv6));
    }

    // Nothing awaits this run, so a throw of the handler would go unhandled, which ends the host process.
    try {
      this.handler.handleNetworkChange(change);
    } catch (error) {
      console.warn("Error occurred handling a change of the network: " + errorStack(error));
    }
  }

  /**
   * The sockets the interfaces call for, by the names they are held under and in the order they are bound. For each address family that is advertised, an
   * interface that holds an address of the family has a socket that joins the group on it, and on Linux a receiver at that address and at each further IPv4 one.
   */
  private wantedSockets(): Map<string, WantedSocket> {
    const wanted = new Map<string, WantedSocket>();

    // Nothing would close a socket that is opened after the shutdown, and it would hold the process open (#27).
    if (this.closed) {
      return wanted;
    }

    const interfaces = Array.from(this.networkManager.getInterfaceMap().values());

    // The loopback goes first on Linux. This host can hold addresses we do not know, on an interface that is not ours to use or since the interfaces were last read,
    // and a direct packet for one of those goes to the socket bound last. The loopback's would drop it, as it keeps nothing from off the host. Elsewhere the
    // interfaces stay in the order they were given: on macOS it is the socket bound first that hears every direct packet.
    if (socketsHearOtherInterfaces()) {
      interfaces.sort((a, b) => Number(b.loopback) - Number(a.loopback));
    }

    for (const networkInterface of interfaces) {
      for (const family of this.advertiseFamilies) {
        const address = addressOf(networkInterface, family);

        if (address === undefined) {
          continue;
        }

        const { name: interfaceName, otherIpv4 = [] } = networkInterface;
        const name = socketNameOf(interfaceName, family);
        const zone = zoneNaming(networkInterface);

        wanted.set(name, { address, family, interfaceName, zone });

        if (socketsHearOtherInterfaces()) {
          for (const at of [ address, ...(family === IPFamily.IPv4 ? otherIpv4.map(({ ipv4 }) => ipv4) : []) ]) {
            wanted.set(name + " " + at, { address: at, beside: name, family, interfaceName, zone });
          }
        }
      }
    }

    return wanted;
  }

  /* Sees to it that one socket that is called for is open and stands on its address. One that still binds takes the address its interface holds once it has bound,
   * and is only waited for. A receiver whose socket does not stand is left to the run that opens the socket.
   */
  private async provideSocket(name: string, wanted: WantedSocket): Promise<void> {
    if (wanted.beside !== undefined && !this.sockets.has(wanted.beside)) {
      return;
    }

    const open = this.openSockets.get(name);

    if (open && (open.address === undefined || open.address === wanted.address || this.moveSocket(open, wanted))) {
      return open.settled;
    }

    this.closeSocket(name);
    return this.openSocket(name, wanted);
  }

  /**
   * Opens a socket and holds it under its name. The returned promise never rejects: it settles once the socket stands, or is closed, whether by its own refusal or by
   * whatever closed it meanwhile.
   */
  private openSocket(name: string, wanted: WantedSocket): Promise<void> {
    const { address, beside, family, interfaceName } = wanted;
    const isIPv6 = family === IPFamily.IPv6;
    const { promise: settled, resolve } = Promise.withResolvers<void>();
    const socket = dgram.createSocket({
      type: isIPv6 ? "udp6" : "udp4",
      reuseAddr: true,
      // An IPv6 socket takes IPv6 alone. One that took both would hand on an IPv4 packet with its source written as an IPv6 address, which names no interface.
      ipv6Only: isIPv6,
    });
    const open: OpenSocket = { beside, handlerTold: false, interfaceName, sends: new Set(), settled, socket };
    let bound = false;

    const refuse = (error: unknown): void => {
      // The refusal ends this socket alone: one that was closed meanwhile no longer holds the name.
      if (this.openSockets.get(name) === open) {
        this.closeSocket(name);
        this.noteFailure(name, wanted, error);
      }
    };

    this.openSockets.set(name, open);

    socket.on("message", (data: Buffer, rinfo: AddressInfo) => {
      const direct = beside !== undefined;
      const receivedOn = direct ? this.interfaceOfDirectPacket(interfaceName, family, rinfo.address) : interfaceName;

      this.handleMessage(receivedOn, data, rinfo, family, direct);
    });
    socket.on("error", error => {
      if (!bound) {
        refuse(error);
      } else if (!MDNSServer.isSilencedSocketError(error)) {
        MDNSServer.logSocketError(name, error);
      }
    });
    socket.once("close", () => {
      // The server forgets a socket as it closes it, so one that still has its name here was closed by something else, as Node closes those of a cluster worker that
      // disconnects. It is forgotten as well, and left to the next run: opening it here would hold a worker that is on its way out.
      if (this.openSockets.get(name) === open) {
        this.closeSocket(name);
      }
      resolve();
    });

    // A receiver is bound to its address, which for IPv6 is one only with its zone, and every other socket to every address.
    socket.bind(MDNSServer.MDNS_PORT, beside === undefined ? undefined : MDNSServer.onInterface(address, wanted), () => {
      bound = true;

      try {
        open.address = beside === undefined ? this.joinGroup(name, open, wanted) : address;
      } catch (error) {
        refuse(error);
        return;
      }

      debug("Opened the socket %s on %s.", name, open.address);
      this.endFailure(name, "is open now.");
      resolve();
    });

    return settled;
  }

  /**
   * Readies a socket that has bound for the group on its interface, and registers it as one to send on. Throws when the group cannot be joined.
   *
   * The address is the one the interface holds now, as a network change can move it while the socket binds. A change that takes it closes the socket, so there is one.
   *
   * @returns The address the socket joined the group on and sends from.
   */
  private joinGroup(name: InterfaceName, open: OpenSocket, wanted: WantedSocket): IPAddress {
    const { socket } = open;
    const address = addressOf(this.networkManager.getInterface(wanted.interfaceName)!, wanted.family)!;

    // A host can refuse a receive buffer this large. The buffer only keeps a burst of packets from being dropped, so the socket goes on with the size it has.
    try {
      socket.setRecvBufferSize(800*1024); // setting max recv buffer size to 800KiB (Pi will max out at 352KiB)
    } catch (error) {
      debug("Failed to set the receive buffer size of the %s socket on %s: %s", wanted.family, wanted.interfaceName, errorMessage(error));
    }

    MDNSServer.useInterface(socket, address, wanted);

    socket.setMulticastTTL(MDNSServer.MDNS_TTL); // outgoing multicast datagrams
    socket.setTTL(MDNSServer.MDNS_TTL); // outgoing unicast datagrams

    socket.setMulticastLoopback(true); // We can't disable multicast loopback, as otherwise queriers on the same host won't receive our packets

    this.sockets.set(name, open);
    return address;
  }

  /**
   * Moves a socket that stands on one address of its interface to another, and says whether it did. A membership can end with the address it was joined by, so a
   * leave that fails changes nothing. A join that fails leaves a socket that hears nothing, which the caller opens anew.
   */
  private moveSocket(open: OpenSocket, wanted: WantedSocket): boolean {
    const { address, family, interfaceName } = wanted;

    try {
      open.socket.dropMembership(MDNSServer.groupOf(family), MDNSServer.onInterface(open.address!, wanted));
    } catch (error) {
      debug("Failed to leave the group on %s for the %s socket on %s: %s", open.address, family, interfaceName, errorMessage(error));
    }

    try {
      MDNSServer.useInterface(open.socket, address, wanted);
    } catch (error) {
      debug("Failed to move the %s socket on %s to %s, so it is opened anew: %s", family, interfaceName, address, errorMessage(error));
      return false;
    }

    open.address = address;
    return true;
  }

  // Joins the group on an interface and has the socket's multicast packets leave there. Both throw when the interface cannot be used by that address.
  private static useInterface(socket: Socket, address: IPAddress, wanted: WantedSocket): void {
    socket.addMembership(MDNSServer.groupOf(wanted.family), MDNSServer.onInterface(address, wanted));
    socket.setMulticastInterface(MDNSServer.onInterface(address, wanted));
  }

  private static groupOf(family: IPFamily): IPAddress {
    return family === IPFamily.IPv6 ? MDNSServer.MULTICAST_IPV6 : MDNSServer.MULTICAST_IPV4;
  }

  // An address as Node takes it to name the interface it is on. A link-local IPv6 address says nothing of its interface without a zone: the kernel would pick the
  // default interface for it, or refuse it (EADDRNOTAVAIL).
  private static onInterface(address: IPAddress, { family, zone }: WantedSocket): string {
    return family === IPFamily.IPv6 ? address + "%" + zone : address;
  }

  /**
   * Closes the socket held under a name and forgets it, and the receivers that stand beside it with it. What is still being sent on it settles as failed. What
   * the socket sent stays known, as a copy can still reach the sockets of other interfaces. A name that holds no socket changes nothing.
   */
  private closeSocket(name: string): void {
    const open = this.openSockets.get(name);

    if (!open) {
      return;
    }

    this.openSockets.delete(name);
    this.sockets.delete(name);
    for (const fail of open.sends) {
      fail();
    }

    try {
      open.socket.close();
      debug("Closed the socket %s.", name);
    } catch (error) {
      // Closing a socket twice throws. Something else can have closed several before the first of them says so, this one among them.
      debug("The socket %s was closed already: %s", name, errorMessage(error));
    }

    for (const [ receiver, { beside } ] of this.openSockets) {
      if (beside === name) {
        this.closeSocket(receiver);
      }
    }
  }

  /* Notes a socket that could not be opened and arms the timer that has it opened again, which never holds the process open. The console is told once, at the second
   * failure in a row, whatever the error: the errors that are silenced for a send leave a socket that is refused with nothing to hear. The first goes to debug, because
   * a host refuses a new IPv6 address for the second or two in which it checks that no other host has it, and the socket is open at the next try.
   */
  private noteFailure(name: string, wanted: WantedSocket, error: unknown): void {
    const before = this.failedSockets.get(name);
    const description = MDNSServer.describe(wanted);

    this.failedSockets.set(name, { description, reported: before !== undefined });

    if (before && !before.reported) {
      console.warn(`CIAO: ${description} could not be opened. It is tried again until it is open. Reason: ${errorMessage(error)}`);
    } else {
      debug("%s could not be opened: %s", description, errorMessage(error));
    }

    if (this.retryTimer === undefined) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.retryDelay = Math.min(this.retryDelay * 2, MDNSServer.LONGEST_RETRY_DELAY);
        void this.followInterfaces();
      }, this.retryDelay);
      this.retryTimer.unref();
    }
  }

  // Forgets that a socket had failed, if it had, and says how that ended where the failure was told. The timer ends with the last failure.
  private endFailure(name: string, ending: string): void {
    const failed = this.failedSockets.get(name);

    if (!failed) {
      return;
    }

    this.failedSockets.delete(name);
    if (this.failedSockets.size === 0) {
      this.startRetriesOver();
    }

    if (failed.reported) {
      console.log(`CIAO: ${failed.description} ${ending}`);
    } else {
      debug("%s %s", failed.description, ending);
    }
  }

  private startRetriesOver(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryDelay = MDNSServer.RETRY_DELAY;
  }

  private static describe({ address, beside, family, interfaceName }: WantedSocket): string {
    return beside === undefined ? `The ${family} socket on ${interfaceName}` : `The socket for packets sent directly to ${address} on ${interfaceName}`;
  }

  /**
   * The interface that a direct packet belongs to, for a packet heard by a receiver of the interface given. Every address of this host can be reached from each of
   * its links, as when a container asks the host at its address on the local network, so the packet belongs to an interface its source is on, which answers with
   * the address the host holds there: the receiver's own when it is one of them, and otherwise the first that the server has a socket to answer from. When there is
   * none, the packet stays with the receiver's own interface. {@link NetworkManager.acceptsSource} then judges it as it judges any other packet.
   */
  private interfaceOfDirectPacket(name: InterfaceName, family: IPFamily, source: IPAddress): InterfaceName {
    const holding = this.networkManager.interfacesHolding(source);

    return holding.includes(name) ? name : holding.find(holder => this.sockets.has(socketNameOf(holder, family))) ?? name;
  }

}
