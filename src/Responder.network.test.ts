import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import os from "os";
import type { CiaoService, ServiceOptions } from "./CiaoService.ts";
import { ServiceEvent, ServiceState } from "./CiaoService.ts";
import { DNSPacket, PacketType, QType, RType } from "./coder/DNSPacket.ts";
import { Question } from "./coder/Question.ts";
import type { AAAARecord } from "./coder/records/AAAARecord.ts";
import { ARecord } from "./coder/records/ARecord.ts";
import { CNAMERecord } from "./coder/records/CNAMERecord.ts";
import { SRVRecord } from "./coder/records/SRVRecord.ts";
import { TXTRecord } from "./coder/records/TXTRecord.ts";
import type { ResourceRecord } from "./coder/ResourceRecord.ts";
import type { MDNSServerOptions } from "./MDNSServer.ts";
import type { NetworkInterface } from "./NetworkManager.ts";
import { NetworkManager } from "./NetworkManager.ts";
import { Responder } from "./Responder.ts";
import { FakeClock, settle } from "./fake-clock.helpers.ts";
import { FakeKernel } from "./fake-sockets.helpers.ts";
import { getNetAddress } from "./util/domain-formatter.ts";

const ROUTABLE = "2001:db8::5";

/* What a change of its host's network costs a service, read from the datagrams of a Responder built by its own constructor over stand-in sockets. Every random wait
 * is its shortest, so the queries of a probe go out at 0, 250 and 500 ms, and its announcements at 751, 1751 and 3751: the first waits for the announcer's own timer,
 * which has no delay and which the clock makes a millisecond.
 */
