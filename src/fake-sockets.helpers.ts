import { mock } from "node:test";
import dgram from "dgram";
import { EventEmitter } from "events";

/**
 * The platform whose rule decides which sockets on a port a datagram reaches. `MDNSServer.delivery.test.ts` reads from a real Linux kernel that a multicast
 * datagram reaches every socket bound to every address and none bound to an address, and a direct one the socket bound to its address, or else the one bound last.
 * No row reads the rest from one: that a multicast datagram reaches the IPv6 sockets alike, and one that takes both families over IPv4 as well, that a link-local
 * source has its interface as its zone, and what macOS does.
 */
export type Delivery = "linux" | "macos";

/** Where a datagram comes from. The port is 5353 unless one is given. */
export interface Source {
  address: string;
  port?: number;
}

/** A datagram a socket was given to send. */
export interface SentDatagram {
  address: string;
  message: Buffer;
  /** The interface it goes out on when it is a multicast one, by the address the socket names that interface by. */
  on: string;
  port: number;
}

type SendCallback = (error?: Error) => void;
type Transmit = (datagram: SentDatagram, done: SendCallback) => void;

export interface FakeSocketOptions {
  /** Whether a bind to the address given waits for {@link FakeSocket.finishBind}, where it otherwise ends on its own once the caller has returned, as Node's does. */
  holdBind?: (address: string) => boolean;
  ipv6Only?: boolean;
  /** The error a bind to the address given fails with, {@link EVERY_ADDRESS} standing for a bind that names none. Every bind goes through without it. */
  refuse?: (address: string) => Error | undefined;
  /**
   * The error a join fails with by the address given. One by an address the socket has joined by already fails in any case. A kernel goes by the interface
   * instead, and refuses a second join on one whichever of its addresses names it, which this stand-in does not show.
   */
  refuseJoin?: (on: string) => Error | undefined;
  transmit?: Transmit;
  type?: "udp4" | "udp6";
}

export interface FakeKernelOptions {
  /** The interfaces a multicast datagram arrives on once it was sent on the one given, each with the milliseconds it takes. It arrives nowhere without this. */
  carry?: (on: string) => [ arrivesOn: string, milliseconds: number ][];
  /** macOS's rule unless a test names Linux's. */
  delivery?: Delivery;
  holdBind?: FakeSocketOptions["holdBind"];
  /** The error a bind to the address given fails with, as in {@link FakeSocketOptions}. A bind without address reuse fails beside another socket in any case. */
  refuse?: FakeSocketOptions["refuse"];
  refuseJoin?: FakeSocketOptions["refuseJoin"];
  /** Takes each datagram a socket is given to send, and settles the send by calling back. Every send goes through without it. */
  send?: Transmit;
}

export const EVERY_ADDRESS = "*";
// Written out here, where MDNSServer has them as well, so that package.test.ts, which runs the built package over these sockets, loads none of the source.
const MDNS_PORT = 5353;
const MULTICAST = [ "224.0.0.251", "FF02::FB" ];

/** Answers for the server of a row that opens no socket whether a broadcast reached a network, as on a host whose every socket sends off the loopback. */
export function reachedNetwork(results: { status: string }[]): boolean {
  return results.some(({ status }) => status === "fulfilled");
}

/** A UDP socket that opens nothing. Its methods are spies that keep what a kernel would go by when it hands the socket a datagram. */
export class FakeSocket extends EventEmitter {

  /** The address the socket is bound to, {@link EVERY_ADDRESS} when it names none, and undefined while it is not bound. */
  boundTo?: string;
  closed = false;
  /** Whether the interface the socket sends on is gone, which fails every send until the socket is given another. */
  cutOff = false;
  readonly ipv6Only: boolean;
  /** The interfaces the socket has joined the group on, by the address it named each by. */
  readonly joinedOn: Set<string> = new Set();
  sendsOn = "";
  readonly type: "udp4" | "udp6";

