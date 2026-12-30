import assert from "node:assert/strict";
import { afterEach, beforeEach, mock } from "node:test";
import os from "os";
import type { CiaoService, ServiceOptions } from "./CiaoService.ts";
import { ServiceState } from "./CiaoService.ts";
import { DNSPacket, PacketType, QType, RType } from "./coder/DNSPacket.ts";
import { Question } from "./coder/Question.ts";
import { SRVRecord } from "./coder/records/SRVRecord.ts";
import type { ResourceRecord } from "./coder/ResourceRecord.ts";
import type { MDNSServerOptions } from "./MDNSServer.ts";
import type { NetworkInterface } from "./NetworkManager.ts";
import { NetworkManager } from "./NetworkManager.ts";
import { Responder } from "./Responder.ts";
import { FakeClock, settle } from "./fake-clock.helpers.ts";
import { FakeKernel } from "./fake-sockets.helpers.ts";
import { getNetAddress } from "./util/domain-formatter.ts";

/** A packet that left: when, on which interface, and the name of the service it is about. */
export interface Sent {
  at: number;
  name: string;
  on: string;
  packet: DNSPacket;
}

/**
 * The host of {@link severalServices}. What a row can assign is made anew ahead of every row. The rest stays, and its functions have this host or one beside it do
 * something.
 */
export interface SeveralServices {
  /** Where a multicast datagram arrives that was sent on the interface given, as in FakeKernelOptions. It arrives nowhere unless a row has other hosts on the network. */
  carry: (on: string) => [ arrivesOn: string, milliseconds: number ][];
  clock: FakeClock;
  /** Whether binds are held. */
  holding: boolean;
  /** What the host has. A row that changes them while the Responder runs goes through {@link change}. */
  interfaces: NetworkInterface[];
  kernel: FakeKernel;
  /** Every probe query that left since the time the row counts from. */
  probes: Sent[];
  /** What stands in for Math.random(). */
  random: () => number;
  /** The error every send fails with, where a row has the network away. */
  refusal: string | undefined;
  /** The error every query for a hostname alone fails with, where a row has the network take the smaller packet of a probe alone. */
  refusalOfHostnames: string | undefined;
  /** The error every response fails with, where a row has the network take the queries alone. */
  refusalOfResponses: string | undefined;
  responder: Responder;
  /** Every other packet that left since the time the row counts from. */
  responses: Sent[];
  /** The time the row counts from. */
  start: number;

  /** The Responder built by its own constructor, as getResponder() would hand every row the same one. */
  readonly Constructed: new (options?: MDNSServerOptions) => Responder;
  /** The interface the host has unless a row gives it others. */
  readonly eth0: NetworkInterface;
  /** Another, on a network of its own. */
  readonly eth1: NetworkInterface;

  /** Makes a service and has it advertised. */
  advertise(name: string, options?: Partial<ServiceOptions>): CiaoService;
  /** Services that are all announced, which nothing sent before counts for. */
  announced(count: number): Promise<CiaoService[]>;
  /** Has the host hold the interfaces given, which its network manager reads at once, ahead of the next check. */
  change(...present: NetworkInterface[]): Promise<void>;
  /** Has another host claim the names of the services with one response. */
  claim(...services: CiaoService[]): void;
  /** Has another host probe for the name of the service with a record that wins the tiebreak against it. */
  contest(service: CiaoService): void;
  /** Has the row count from the present time on, with nothing sent yet. */
  countFromNow(): void;
  /** Has the next random waits be the parts given of the longest one, and every later wait the shortest. */
  drawWaits(...waits: number[]): void;
  /** Random numbers that are the same at every run. */
  drawn(seed: number): () => number;
  /** Has a message of another host arrive on eth0, or on the interface given. */
  hear(message: Buffer, on?: NetworkInterface): void;
  /** The instance name of a service, or of the name given. */
  instance(fqdn: string): string;
  /** Each line the console is given from now on, with the time it was given at. */
  linesTold(): [number, string][];
  namesOf(...services: CiaoService[]): string[];
  networkInterface(name: string, ipv4: string): NetworkInterface;
  /** The probe of another host for the names, with the records it proposes (RFC 6762 8.2). */
  probeOf(names: string[], authorities: ResourceRecord[], truncation?: boolean): Buffer;
  /** Has another host send the records in one response. */
  respond(...answers: ResourceRecord[]): void;
}

/**
 * Sets a host with several services up ahead of each row of the describe that calls it: a Responder built by its own constructor over stand-in sockets, on a clock the
 * row moves. A row reads what the host sent and has another host answer it. Every random wait is its shortest unless a row says otherwise, so the queries of a probe go
 * out at 0, 250 and 500 ms.
 */