describe("Responder, as the network of its host changes", () => {
  // The Responder built by its own constructor, as getResponder() would hand every row the same one.
  const Constructed = Responder as unknown as new (options?: MDNSServerOptions) => Responder;

  const networkInterface = (name: string, ipv4: string, more: Partial<NetworkInterface> = {}): NetworkInterface => ({
    name, loopback: name === "lo", mac: "00:00:5e:00:53:01", ip4Netmask: "255.255.255.0", ipv4, ipv4Netaddress: getNetAddress(ipv4, "255.255.255.0"), ...more,
  });
  const lo = networkInterface("lo", "127.0.0.1");
  const eth0 = networkInterface("eth0", "192.0.2.5");
  const eth1 = networkInterface("eth1", "198.51.100.5");

  type Kind = "announcement" | "goodbye" | "probe" | "update";

  let clock: FakeClock;
  let interfaces: NetworkInterface[];
  let kernel: FakeKernel;
  let responder: Responder;
  // What stands in for Math.random().
  let random: number;
  // Every datagram that left since the time the row counts from: when, on which socket, by its name, and what it is.
  let sent: { at: number; kind: Kind; on: string; packet: DNSPacket }[];
  let start: number;
  // The error a send on an address fails with, where a row has it fail.
  let refuseSend: (on: string) => string | undefined;
  // Whether sends are held, and what ends each that is.
  let holdSends: boolean;
  let heldSends: (() => void)[];
  // How long after a response of ours a repeater sends its answers again, each with a ttl of a minute at most. There is no repeater where a row sets none.
  let repeatAfter: number | undefined;
  // Whether binds are held, and the errors a join on an address fails with.
  let holding: boolean;
  let joinRefusals: Record<string, string>;

  // The packet of an update carries the TXT record and no pointer of the service's type.
  function kindOf({ answers, type }: DNSPacket): Kind {
    const records = [...answers.values()];

    if (type === PacketType.QUERY) {
      return "probe";
    }
    return records.every(({ ttl }) => ttl === 0) ? "goodbye" : records.some(record => record.type === RType.PTR) ? "announcement" : "update";
  }

  // The name of the socket that sends by an address.
  function nameOf(on: string): string {
    return on.includes(":") ? on.split("%")[1] + "/6" : interfaces.find(({ ipv4 }) => ipv4 === on)?.name ?? "no interface";
  }

  // Has another host send the records given, each with the ttl given where its own is higher.
  function hearAgain(records: Iterable<ResourceRecord>, ttl: number): void {
    const answers = Array.from(records, record => {
      const copy = record.clone();

      copy.ttl = Math.min(copy.ttl, ttl);
      return copy;
    });

    kernel.multicast(new DNSPacket({ answers, type: PacketType.RESPONSE }).encode(), { address: "192.0.2.9" }, eth0.ipv4!);
  }

  beforeEach(() => {
    clock = new FakeClock();
    heldSends = [];
    holding = false;
    holdSends = false;
    joinRefusals = {};
    random = 0;
    refuseSend = () => undefined;
    repeatAfter = undefined;
    sent = [];
    start = Date.now();
    mock.method(Math, "random", () => random);
    mock.method(os, "platform", () => "darwin");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mock.method(NetworkManager.prototype as any, "getCurrentNetworkInterfaces", async () => new Map(interfaces.map(present => [ present.name, present ])));
    kernel = new FakeKernel({
      holdBind: () => holding,
      refuseJoin: on => joinRefusals[on] === undefined ? undefined : new Error(joinRefusals[on]),
      send: ({ message, on }, done) => {
        const packet = DNSPacket.decode({ address: "192.0.2.5", family: "IPv4", port: 5353 }, message);

        sent.push({ at: Date.now() - start, kind: kindOf(packet), on: nameOf(on), packet });

        const refusal = refuseSend(on);

        if (holdSends) {
          heldSends.push(done);
        } else {
          done(refusal === undefined ? undefined : new Error(refusal));
        }

        if (repeatAfter !== undefined && packet.type === PacketType.RESPONSE) {
          setTimeout(() => hearAgain(packet.answers.values(), 60), repeatAfter);
        }
      },
    });
  });

  afterEach(() => {
    mock.reset();
  });

  function countFromNow(): void {
    sent = [];
    start = Date.now();
  }

  const create = (options: Partial<ServiceOptions> = {}): CiaoService => responder.createService({ name: "Kitchen", port: 4711, type: "hap", ...options });

  // When the advertise() call of the service that advertising() makes resolved, since the time the row counts from.
  let resolvedAt: number | undefined;

  // A host with the interfaces given and one service, just told to advertise.
  function advertising(present: NetworkInterface[], options?: Partial<ServiceOptions>, serverOptions?: MDNSServerOptions): CiaoService {
    interfaces = present;
    responder = new Constructed(serverOptions);

    const service = create(options);

    resolvedAt = undefined;
    void service.advertise().then(() => {
      resolvedAt = Date.now() - start;
    });
    return service;
  }

  // The same with the service announced, which nothing sent before counts for.
  async function announced(present: NetworkInterface[], options?: Partial<ServiceOptions>, serverOptions?: MDNSServerOptions): Promise<CiaoService> {
    const service = advertising(present, options, serverOptions);

    await clock.advanceWithJobs(3751);
    assert.equal(service.serviceState, ServiceState.ANNOUNCED);
    countFromNow();
    return service;
  }

  // Has the host hold the interfaces given, which its network manager reads at once, ahead of the next check.
  async function change(...present: NetworkInterface[]): Promise<void> {
    interfaces = present;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (responder as any).server.getNetworkManager().detectInterfaceChanges();
    await settle();
  }

  // Has the packet that leaves at a time reach no network, as the one interface off the loopback refuses it.
  function refuseAt(time: number): void {
    refuseSend = address => address === eth0.ipv4 && Date.now() - start === time ? "send ENOBUFS" : undefined;
  }

  // Ends the binds that are held, and holds none from then on.
  async function finishBinds(): Promise<void> {
    holding = false;
    kernel.opened.filter(({ boundTo }) => boundTo === undefined).forEach(socket => socket.finishBind());
    await settle();
  }

  // When the packets of a kind left on a socket.
  const times = (kind: Kind, on: string): number[] => sent.filter(packet => packet.kind === kind && packet.on === on).map(({ at }) => at);
  // The packets of an announcing step, by the time the first of them leaves.
  const step = (first: number): number[] => [ first, first + 1000, first + 3000 ];
  // The probe and the announcement a service is published with, by the time the first query leaves, and by that of the first announcement where it waits until the
  // packet that announced the service last is a second old (RFC 6762 6).
  const published = (at: number, first = at + 751): Record<string, number[]> => ({ announcement: step(first), probe: [ at, at + 250, at + 500 ] });
  const on = (name: string): Record<string, number[]> => ({ announcement: times("announcement", name), probe: times("probe", name) });
  // The addresses each announcement on a socket gives for the service.
  const announcedOn = (name: string): string[] => sent.filter(packet => packet.kind === "announcement" && packet.on === name).map(({ packet }) => (
    [...packet.answers.values()].filter(({ type }) => type === RType.A || type === RType.AAAA).map(record => (record as AAAARecord | ARecord).ipAddress).join(" ")
  ));

  it("probes a service on an interface that appears once its socket is open, however long that takes, with three queries there as elsewhere", async () => {
    const service = await announced([ lo, eth0 ]);

    holding = true;
    await change(lo, eth0, eth1);
    await clock.advanceWithJobs(1000);
    assert.deepEqual(sent, []);
    assert.equal(service.serviceState, ServiceState.ANNOUNCED);

    await finishBinds();
    await clock.advanceWithJobs(10000);
    assert.deepEqual([ on("lo"), on("eth0"), on("eth1") ], Array(3).fill(published(1000)));
    assert.equal(service.serviceState, ServiceState.ANNOUNCED);
  });

  for (const [ what, before ] of [ [ "was refused at the start", eth1 ], [ "was refused as its address moved", { ...eth1, ipv4: "198.51.100.7" } ] ] satisfies
    [string, NetworkInterface][]) {
    it("probes and announces a service on an interface whose socket " + what + " once that is open, and nowhere before", async () => {
      mock.method(console, "log", () => { /* the line on the socket being open */ });
      mock.method(console, "warn", () => { /* the line on the socket being refused */ });

      if (before === eth1) {
        joinRefusals[eth1.ipv4!] = "addMembership ENODEV";
      }
      await announced([ lo, eth0, before ]);
      if (before !== eth1) {
        joinRefusals[eth1.ipv4!] = "addMembership ENODEV";
        await change(lo, eth0, eth1);
      }
      await clock.advanceWithJobs(10000);
      assert.deepEqual(sent, []);

      joinRefusals = {};
      await clock.advanceWithJobs(30000);

      const [first] = times("probe", "eth1");

      assert.deepEqual([ on("lo"), on("eth0"), on("eth1") ], Array(3).fill(published(first)));
    });
  }

  for (const [ what, before, options, ...after ] of [
    [ "an interface that appears where it is not advertised", [ lo, eth0 ], { restrictedAddresses: ["eth0"] }, lo, eth0, eth1 ],
    [ "an address that moves where it is not advertised", [ lo, eth0, eth1 ], { restrictedAddresses: ["eth0"] }, lo, eth0, { ...eth1, ipv4: "198.51.100.7" } ],
    [ "an interface that is made again where it is not advertised", [ lo, eth0, eth1 ], { restrictedAddresses: ["eth0"] },
      lo, eth0, { ...eth1, mac: "00:00:5e:00:53:02" } ],
    [ "an interface that goes", [ lo, eth0, eth1 ], {}, lo, eth0 ],
    [ "a netmask", [ lo, eth0 ], {}, lo, { ...eth0, ip4Netmask: "255.255.0.0" } ],
    [ "an IPv6 address, its IPv6 records off", [ lo, eth0 ], { disabledIpv6: true }, lo, { ...eth0, globallyRoutableIpv6: ROUTABLE } ],
    [ "an interface that calls for no socket", [ lo, eth0 ], {}, lo, eth0, { ...eth1, ipv4: undefined, ipv6: "fe80::6" } ],
  ] satisfies [string, NetworkInterface[], Partial<ServiceOptions>, ...NetworkInterface[]][]) {
    it("sends nothing for a service that has no part in what changed: " + what, async () => {
      const service = await announced(before, options);

      await change(...after);
      await clock.advanceWithJobs(20000);
      assert.deepEqual([ sent, service.serviceState ], [ [], ServiceState.ANNOUNCED ]);
    });
  }

  it("announces every record again without an address that went, as one announcing step and with no probe (RFC 6762 8.4)", async () => {
    const service = await announced([ lo, { ...eth0, globallyRoutableIpv6: ROUTABLE, ipv6: "fe80::5" }, eth1 ]);

    await change(lo, { ...eth0, ipv6: "fe80::5" }, eth1);
    await clock.advanceWithJobs(20000);
    // The announcement before ended as the address went, and the step leaves a second after it, so each record is a second old when it is multicast again.
    assert.deepEqual([ on("lo"), on("eth0"), on("eth1") ], Array(3).fill({ announcement: step(1000), probe: [] }));
    // The link-local address carries the cache-flush bit, which takes the routable one, of the same name and type, out of every cache (RFC 6762 10.2).
    assert.deepEqual(announcedOn("eth0"), Array(3).fill("192.0.2.5 fe80::5"));
    assert.equal([...sent.find(packet => packet.on === "eth0")!.packet.answers.values()].find(({ type }) => type === RType.AAAA)!.flushFlag, true);
    assert.equal(service.serviceState, ServiceState.ANNOUNCED);
  });

  it("probes and announces a service once when an address took the place of another, which the announcement no longer holds", async () => {
    await announced([ lo, eth0 ]);
    await change(lo, { ...eth0, ipv4: "192.0.2.7" });
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ on("lo"), on("eth0") ], Array(2).fill(published(0, 1000)));
    assert.deepEqual(announcedOn("eth0"), Array(3).fill("192.0.2.7"));
  });

  for (const [ moment, at, updates ] of [
    [ "waiting", 20, [] ], [ "about to send its first packet", 50, [51] ], [ "under way", 500, [51] ],
  ] satisfies [string, number, number[]][]) {
    it("announces a TXT set and an address that went in one step of every record, when the step of the set is " + moment, async () => {
      const service = await announced([ lo, { ...eth0, globallyRoutableIpv6: ROUTABLE } ], { txt: { a: "1" } });

      // The announcement before is over for a second by now, so nothing but the step of the set can hold the address back.
      await clock.advanceWithJobs(1000);
      countFromNow();
      service.updateTxt({ a: "2" });
      await clock.advanceWithJobs(at);
      await change(lo, eth0);
      await clock.advanceWithJobs(20000);
      // An update that is waiting takes the address with it, and one that has begun gives way to a step of its own, a second after its packet.
      assert.deepEqual([ times("update", "eth0"), on("eth0") ], [ updates, { announcement: step(updates.length > 0 ? updates[0] + 1000 : 51), probe: [] } ]);
      assert.deepEqual([ announcedOn("eth0"), service.txtUnannounced, service.addressesUnannounced ], [ Array(3).fill("192.0.2.5"), false, false ]);
    });
  }

  it("has an address that goes while the service is first announced left out of the packets that follow, and announced away once more after them", async () => {
    advertising([ lo, { ...eth0, globallyRoutableIpv6: ROUTABLE } ]);
    await clock.advanceWithJobs(1000);
    await change(lo, eth0);
    await clock.advanceWithJobs(20000);
    // The step waited for the last announcement and follows it by a second, so each record is a second old when it is multicast again (RFC 6762 6).
    assert.deepEqual(on("eth0"), { announcement: [ 751, 1751, 3751, 4752, 5752, 7752 ], probe: [ 0, 250, 500 ] });
    assert.deepEqual(announcedOn("eth0"), [ "192.0.2.5 " + ROUTABLE, ...Array(5).fill("192.0.2.5") ]);
  });

  // The records that packets on a socket multicast twice within a second, each with the two times (RFC 6762 6).
  function repeatedTooSoon(name: string): string[] {
    const left = new Map<string, number>();
    const repeated: string[] = [];

    for (const { at, packet } of sent.filter(({ kind, on }) => kind !== "probe" && on === name)) {
      for (const record of [ ...packet.answers.values(), ...packet.additionals.values() ].map(record => record.asString())) {
        if (at - (left.get(record) ?? -Infinity) < 1000) {
          repeated.push(record + " at " + left.get(record) + " and at " + at);
        }
        left.set(record, at);
      }
    }
    return repeated;
  }

  const withRoutable = { ...eth0, globallyRoutableIpv6: ROUTABLE };
  const interfaceAppearsAt = (at: number) => async (): Promise<void> => {
    await clock.advanceWithJobs(at);
    await change(lo, withRoutable, eth1);
  };

  for (const [ what, upset, announcing ] of [
    [ "an address goes 9 ms after the last packet of its announcement", async () => {
      await clock.advanceWithJobs(3760);
      await change(lo, eth0);
    }, [ 751, 1751, 3751, ...step(4751) ] ],
    [ "an address goes 49 ms after the last packet of the step for a TXT set", async service => {
      await clock.advanceWithJobs(8000);
      service.updateTxt({ a: "2" });
      await clock.advanceWithJobs(3100);
      await change(lo, eth0);
    }, [ 751, 1751, 3751, 8051, 9051, 11051, ...step(12051) ] ],
    [ "an interface appears 9 ms after the first packet of its announcement", interfaceAppearsAt(760), [ 751, ...step(1751) ] ],
    [ "an interface appears 9 ms after the second packet of its announcement", interfaceAppearsAt(1760), [ 751, 1751, ...step(2751) ] ],
    [ "an interface appears 9 ms after the last packet of its announcement", interfaceAppearsAt(3760), [ 751, 1751, 3751, ...step(4751) ] ],
  ] satisfies [string, (service: CiaoService) => Promise<void>, number[]][]) {
    it("multicasts no record of a service again within a second, and announces it as soon as that is over, when " + what, async () => {
      const service = advertising([ lo, withRoutable ], { txt: { a: "1" } });

      await upset(service);
      await clock.advanceWithJobs(20000);
      assert.deepEqual(sent.filter(({ kind, on }) => kind !== "probe" && on === "eth0").map(({ at }) => at), announcing);
      assert.deepEqual([ "lo", "eth0", "eth1" ].flatMap(repeatedTooSoon), []);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
    });
  }

  it("announces an address that goes after a packet that corrected a ttl a second after that packet", async () => {
    const service = await announced([ lo, withRoutable ]);
    const lowTTL = new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), service.getHostname(), 4711, true, 10)], type: PacketType.RESPONSE });

    await clock.advanceWithJobs(2000);
    countFromNow();
    kernel.multicast(lowTTL.encode(), { address: "192.0.2.9" }, "192.0.2.5");
    await clock.advanceWithJobs(100);
    await change(lo, eth0);
    await clock.advanceWithJobs(20000);
    assert.deepEqual(times("announcement", "eth0"), [ 0, ...step(1000) ]);
  });

  it("corrects its ttls once a second and no more on a network where a repeater sends every packet again with its ttls cut", async () => {
    repeatAfter = 20;
    advertising([ lo, eth0 ]);
    await clock.advanceWithJobs(10000);
    assert.deepEqual(times("announcement", "eth0"), [ 751, 1751, 3751, 4751, 5751, 6751, 7751, 8751, 9751 ]);
    assert.deepEqual([ "lo", "eth0" ].flatMap(repeatedTooSoon), []);
  });

  it("answers however many ttls are heard too low within a second with one packet, a second after the last one that announced the service", async () => {
    const service = await announced([ lo, eth0 ]);

    for (let heard = 0; heard < 8; heard++) {
      await clock.advanceWithJobs(100);
      hearAgain([service.srvRecord()], 10);
    }
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ times("announcement", "eth0"), service.serviceState ], [ [1000], ServiceState.ANNOUNCED ]);
  });

  for (const [ what, begin, last ] of [
    [ "the last packet of a first announcement", async () => advertising([ lo, eth0 ], { txt: { a: "1" } }), 3751 ],
    [ "the last packet of the step of a TXT set", async () => {
      const service = await announced([ lo, eth0 ], { txt: { a: "1" } });

      service.updateTxt({ a: "2" });
      return service;
    }, 3051 ],
    [ "the packet that corrects another ttl", async () => {
      const service = await announced([ lo, eth0 ], { txt: { a: "1" } });

      hearAgain([service.srvRecord()], 10);
      return service;
    }, 1000 ],
  ] satisfies [string, () => Promise<CiaoService>, number][]) {
    it("corrects a ttl that is heard while " + what + " is being sent with a packet of its own, a second after that one", async () => {
      const service = await begin();

      await clock.advanceWithJobs(last - 1);
      holdSends = true;
      await clock.advanceWithJobs(1);
      hearAgain([service.srvRecord()], 0);
      countFromNow();
      holdSends = false;
      heldSends.splice(0).forEach(done => done());
      await clock.advanceWithJobs(20000);
      assert.deepEqual([ times("announcement", "eth0"), service.serviceState ], [ [1000], ServiceState.ANNOUNCED ]);
    });
  }

  it("carries a record another host says goodbye for with the next packet of a first announcement, and sends no packet more", async () => {
    const service = advertising([ lo, eth0 ]);

    await clock.advanceWithJobs(1900);
    hearAgain([service.srvRecord()], 0);
    await clock.advanceWithJobs(20000);
    assert.deepEqual(on("eth0"), published(0));
  });

  // An update takes over the one packet that corrects a ttl, and waits for any step, as other hosts are owed each packet of those.
  for (const [ what, begin, first ] of [
    [ "a first announcement", async () => advertising([ lo, eth0 ], { txt: { a: "1" } }), 751 ],
    [ "the step for an address that went", async () => {
      const service = await announced([ lo, withRoutable ], { txt: { a: "1" } });

      await change(lo, eth0);
      return service;
    }, 1000 ],
  ] satisfies [string, () => Promise<CiaoService>, number][]) {
    it("sends every packet of " + what + " when a ttl is heard too low and the TXT set changes after its first", async () => {
      const service = await begin();

      await clock.advanceWithJobs(first + 100);
      hearAgain([service.srvRecord()], 10);
      service.updateTxt({ a: "2" });
      await clock.advanceWithJobs(20000);
      // The step of the set begins a second after the last of them, once a timer without a delay has run, which the clock makes a millisecond.
      assert.deepEqual([ times("announcement", "eth0"), times("update", "eth0") ], [ step(first), step(first + 4001) ]);
    });
  }

  // Another host's record of a name and type of ours takes ours out of every cache that heeds its cache-flush bit (RFC 6762 10.2), though it claims nothing.
  for (const [ what, record ] of [
    [ "a goodbye for an SRV record of another host", service => new SRVRecord(service.getFQDN(), "other.local.", 9999, true, 0) ],
    [ "a goodbye for an address of another host", service => new ARecord(service.getHostname(), "192.0.2.77", true, 0) ],
    [ "a TXT record of another host", service => new TXTRecord(service.getFQDN(), [Buffer.from("a=0")], true) ],
  ] satisfies [string, (service: CiaoService) => ResourceRecord][]) {
    it("answers " + what + " under a name of an announced service with one packet of every record, and with no probe", async () => {
      const service = await announced([ lo, eth0 ], { txt: { a: "1" } });

      await clock.advanceWithJobs(5000);
      countFromNow();
      hearAgain([record(service)], 4500);
      await clock.advanceWithJobs(20000);
      assert.deepEqual([ on("eth0"), service.serviceState ], [ { announcement: [0], probe: [] }, ServiceState.ANNOUNCED ]);
    });
  }

  for (const section of [ "answers", "authorities", "additionals" ] as const) {
    it("has an announced service probed for its names again when a record among the " + section + " of a response claims one (RFC 6762 9)", async () => {
      const service = await announced([ lo, eth0 ]);
      const claim = new DNSPacket({ [section]: [new CNAMERecord(service.getFQDN(), "other.local.", true)], type: PacketType.RESPONSE });

      kernel.multicast(claim.encode(), { address: "192.0.2.9" }, eth0.ipv4!);
      await clock.advanceWithJobs(20000);
      // The probe waits out a second, and then its random wait, which has no length and which the clock makes a millisecond.
      assert.deepEqual([ on("eth0"), service.getFQDN(), service.serviceState ], [ published(1001), "Kitchen._hap._tcp.local.", ServiceState.ANNOUNCED ]);
    });
  }

  it("sends nothing ahead of the probe when one response claims the name of an announced service and says goodbye for a record of it", async () => {
    const service = await announced([ lo, eth0 ]);
    const answers = [ Object.assign(service.txtRecord(), { ttl: 0 }), new SRVRecord(service.getFQDN(), "other.local.", 9999, true) ];

    kernel.multicast(new DNSPacket({ answers, type: PacketType.RESPONSE }).encode(), { address: "192.0.2.9" }, eth0.ipv4!);
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ on("eth0"), service.serviceState ], [ published(1001), ServiceState.ANNOUNCED ]);
  });

  it("has an address that goes just ahead of the packet of every record in the step of a TXT set told of by a step of its own", async () => {
    const service = await announced([ lo, withRoutable ], { txt: { a: "1" } });

    await clock.advanceWithJobs(500);
    hearAgain([service.srvRecord()], 10);
    service.updateTxt({ a: "2" });
    await clock.advanceWithJobs(480);
    await change(lo, eth0);
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ times("announcement", "eth0"), times("update", "eth0") ], [ [ 1000, ...step(2000) ], [] ]);
  });

  it("leaves a ttl that is heard while a packet that fails is being sent to the next update", async () => {
    mock.method(console, "warn", () => { /* the line on the packet that failed */ });

    const service = await announced([ lo, eth0 ], { txt: { a: "1" } });

    hearAgain([service.srvRecord()], 10);
    await clock.advanceWithJobs(999);
    // A send that never ends times out, and the packet then reached no network.
    holdSends = true;
    await clock.advanceWithJobs(1);
    hearAgain([service.srvRecord()], 10);
    await clock.advanceWithJobs(5000);
    holdSends = false;
    assert.deepEqual([ times("announcement", "eth0"), service.restoreOwed ], [ [1000], true ]);
    service.updateTxt({ a: "2" });
    await clock.advanceWithJobs(10000);
    assert.deepEqual([ times("announcement", "eth0"), times("update", "eth0"), service.restoreOwed ], [ [ 1000, 6051 ], [ 7051, 9051 ], false ]);
  });

  // The other publishes the hostname once more as soon as its probe is through, whichever instance name it ends up with.
  for (const [ what, claims, name ] of [ [ "and heard one claim on its instance name", 1, "Kitchen" ], [ "under its next name", 2, "Kitchen (2)" ] ] satisfies
    [string, number, string][]) {
    it("keeps the address of the hostname two services share when one of them leaves while the other is probed " + what, async () => {
      const kitchen = await announced([ lo, eth0 ], { hostname: "shared" });
      const pantry = create({ hostname: "shared", name: "Pantry", port: 4712 });

      void pantry.advertise();
      await clock.advanceWithJobs(10000);
      await change(lo, eth0, eth1);
      for (let claim = 0; claim < claims; claim++) {
        await clock.advanceWithJobs(claim === 0 ? 100 : 1100);
        hearAgain([new SRVRecord(kitchen.getFQDN(), "other.local.", 9999, true)], 120);
      }
      countFromNow();
      void pantry.end();
      await clock.advanceWithJobs(10);
      assert.deepEqual(sent.filter(({ kind, on }) => kind === "goodbye" && on === "eth0").map(({ packet }) => [...packet.answers.values()].map(({ type }) => type)),
        [[ RType.PTR, RType.SRV, RType.TXT ]]);
      assert.equal(kitchen.getFQDN(), name + "._hap._tcp.local.");
    });
  }

  it("tells once of a packet correcting a ttl that cannot be built, and does not build it again", async () => {
    const warn = mock.method(console, "warn", () => { /* capture */ });
    const service = await announced([ lo, eth0 ]);
    const build = mock.method(DNSPacket, "createDNSResponsePacketsFromRRSet", () => {
      throw new Error("The packet could not be built.");
    });

    hearAgain([service.srvRecord()], 10);
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ build.mock.callCount(), service.restoreOwed, service.serviceState ], [ 1, false, ServiceState.ANNOUNCED ]);
    assert.deepEqual(warn.mock.calls.map(call => call.arguments),
      [["CIAO: [Kitchen._hap._tcp.local.] The records of the service could not be announced again: The packet could not be built."]]);
  });

  it("waits no longer than a second to correct a ttl on a host whose clock was set back by an hour", async () => {
    const service = await announced([ lo, eth0 ]);

    clock.setTimeOfDayAhead(-3600000);
    countFromNow();
    hearAgain([service.srvRecord()], 10);
    await clock.advanceWithJobs(20000);
    assert.deepEqual(times("announcement", "eth0"), [1000]);
  });

  it("waits no longer than a second to announce an address that went on a host whose clock was set back by an hour", async () => {
    await announced([ lo, withRoutable ]);
    clock.setTimeOfDayAhead(-3600000);
    countFromNow();
    await change(lo, eth0);
    await clock.advanceWithJobs(20000);

    const announcing = times("announcement", "eth0");

    // The 50 ms that an update waits for further ones come first.
    assert.equal(announcing[0], 1050);
    assert.deepEqual(announcing, step(announcing[0]));
  });

  // RFC 6762 8.1 has a name probed with three queries, 250 ms apart, on each link. An announcement is two responses or more, a second apart (8.3).
  for (const [ at, queries ] of [ [ 100, [0] ], [ 300, [ 0, 250 ] ], [ 600, [ 0, 250, 500 ] ] ] satisfies [number, number[]][]) {
    it("starts a probe over for an interface that appears " + at + " ms into it, with its caller waiting on", async () => {
      const service = advertising([ lo, eth0 ]);

      await clock.advanceWithJobs(at);
      await change(lo, eth0, eth1);
      await clock.advanceWithJobs(749);
      assert.deepEqual([ resolvedAt, service.serviceState ], [ undefined, ServiceState.PROBING ]);

      await clock.advanceWithJobs(20000);
      assert.deepEqual([ on("eth1"), on("eth0") ], [ published(at), { ...published(at), probe: [ ...queries, ...published(at).probe ] } ]);
      assert.deepEqual([ resolvedAt, service.serviceState ], [ at + 750, ServiceState.ANNOUNCED ]);
    });
  }

  for (const [ at, responses, first ] of [ [ 800, [751], 1751 ], [ 2000, [ 751, 1751 ], 2751 ], [ 3700, [ 751, 1751 ], 4451 ] ] satisfies [number, number[], number][]) {
    it("starts a first announcement over with a probe for an interface that appears at " + at + " ms, and says no goodbye", async () => {
      const service = advertising([ lo, eth0 ]);

      await clock.advanceWithJobs(at);
      await change(lo, eth0, eth1);
      await clock.advanceWithJobs(20000);
      assert.deepEqual(on("eth1"), published(at, first));
      assert.deepEqual(on("eth0"), { announcement: [ ...responses, ...step(first) ], probe: [ 0, 250, 500, ...published(at).probe ] });
      assert.deepEqual([ times("goodbye", "eth0"), resolvedAt, service.serviceState ], [ [], 750, ServiceState.ANNOUNCED ]);
    });
  }

  it("starts a first announcement over while its last packet is being sent, whose end changes nothing", async () => {
    const service = advertising([ lo, eth0 ]);

    await clock.advanceWithJobs(3700);
    holdSends = true;
    await clock.advanceWithJobs(60);
    holdSends = false;
    await change(lo, eth0, eth1);
    heldSends.splice(0).forEach(done => done());
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ on("eth1"), service.serviceState ], [ published(3760, 4751), ServiceState.ANNOUNCED ]);
  });

  it("starts the probe of each service over at once for an interface that appears", async () => {
    advertising([ lo, eth0 ]);
    void create({ name: "Pantry" }).advertise();
    await clock.advanceWithJobs(300);
    await change(lo, eth0, eth1);
    await clock.advanceWithJobs(20000);

    const probed = sent.filter(packet => packet.kind === "probe" && packet.on === "eth1")
      .map(({ at, packet }) => [ at, [...packet.questions.values()][0].name.split(".")[0] ]);

    assert.deepEqual(probed, [ 300, 550, 800 ].flatMap(at => [ [ at, "Kitchen" ], [ at, "Pantry" ] ]));
  });

  it("probes and announces a service on an interface it is restricted to that appears while it is being probed on another", async () => {
    advertising([ lo, eth0 ], { restrictedAddresses: [ "eth0", "eth1" ] });
    await clock.advanceWithJobs(300);
    await change(lo, eth0, eth1);
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ on("lo"), on("eth0") ], [ { announcement: [], probe: [] }, { ...published(300), probe: [ 0, 250, ...published(300).probe ] } ]);
    // The service is advertised there by the records it holds, so they were built anew ahead of the probe.
    assert.deepEqual(on("eth1"), published(300));
  });

  it("goes on with the probe of a service that has no part in what changed", async () => {
    advertising([ lo, eth0 ], { restrictedAddresses: ["eth0"] });
    await clock.advanceWithJobs(300);
    await change(lo, eth0, eth1);
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ on("eth0"), on("eth1") ], [ published(0), { announcement: [], probe: [] } ]);
  });

  it("leaves the random wait ahead of a first query as it is, as that query goes out on the interface that appeared too", async () => {
    random = 0.8;
    advertising([ lo, eth0 ]);
    await clock.advanceWithJobs(100);
    await change(lo, eth0, eth1);
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ on("eth0"), on("eth1") ], Array(2).fill(published(200)));
  });

  const claimOf = (service: CiaoService): DNSPacket => (
    new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), "zzz.local.", 9, true)], type: PacketType.RESPONSE })
  );

  for (const [ what, name, packetsFor ] of [
    [ "a lost tiebreak", "Kitchen", service => [new DNSPacket({
      authorities: [new SRVRecord(service.getFQDN(), "zzz.local.", 65535, true)], questions: [new Question(service.getFQDN(), QType.ANY)], type: PacketType.QUERY,
    })] ],
    [ "a first claim", "Kitchen", service => [claimOf(service)] ],
    [ "a rename", "Kitchen (2)", service => [ claimOf(service), claimOf(service) ] ],
  ] satisfies [string, string, (service: CiaoService) => DNSPacket[]][]) {
    it("does not cut short the second a probe waits after " + what + " when an interface appears in it (RFC 6762 8.2)", async () => {
      const service = advertising([ lo, eth0 ]);
      const names = mock.fn();
      const queries = [ 0, 250 ];

      service.on(ServiceEvent.NAME_CHANGED, names);
      await clock.advanceWithJobs(300);
      // Each packet comes 50 ms after a query and ends the attempt, and the next one begins a second later.
      for (const packet of packetsFor(service)) {
        await clock.advanceWithJobs(queries.at(-1)! + 50 - (Date.now() - start));
        kernel.multicast(packet.encode(), { address: "192.0.2.9" }, "192.0.2.5");
        queries.push(queries.at(-1)! + 1050);
      }

      const next = queries.pop()!;

      await clock.advanceWithJobs(200);
      await change(lo, eth0, eth1);
      await clock.advanceWithJobs(20000);
      assert.deepEqual([ on("eth1"), times("probe", "eth0") ], [ published(next), [ ...queries, ...published(next).probe ] ]);
      assert.deepEqual([ service.getFQDN(), names.mock.callCount() ], [ name + "._hap._tcp.local.", name === "Kitchen" ? 0 : 1 ]);
    });
  }

  // The names the listeners of a service are told of from now on, a hostname among them.
  function namesTold(service: CiaoService): string[] {
    const told: string[] = [];

    service.on(ServiceEvent.NAME_CHANGED, name => told.push(name));
    service.on(ServiceEvent.HOSTNAME_CHANGED, hostname => told.push("hostname " + hostname));
    return told;
  }

  // RFC 6762 9 has a host that finds its name taken probe for another, and whoever keeps a service's name hears of the new one from these events alone.
  for (const [ what, upset, probes ] of [
    [ "a query under it reached no network, and the probe is tried again", async () => {
      refuseAt(2400);
      await clock.advanceWithJobs(3000);
    }, [ 2400, 4401, 4651, 4901 ] ],
    [ "the probe under it is started over for an interface that appears", async () => {
      await clock.advanceWithJobs(1300);
      await change(lo, eth0, eth1);
    }, [ 2400, 2650, 2700, 2950, 3200 ] ],
  ] satisfies [string, () => Promise<void>, number[]][]) {
    it("tells the listeners of a renamed service of each new name once when " + what, async () => {
      const service = advertising([ lo, eth0 ]);
      const told = namesTold(service);

      // The second claim, in the next attempt, takes the names.
      for (const passed of [ 300, 1100 ]) {
        await clock.advanceWithJobs(passed);
        kernel.multicast(new DNSPacket({
          answers: [ new SRVRecord(service.getFQDN(), "zzz.local.", 9, true), new ARecord(service.getHostname(), "192.0.2.77", true) ], type: PacketType.RESPONSE,
        }).encode(), { address: "192.0.2.9" }, "192.0.2.5");
      }
      await upset();
      // No probe has found the name free by now.
      assert.deepEqual(told, []);
      await clock.advanceWithJobs(20000);
      assert.deepEqual(times("probe", "eth0"), [ 0, 250, 1300, ...probes ]);
      assert.deepEqual([ told, service.serviceState ], [ [ "Kitchen (2)", "hostname Kitchen-(2)" ], ServiceState.ANNOUNCED ]);

      // The next probe that succeeds has nothing more to tell.
      await change(lo, { ...eth0, ipv4: "192.0.2.7" });
      await clock.advanceWithJobs(20000);
      assert.deepEqual([ times("probe", "eth0").length, told.length ], [ probes.length + 6, 2 ]);
    });
  }

  it("tells the listeners of a service that met no conflict nothing when its probe is tried again", async () => {
    const service = advertising([ lo, eth0 ]);
    const told = namesTold(service);

    refuseAt(250);
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ times("probe", "eth0"), told, service.serviceState ], [ [ 0, 250, 2251, 2501, 2751 ], [], ServiceState.ANNOUNCED ]);
  });

  // A service counts as advertised once a packet has left for others to hear, and on a host without a network once one has left on the loopback.
  for (const [ what, present, options, setUp ] of [
    [ "one interface off the loopback works and another fails", [ lo, eth0, eth1 ], {}, () => {
      refuseSend = address => address === eth0.ipv4 ? "send ENOBUFS" : undefined;
    } ],
    [ "the loopback is all there is to send on", [lo], {}, () => undefined ],
    [ "the loopback is all there is to send on, beside an interface that calls for no socket", [ lo, { ...eth0, ipv4: undefined, ipv6: "fe80::5" } ], {},
      () => undefined ],
    [ "the service is restricted to the loopback", [ lo, eth0 ], { restrictedAddresses: ["lo"] }, () => undefined ],
  ] satisfies [string, NetworkInterface[], Partial<ServiceOptions>, () => void][]) {
    it("reads a service as advertised after its first probe when " + what, async () => {
      setUp();

      const service = advertising(present, options);

      await clock.advanceWithJobs(20000);
      assert.deepEqual([ resolvedAt, service.serviceState ], [ 750, ServiceState.ANNOUNCED ]);
    });
  }

  for (const [ what, reason, options, setUp, mend ] of [
    [ "its one interface off the loopback fails with an error that is kept off the console", "eth0: send ENETUNREACH", {}, () => {
      refuseSend = address => address === eth0.ipv4 ? "send ENETUNREACH" : undefined;
    }, async () => {
      refuseSend = () => undefined;
    } ],
    [ "each interface fails with an error that is told", "eth0: send ENOBUFS", {}, () => {
      refuseSend = () => "send ENOBUFS";
    }, async () => {
      refuseSend = () => undefined;
    } ],
    [ "the socket of its one interface off the loopback is not open", "eth0: The socket is not open.", {}, () => {
      joinRefusals[eth0.ipv4!] = "addMembership ENODEV";
    }, async () => {
      joinRefusals = {};
      await change(lo, eth0, eth1);
    } ],
    [ "the interface it is restricted to is not there", "there is no interface to send on yet, or none with an address that the service is restricted to.",
      { restrictedAddresses: ["eth1"] }, () => undefined, () => change(lo, eth0, eth1) ],
    [ "the address it is restricted to is not the first of its interface", "or none with an address that the service is restricted to.",
      { restrictedAddresses: ["192.0.2.6"] }, () => {
        mock.method(NetworkManager, "resolveInterface", () => "eth0");
      }, () => change(lo, { ...eth0, ipv4: "192.0.2.6" }) ],
  ] satisfies [string, string, Partial<ServiceOptions>, () => void, () => Promise<void>][]) {
    it("waits to read a service as advertised while " + what + ", with one line on the console that says why and one when it is", async () => {
      const lines: string[] = [];

      for (const level of [ "log", "warn" ] as const) {
        mock.method(console, level, (line: string) => lines.push(line));
      }
      setUp();

      const service = advertising([ lo, eth0 ], options);

      await clock.advanceWithJobs(20000);

      const about = lines.filter(line => line.includes(service.getFQDN()));

      assert.deepEqual([ resolvedAt, about.length ], [ undefined, 1 ]);
      assert.match(about[0],
        /Failed probing 5 times in a row, so the service is not advertised\. It is retried every 2 seconds\. Last reason: The probe reached no network/);
      assert.ok(about[0].includes(reason));

      // The retry comes at every second even second, and the probe takes 750 ms.
      await mend();
      await clock.advanceWithJobs(20000);
      assert.ok(resolvedAt! <= 22751);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
      assert.deepEqual(lines.filter(line => line.includes(service.getFQDN())).slice(1), ["CIAO: [" + service.getFQDN() + "] The service is advertised now."]);
    });
  }

  it("probes a service anew on a host that had the loopback alone, once an interface comes", async () => {
    await announced([lo]);
    await change(lo, eth0);
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ on("lo"), on("eth0") ], Array(2).fill(published(0, 1000)));
  });

  // A goodbye withdraws nothing where nobody is there to hear it, and whoever ends a process waits on these promises.
  for (const [ what, leave, shutdown, lineCount ] of [
    [ "every interface is gone", () => change(), "resolved", 0 ],
    [ "the network is out of reach", async () => {
      refuseSend = () => "send ENETUNREACH";
    }, "resolved", 0 ],
    [ "the one interface off the loopback is down", async () => {
      refuseSend = address => address === eth0.ipv4 ? "send ENETDOWN" : undefined;
    }, "resolved", 0 ],
    [ "every send meets a fault", async () => {
      refuseSend = () => "send ENOBUFS";
    }, "rejected", 1 ],
    [ "every send off the loopback meets a fault", async () => {
      refuseSend = address => address === eth0.ipv4 ? "send ENOBUFS" : undefined;
    }, "rejected", 1 ],
    [ "no send ever ends", async () => {
      holdSends = true;
    }, "rejected", 1 ],
  ] satisfies [string, () => Promise<void>, string, number][]) {
    it("has shutdown() " + (shutdown === "resolved" ? "resolve" : "reject") + " and destroy() resolve when " + what, async () => {
      const outcomes: string[] = [];
      const lines = [ "error", "log", "warn" ].map(level => mock.method(console, level as "error" | "log" | "warn", () => { /* capture */ }));
      const settled = (promise: Promise<void>): void => void promise.then(() => outcomes.push("resolved"), () => outcomes.push("rejected"));

      await announced([ lo, eth0 ]);
      await leave();
      settled(responder.shutdown());
      await clock.advanceWithJobs(1000);
      assert.deepEqual([ outcomes, lines.map(line => line.mock.callCount()) ], [ [shutdown], [ 0, 0, 0 ] ]);

      holdSends = false;
      refuseSend = () => undefined;

      const service = await announced([ lo, eth0 ]);

      await leave();
      settled(service.destroy());
      await clock.advanceWithJobs(1000);
      assert.deepEqual([ outcomes[1], lines.map(line => line.mock.callCount()) ], [ "resolved", [ 0, lineCount, 0 ] ]);
    });
  }

  it("resolves the advertise() of a service that is withdrawn while it waits for its interface, and says nothing of it", async () => {
    const service = advertising([ lo, eth0 ], { restrictedAddresses: ["eth1"] });
    let destroyed = false;

    await clock.advanceWithJobs(3000);
    void service.destroy().then(() => {
      destroyed = true;
    });
    await clock.advanceWithJobs(0);
    assert.deepEqual([ destroyed, resolvedAt ], [ true, 3000 ]);
    await clock.advanceWithJobs(20000);
    assert.deepEqual(sent, []);
  });

  // Each kind of announcing step, up to the wait ahead of its first packet, with the time that packet leaves and what it is.
  const steps: [string, () => Promise<CiaoService>, number, Kind][] = [
    [ "a first announcement", async () => {
      const service = advertising([ lo, eth0 ], { txt: { a: "1" } });

      await clock.advanceWithJobs(750);
      return service;
    }, 751, "announcement" ],
    [ "the step of a TXT set", async () => {
      const service = await announced([ lo, eth0 ], { txt: { a: "1" } });

      service.updateTxt({ a: "2" });
      return service;
    }, 51, "update" ],
    [ "the step for an address that went", async () => {
      const service = await announced([ lo, { ...eth0, globallyRoutableIpv6: ROUTABLE } ], { txt: { a: "1" } });

      await change(lo, eth0);
      return service;
    }, 1000, "announcement" ],
  ];

  for (const [ what, begin, first, kind ] of steps) {
    it("goes on with " + what + " when its first packet reaches no network, and has nothing left to announce once the others have", async () => {
      const lines = [ "log", "warn" ].map(level => mock.method(console, level as "log" | "warn", () => { /* capture */ }));
      const service = await begin();
      const probes = times("probe", "eth0");

      refuseAt(first);
      await clock.advanceWithJobs(20000);
      assert.deepEqual([ times(kind, "eth0"), times("probe", "eth0") ], [ step(first), probes ]);
      assert.deepEqual([ service.serviceState, service.txtUnannounced, service.addressesUnannounced ], [ ServiceState.ANNOUNCED, false, false ]);
      assert.deepEqual(lines.map(line => line.mock.callCount()), [ 0, 0 ]);
    });
  }

  for (const [ what, begin, first, kind ] of steps) {
    // The first announcement alone follows a probe, so its first packet alone leaves at this time.
    const isFirst = first === 751;

    it("ends " + what + " with its last packet when none of them reached a network, and " + (isFirst ? "probes again 2 s later" : "owes what it carried"), async () => {
      mock.method(console, "log", () => { /* the line on the step that failed */ });

      const service = await begin();
      const probes = times("probe", "eth0");

      refuseSend = address => address === eth0.ipv4 ? "send ENOBUFS" : undefined;
      await clock.advanceWithJobs(4000);
      refuseSend = () => undefined;
      assert.deepEqual(times(kind, "eth0"), step(first));

      await clock.advanceWithJobs(20000);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);

      if (isFirst) {
        // The retry's own wait ahead of its first query has no length, which the clock makes a millisecond.
        assert.deepEqual(on("eth0"), { announcement: [ 751, 1751, 3751, ...published(5752).announcement ], probe: [ ...probes, ...published(5752).probe ] });
      } else {
        assert.deepEqual([ times(kind, "eth0").length, times("probe", "eth0") ], [ 3, probes ]);
        assert.deepEqual([ service.txtUnannounced, service.addressesUnannounced ], [ true, kind === "announcement" ]);
      }
    });
  }

  it("has a set that changes after a packet that reached no network carried by the next one, with no step of its own", async () => {
    const service = advertising([ lo, eth0 ], { txt: { a: "1" } });

    await clock.advanceWithJobs(750);
    refuseSend = address => address === eth0.ipv4 ? "send ENETUNREACH" : undefined;
    await clock.advanceWithJobs(250);
    refuseSend = () => undefined;
    service.updateTxt({ a: "2" });
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ on("eth0"), times("update", "eth0"), service.txtUnannounced ], [ published(0), [], false ]);
  });

  it("owes an update that met no network to the next one, and prints nothing of it, nor of a ttl it could not correct", async () => {
    const lines = [ "log", "warn" ].map(level => mock.method(console, level as "log" | "warn", () => { /* capture */ }));
    const service = await announced([ lo, eth0 ], { txt: { a: "1" } });
    const lowTTL = new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), service.getHostname(), 4711, true, 10)], type: PacketType.RESPONSE });

    // The packet that corrects a ttl waits until the last one that announced the service is a second old.
    await clock.advanceWithJobs(1000);
    countFromNow();
    refuseSend = () => "send ENETUNREACH";
    // A record of the service heard with a low ttl is answered with a single packet of every record.
    kernel.multicast(lowTTL.encode(), { address: "192.0.2.9" }, "192.0.2.5");
    await clock.advanceWithJobs(1000);
    assert.deepEqual(times("announcement", "eth0"), [0]);

    service.updateTxt({ a: "2" });
    await clock.advanceWithJobs(5000);
    assert.deepEqual([ service.txtUnannounced, lines.map(line => line.mock.callCount()) ], [ true, [ 0, 0 ] ]);

    refuseSend = () => undefined;
    countFromNow();
    service.updateTxt({ a: "2" });
    await clock.advanceWithJobs(5000);
    assert.deepEqual(times("update", "eth0"), step(51));
  });

  it("owes the step that failed for an address that went to the next update, which then carries every record", async () => {
    const log = mock.method(console, "log", () => { /* the line on the step that failed */ });
    const service = await announced([ lo, { ...eth0, globallyRoutableIpv6: ROUTABLE } ], { txt: { a: "1" } });

    refuseSend = () => "send ENOBUFS";
    await change(lo, eth0);
    await clock.advanceWithJobs(5000);
    assert.deepEqual([ log.mock.callCount(), times("announcement", "eth0"), service.addressesUnannounced ], [ 1, step(1000), true ]);

    refuseSend = () => undefined;
    countFromNow();
    service.updateTxt({ a: "2" });
    await clock.advanceWithJobs(20000);
    assert.deepEqual([ on("eth0"), times("update", "eth0") ], [ { announcement: step(51), probe: [] }, [] ]);
  });
});