  readonly addMembership = mock.fn((_group: string, on: string): void => {
    const refusal = this.refuseJoin(on) ?? (this.joinedOn.has(on) ? new Error("addMembership EADDRINUSE") : undefined);

    if (refusal) {
      throw refusal;
    }
    this.joinedOn.add(on);
  });
  readonly bind = mock.fn((_port: number, ...parameters: [done: () => void] | [address: string | undefined, done: () => void]): void => {
    const [ address = EVERY_ADDRESS, done ] = parameters.length === 1 ? [ undefined, parameters[0] ] : parameters;

    this.once("listening", done);
    this.finishBind = () => {
      const refusal = this.refuse(address);

      // Node drops the end of a bind whose socket was closed meanwhile.
      if (this.closed) {
        return;
      }

      if (refusal) {
        this.off("listening", done);
        this.emit("error", refusal);
        return;
      }

      this.boundTo = address;
      this.emit("listening");
    };
    if (!this.holdBind(address)) {
      process.nextTick(() => this.finishBind());
    }
  });
  readonly close = mock.fn((): void => {
    if (this.closed) {
      throw new Error("Not running");
    }
    this.closed = true;
    process.nextTick(() => this.emit("close"));
  });
  readonly dropMembership = mock.fn((_group: string, on: string): void => {
    if (!this.joinedOn.delete(on)) {
      throw new Error("dropMembership EADDRNOTAVAIL");
    }
  });
  readonly send = mock.fn((message: Buffer, port: number, address: string, done: SendCallback): void => {
    if (this.cutOff) {
      done(new Error("send ENODEV"));
      return;
    }
    this.transmit({ address, message, on: this.sendsOn, port }, done);
  });
  readonly setMulticastInterface = mock.fn((on: string): void => {
    this.cutOff = false;
    this.sendsOn = on;
  });
  readonly setMulticastLoopback = mock.fn();
  readonly setMulticastTTL = mock.fn();
  readonly setRecvBufferSize = mock.fn();
  readonly setTTL = mock.fn();

  /** Ends a bind that is held. */
  finishBind: () => void = () => undefined;

  private readonly holdBind: (address: string) => boolean;
  private readonly refuse: (address: string) => Error | undefined;
  private readonly refuseJoin: (on: string) => Error | undefined;
  private readonly transmit: Transmit;

  constructor({
    holdBind = () => false, ipv6Only = false, refuse = () => undefined, refuseJoin = () => undefined, transmit = (_datagram, done) => done(), type = "udp4",
  }: FakeSocketOptions = {}) {
    super();
    this.holdBind = holdBind;
    this.ipv6Only = ipv6Only;
    this.refuse = refuse;
    this.refuseJoin = refuseJoin;
    this.transmit = transmit;
    this.type = type;
  }
}

/**
 * Stands in for every UDP socket opened from its making to the test's `mock.reset()`, and for the kernel that decides which of them a datagram reaches.
 *
 * An interface goes by the address its sockets join the group by, with the interface's name as a zone for an IPv6 one. A test hands over a datagram of another
 * host with {@link multicast} or {@link direct}. What the sockets send reaches them again only as `carry` says.
 */
export class FakeKernel {

  /** Every socket opened, in that order, whatever became of it. */
  readonly opened: FakeSocket[] = [];

  private readonly carry: (on: string) => [ arrivesOn: string, milliseconds: number ][];
  private readonly delivery: Delivery;
  // Every socket that was bound, in the order the binds ended.
  private readonly bound: FakeSocket[] = [];