export function severalServices(): SeveralServices {
  // The hook ahead of each row fills it in, so a describe that calls this reads none of what a row can assign outside its rows.
  const host = {} as SeveralServices;

  const Constructed = Responder as unknown as new (options?: MDNSServerOptions) => Responder;

  const networkInterface = (name: string, ipv4: string): NetworkInterface => ({
    name, loopback: false, mac: "00:00:5e:00:53:01", ip4Netmask: "255.255.255.0", ipv4, ipv4Netaddress: getNetAddress(ipv4, "255.255.255.0"),
  });
  const eth0 = networkInterface("eth0", "192.0.2.5");
  const eth1 = networkInterface("eth1", "198.51.100.5");

  const instance = (fqdn: string): string => fqdn.split(".")[0];

  function countFromNow(): void {
    host.probes = [];
    host.responses = [];
    host.start = Date.now();
  }

  beforeEach(() => {
    host.clock = new FakeClock();
    host.holding = false;
    host.carry = () => [];
    host.interfaces = [eth0];
    host.random = () => 0;
    host.refusal = undefined;
    host.refusalOfResponses = undefined;
    host.refusalOfHostnames = undefined;
    mock.method(Math, "random", () => host.random());
    mock.method(os, "platform", () => "darwin");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mock.method(NetworkManager.prototype as any, "getCurrentNetworkInterfaces", async () => new Map(host.interfaces.map(present => [ present.name, present ])));
    host.kernel = new FakeKernel({
      carry: on => host.carry(on),
      holdBind: () => host.holding,
      send: ({ message, on: address }, done) => {
        const packet = DNSPacket.decode({ address: "192.0.2.5", family: "IPv4", port: 5353 }, message);
        const answers = [...packet.answers.values()];
        // The packet of an update holds the TXT record without the SRV record, and a goodbye for a hostname alone neither.
        const [about] = packet.type === PacketType.QUERY ? packet.questions.values()
          : [ ...answers.filter(({ type }) => type === RType.SRV || type === RType.TXT), ...answers ];

        const on = host.interfaces.find(({ ipv4 }) => ipv4 === address)?.name ?? "no interface";
        const refused = host.refusal
          ?? (packet.type === PacketType.RESPONSE ? host.refusalOfResponses : about.name.includes("._") ? undefined : host.refusalOfHostnames);

        (packet.type === PacketType.QUERY ? host.probes : host.responses).push({ at: Date.now() - host.start, name: instance(about.name), on, packet });
        done(refused === undefined ? undefined : new Error(refused));
      },
    });
    countFromNow();
    host.responder = new Constructed();
  });

  afterEach(() => {
    mock.reset();
  });

  function advertise(name: string, options: Partial<ServiceOptions> = {}): CiaoService {
    const service = host.responder.createService({ name, port: 4711, type: "hap", ...options });

    void service.advertise();
    return service;
  }

  async function announced(count: number): Promise<CiaoService[]> {
    const services = Array.from({ length: count }, (_, index) => advertise("Camera " + index));

    await host.clock.advanceWithJobs(60000);
    assert.ok(services.every(({ serviceState }) => serviceState === ServiceState.ANNOUNCED));
    countFromNow();
    return services;
  }

  async function change(...present: NetworkInterface[]): Promise<void> {
    host.interfaces = present;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (host.responder as any).server.getNetworkManager().detectInterfaceChanges();
    await settle();
  }

  function drawn(seed: number): () => number {
    let last = seed;

    return () => (last = (last * 48271) % 2147483647) / 2147483647;
  }

  function drawWaits(...waits: number[]): void {
    let draws = 0;

    host.random = () => waits[draws++] ?? 0;
  }

  const namesOf = (...services: CiaoService[]): string[] => services.map(service => instance(service.getFQDN()));

  function respond(...answers: ResourceRecord[]): void {
    host.kernel.multicast(new DNSPacket({ answers, type: PacketType.RESPONSE }).encode(), { address: "192.0.2.9" }, host.interfaces[0].ipv4!);
  }

  function claim(...services: CiaoService[]): void {
    respond(...services.map(service => new SRVRecord(service.getFQDN(), "other.local.", 9999, true)));
  }

  const probeOf = (names: string[], authorities: ResourceRecord[], truncation = false): Buffer => (
    new DNSPacket({ authorities, flags: { truncation }, questions: names.map(name => new Question(name, QType.ANY)), type: PacketType.QUERY }).encode()
  );

  function hear(message: Buffer, on = eth0): void {
    host.kernel.multicast(message, { address: "192.0.2.9" }, on.ipv4!);
  }

  function contest(service: CiaoService): void {
    hear(probeOf([service.getFQDN()], [new SRVRecord(service.getFQDN(), "zzz.local.", 65535)]));
  }

  function linesTold(): [number, string][] {
    const lines: [number, string][] = [];

    for (const level of [ "log", "warn" ] as const) {
      mock.method(console, level, (line: string) => lines.push([ Date.now() - host.start, line ]));
    }
    return lines;
  }

  return Object.assign(host, {
    Constructed, advertise, announced, change, claim, contest, countFromNow, drawWaits, drawn, eth0, eth1, hear, instance, linesTold, namesOf, networkInterface,
    probeOf, respond,
  });
}