  constructor({ carry = () => [], delivery = "macos", holdBind, refuse = () => undefined, refuseJoin, send = (_datagram, done) => done() }: FakeKernelOptions = {}) {
    this.carry = carry;
    this.delivery = delivery;

    mock.method(dgram, "createSocket", (options: dgram.SocketOptions) => {
      const socket = new FakeSocket({
        ...options,
        holdBind,
        refuseJoin,
        // The sockets share one port, which a kernel grants only to one that asks for address reuse.
        refuse: address => refuse(address) ?? (options.reuseAddr || this.sockets.length === 0 ? undefined : new Error("bind EADDRINUSE " + address)),
        transmit: (datagram, done) => send(datagram, error => {
          done(error);
          if (!error && MULTICAST.includes(datagram.address)) {
            this.carryBack(datagram);
          }
        }),
      });

      this.opened.push(socket);
      socket.once("listening", () => this.bound.push(socket));
      return socket as unknown as dgram.Socket;
    });
  }

  /** The sockets that are bound and not closed, in the order they were bound. */
  get sockets(): FakeSocket[] {
    return this.bound.filter(socket => !socket.closed);
  }

  /**
   * Hands the sockets a datagram sent to the group that arrives on an interface.
   *
   * Linux gives it to every socket bound to every address, whichever interface the socket joined on, one that takes both families among them, which reads an
   * IPv4 source as an IPv6 address. macOS gives it to the sockets that joined on that interface. Neither takes it from a link on which no socket joined.
   */
  multicast(message: Buffer, source: Source, arrivesOn: string): void {
    const ipv6 = arrivesOn.includes(":");

    if (!this.sockets.some(({ joinedOn }) => joinedOn.has(arrivesOn))) {
      return;
    }

    for (const socket of this.sockets) {
      const mapped = !ipv6 && socket.type === "udp6";
      const hears = this.delivery === "linux"
        ? socket.boundTo === EVERY_ADDRESS && (ipv6 ? socket.type === "udp6" : !mapped || !socket.ipv6Only)
        : socket.joinedOn.has(arrivesOn);

      if (hears) {
        FakeKernel.receive(socket, message, source, mapped ? "::ffff:" + source.address : FakeKernel.addressSeenOn(source.address, arrivesOn));
      }
    }
  }

  /**
   * Hands a socket a datagram sent to an address of this host, a link-local IPv6 one with its interface as its zone. A socket bound to that address takes it, and
   * otherwise one of its family's that are bound to every address: the one bound last on Linux, and the one bound first on macOS.
   */
  direct(message: Buffer, source: Source, destination: string): void {
    const sockets = this.sockets.filter(socket => socket.type === (destination.includes(":") ? "udp6" : "udp4"));
    const exact = sockets.filter(socket => socket.boundTo === destination);
    const candidates = exact.length > 0 ? exact : sockets.filter(socket => socket.boundTo === EVERY_ADDRESS);
    const receiver = candidates.at(this.delivery === "linux" ? -1 : 0);

    if (receiver) {
      FakeKernel.receive(receiver, message, source, FakeKernel.addressSeenOn(source.address, destination));
    }
  }

  /** Makes an interface again under its name and address. No socket is told, though every membership on the one before has ended and nothing leaves by it any more. */
  remake(on: string): void {
    for (const socket of this.sockets) {
      socket.joinedOn.delete(on);
      socket.cutOff ||= socket.sendsOn === on;
    }
  }

  private carryBack({ message, on }: SentDatagram): void {
    for (const [ arrivesOn, milliseconds ] of this.carry(on)) {
      setTimeout(() => this.multicast(message, { address: on }, arrivesOn), milliseconds).unref();
    }
  }

  // A link-local IPv6 address reads with the interface the datagram arrived on as its zone.
  private static addressSeenOn(address: string, arrivesOn: string): string {
    return address.startsWith("fe80:") ? address.split("%")[0] + "%" + arrivesOn.split("%")[1] : address;
  }

  private static receive(socket: FakeSocket, message: Buffer, { port = MDNS_PORT }: Source, address: string): void {
    socket.emit("message", message, { address, family: address.includes(":") ? "IPv6" : "IPv4", port, size: message.length });
  }
}
