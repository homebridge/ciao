import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import os from "os";
import type { CiaoService, ServiceOptions } from "./CiaoService.ts";
import { ServiceEvent, ServiceState } from "./CiaoService.ts";
import { DNSPacket, PacketType, QType, RType } from "./coder/DNSPacket.ts";
import type { AAAARecord } from "./coder/records/AAAARecord.ts";
import type { ARecord } from "./coder/records/ARecord.ts";
import { SRVRecord } from "./coder/records/SRVRecord.ts";
import { Question } from "./coder/Question.ts";
import type { MDNSServerOptions } from "./MDNSServer.ts";
import type { NetworkInterface } from "./NetworkManager.ts";
import { NetworkManager } from "./NetworkManager.ts";
import { Responder } from "./Responder.ts";
import { FakeClock } from "./fake-clock.helpers.ts";
import type { Delivery } from "./fake-sockets.helpers.ts";
import { EVERY_ADDRESS, FakeKernel } from "./fake-sockets.helpers.ts";
import { getNetAddress } from "./util/domain-formatter.ts";

/* What a host with more than one interface answers and hears of itself, read from the datagrams of a Responder built by its own constructor over stand-in
 * sockets. The kernel behind them hands a datagram on by the rule of the platform a row names: Linux gives a multicast one to every socket and a direct one to
 * the socket bound last, where macOS goes by the interface a socket joined the group on and by the socket bound first.
 */
describe("Responder, on a host with more than one interface", () => {
  // The Responder built by its own constructor, as getResponder() would hand every row the same one.
  const Constructed = Responder as unknown as new (options?: MDNSServerOptions) => Responder;

  const networkInterface = (name: string, ipv4: string, ipv6?: string, ip4Netmask = "255.255.255.0"): NetworkInterface => ({
    name, loopback: name === "lo", mac: "00:00:5e:00:53:01", ip4Netmask, ipv4, ipv4Netaddress: getNetAddress(ipv4, ip4Netmask), ipv6,
  });
  const lo = networkInterface("lo", "127.0.0.1", undefined, "255.0.0.0");
  // The network the other hosts of a row are on, twice, and one that only containers of this host are on.
  const eth0 = networkInterface("eth0", "192.0.2.5", "fe80::5");
  const eth1 = networkInterface("eth1", "192.0.2.6", "fe80::6");
  const docker0 = networkInterface("docker0", "198.51.100.1", "fe80::d");

  // A response the host sent: the interface it left on, where it was sent, and the addresses it gives for the service.
  type Answer = [ on: string, to: string, addresses: string ];

  let clock: FakeClock;
  let kernel: FakeKernel;
  let answers: Answer[];
  let probes: number;
  // The error a bind to an address, or a join on one, fails with, where a row sets one.
  let refusals: Record<string, Error>;
  let joinRefusals: Record<string, Error>;

  beforeEach(() => {
    answers = [];
    clock = new FakeClock();
    probes = 0;
    refusals = {};
    joinRefusals = {};
    mock.method(Math, "random", () => 0);
  });

  afterEach(() => {
    mock.reset();
  });

  /* A Responder on a host with the interfaces given, read again at each check of the network, so a row changes the host by changing the list. A multicast
   * datagram it sends on one comes back on that interface at once, as multicast loopback is on, and a while later on every other interface of the same network.
   */
  function startHost(delivery: Delivery, interfaces: NetworkInterface[], options?: MDNSServerOptions): Responder {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mock.method(NetworkManager.prototype as any, "getCurrentNetworkInterfaces", async () => new Map(interfaces.map(present => [ present.name, present ])));
    mock.method(os, "platform", () => delivery === "linux" ? "linux" : "darwin");
    // An interface goes by its IPv4 address and by its IPv6 one, whose zone names it.
    const byAddress = (address: string): NetworkInterface => interfaces.find(({ ipv4, name }) => ipv4 === address || name === address.split("%")[1])!;

    kernel = new FakeKernel({
      carry: on => {
        const network = byAddress(on).ipv4Netaddress;

        return interfaces.filter(({ ipv4Netaddress }) => ipv4Netaddress === network)
          .map(({ ipv4, ipv6, name }) => [ on.includes(":") ? ipv6 + "%" + name : ipv4!, name === byAddress(on).name ? 0 : 200 ]);
      },
      delivery,
      refuse: address => refusals[address],
      refuseJoin: on => joinRefusals[on],
      send: ({ address, message, on }, done) => {
        const packet = DNSPacket.decode({ address: "192.0.2.5", family: "IPv4", port: 5353 }, message);

        if (packet.type === PacketType.QUERY) {
          probes++;
        } else {
          const records = [ ...packet.answers.values(), ...packet.additionals.values() ].filter(({ type }) => type === RType.A || type === RType.AAAA);

          answers.push([ byAddress(on).name + (on.includes(":") ? "/6" : ""), address, records.map(record => (record as AAAARecord | ARecord).ipAddress).join(" ") ]);
        }
        done();
      },
    });

    return new Constructed(options);
  }

  // A Responder on such a host with one service announced, which nothing it sent before counts for.
  async function startAnnounced(delivery: Delivery, interfaces: NetworkInterface[], options?: MDNSServerOptions, restrictedAddresses?: string[]): Promise<CiaoService> {
    const service = startHost(delivery, interfaces, options).createService({ name: "Kitchen", port: 4711, restrictedAddresses, type: "hap" });

    void service.advertise();
    await clock.advanceWithJobs(10000);
    assert.equal(service.serviceState, ServiceState.ANNOUNCED);
    answers = [];
    probes = 0;
    return service;
  }

  // The answers to a question for the service's SRV record, which goes out at once with the addresses of the service.
  async function answersTo(hand: (question: Buffer) => void, unicast = false): Promise<Answer[]> {
    answers = [];
    hand(new DNSPacket({ questions: [new Question("Kitchen._hap._tcp.local.", QType.SRV, unicast)], type: PacketType.QUERY }).encode());
    await clock.advanceWithJobs(1000);
    return answers;
  }

  // On a host that advertises over IPv6 alone, nothing but what its IPv6 sockets sent tells a packet of its own from another host's.
  for (const [ delivery, interfaces ] of [ [ "linux", [ lo, eth0, docker0 ] ], [ "macos", [ lo, eth0, eth1 ] ] ] satisfies [Delivery, NetworkInterface[]][]) {
    it(`takes none of the packets it sent for another host's over IPv6 alone (${delivery})`, async () => {
      const heard = [ "handleQuery", "handleResponse" ].map(handler => mock.method(Responder.prototype, handler as "handleQuery" | "handleResponse"));
      const responder = startHost(delivery, interfaces, { advertiseIpv4: false, advertiseIpv6: true });

      void responder.createService({ name: "Kitchen", port: 4711, type: "hap" }).advertise();
      await clock.advanceWithJobs(10000);
      assert.deepEqual([ probes, answers.length ], [ 6, 6 ]);
      assert.deepEqual(heard.map(handler => handler.mock.callCount()), [ 0, 0 ]);
    });
  }

  for (const [ delivery, interfaces ] of [
    [ "linux", [ lo, eth0 ] ], [ "linux", [ lo, eth0, docker0 ] ], [ "linux", [ lo, eth0, eth1 ] ], [ "macos", [ lo, eth0, docker0 ] ], [ "macos", [ lo, eth0, eth1 ] ],
  ] satisfies [Delivery, NetworkInterface[]][]) {
    const host = delivery + ": " + interfaces.map(({ name }) => name).join(", ");

    it(`takes none of the packets it sent for another host's (${host})`, async () => {
      const heard = [ "handleQuery", "handleResponse" ].map(handler => mock.method(Responder.prototype, handler as "handleQuery" | "handleResponse"));
      const responder = startHost(delivery, interfaces);
      const service = responder.createService({ name: "Kitchen", port: 4711, txt: { a: "1" }, type: "hap" });

      void service.advertise();
      await clock.advanceWithJobs(10000);
      service.updateTxt({ a: "2" });
      await clock.advanceWithJobs(10000);
      void responder.shutdown();
      await clock.advanceWithJobs(0);
      assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
      assert.deepEqual(heard.map(handler => handler.mock.callCount()), [ 0, 0 ]);
    });

    for (const [ sharing, first, second ] of [
      [ "a hostname", { hostname: "Kitchen", name: "Kitchen", type: "hap" }, { hostname: "Kitchen", name: "Pantry", type: "hap" } ],
      [ "a name, with another type", { name: "Kitchen", type: "http" }, { name: "Kitchen", type: "hap" } ],
    ] satisfies [string, ServiceOptions, ServiceOptions][]) {
      it(`keeps the names of a second service that shares ${sharing} with the first (${host})`, async () => {
        const responder = startHost(delivery, interfaces);
        const services = [ first, second ].map((options, index) => responder.createService({ ...options, port: 4711 + index }));

        for (const service of services) {
          void service.advertise();
        }
        await clock.advanceWithJobs(20000);
        assert.deepEqual(services.map(service => [ service.getFQDN(), service.getHostname(), service.serviceState ]), [ first, second ].map(({ name, type }) => [
          name + "._" + type + "._tcp.local.", "Kitchen.local.", ServiceState.ANNOUNCED,
        ]));
      });
    }
  }

  for (const delivery of [ "linux", "macos" ] satisfies Delivery[]) {
    it(`answers a question once, on the interface it came in on and with the addresses of that interface (${delivery})`, async () => {
      await startAnnounced(delivery, [ lo, eth0, docker0 ]);

      for (const [ { ipv4, ipv6, name }, querier ] of [
        [ eth0, "192.0.2.9" ], [ docker0, "198.51.100.9" ], [ eth0, "192.0.2.5" ],
      ] satisfies [NetworkInterface, string][]) {
        const ask = (port?: number) => (question: Buffer): void => kernel.multicast(question, { address: querier, port }, ipv4!);
        const addresses = ipv4 + " " + ipv6;

        assert.deepEqual(await answersTo(ask()), [[ name, "224.0.0.251", addresses ]]);
        assert.deepEqual(await answersTo(ask(), true), [[ name, querier, addresses ]]);
        assert.deepEqual(await answersTo(ask(40000)), [[ name, querier, addresses ]]);
      }
    });

    it(`answers a querier on the loopback there alone, the one place that gives the loopback's address (${delivery})`, async () => {
      await startAnnounced(delivery, [ lo, eth0, docker0 ]);

      assert.deepEqual(await answersTo(question => kernel.multicast(question, { address: "127.0.0.1", port: 40000 }, "127.0.0.1")), [[ "lo", "127.0.0.1", "127.0.0.1" ]]);
    });

    it(`answers on each of two interfaces of one network that hears a question (${delivery})`, async () => {
      await startAnnounced(delivery, [ lo, eth0, eth1 ]);

      assert.deepEqual(await answersTo(question => kernel.multicast(question, { address: "192.0.2.9" }, "192.0.2.5"), true), [
        [ "eth0", "192.0.2.9", "192.0.2.5 fe80::5" ], [ "eth1", "192.0.2.9", "192.0.2.6 fe80::6" ],
      ].slice(0, delivery === "linux" ? 2 : 1));
    });

    it(`answers a source on no network it knows from every interface that hears it but the loopback (${delivery})`, async () => {
      await startAnnounced(delivery, [ lo, eth0, docker0 ]);

      assert.deepEqual(await answersTo(question => kernel.multicast(question, { address: "203.0.113.9" }, "192.0.2.5"), true), [
        [ "eth0", "203.0.113.9", "192.0.2.5 fe80::5" ], [ "docker0", "203.0.113.9", "198.51.100.1 fe80::d" ],
      ].slice(0, delivery === "linux" ? 2 : 1));
    });

    it(`answers a question over IPv6 on the interface its source names, and one over IPv4 on no IPv6 socket (${delivery})`, async () => {
      await startAnnounced(delivery, [ lo, eth0, docker0 ], { advertiseIpv6: true });

      assert.deepEqual(await answersTo(question => kernel.multicast(question, { address: "fe80::9" }, "fe80::5%eth0"), true), [
        [ "eth0/6", "fe80::9%eth0", "192.0.2.5 fe80::5" ],
      ]);
      assert.deepEqual(await answersTo(question => kernel.multicast(question, { address: "192.0.2.9" }, "192.0.2.5"), true), [
        [ "eth0", "192.0.2.9", "192.0.2.5 fe80::5" ],
      ]);
    });

    it(`has a service restricted to an interface answer and give way to a claim on its name there alone (${delivery})`, async () => {
      const service = await startAnnounced(delivery, [ lo, eth0, docker0 ], undefined, ["eth0"]);
      const claim = new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), "other.local.", 9999, true)], type: PacketType.RESPONSE }).encode();

      assert.deepEqual(await answersTo(question => kernel.multicast(question, { address: "198.51.100.9" }, "198.51.100.1"), true), []);
      kernel.multicast(claim, { address: "198.51.100.9" }, "198.51.100.1");
      await clock.advanceWithJobs(5000);
      assert.equal(probes, 0);

      kernel.multicast(claim, { address: "192.0.2.9" }, "192.0.2.5");
      await clock.advanceWithJobs(5000);
      assert.equal(probes, 3);
    });
  }

  it("hears a device on the link it is on, whatever its address, where the kernel tells the links apart (RFC 6762 11) (macos)", async () => {
    const service = await startAnnounced("macos", [ lo, eth0, docker0 ]);
    const claim = new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), "other.local.", 9999, true)], type: PacketType.RESPONSE }).encode();

    // A device on the network of eth0 that has an address of the network docker0 is on.
    assert.deepEqual(await answersTo(question => kernel.multicast(question, { address: "198.51.100.9" }, "192.0.2.5"), true), [
      [ "eth0", "198.51.100.9", "192.0.2.5 fe80::5" ],
    ]);

    // The service gives way to its claim, and probes three times on each interface.
    kernel.multicast(claim, { address: "198.51.100.9" }, "192.0.2.5");
    await clock.advanceWithJobs(5000);
    assert.equal(probes, 9);
  });

  // A direct question is one sent to an address of the host, by unicast (RFC 6762 5.5). The loopback comes first among the interfaces of a host, and last where a
  // consumer names those to use.
  for (const interfaces of [ [ lo, eth0, docker0 ], [ eth0, docker0, lo ], [ lo, docker0, eth0 ] ]) {
    it(`answers a direct question from the interface whose address it was sent to, on Linux (${interfaces.map(({ name }) => name).join(", ")})`, async () => {
      await startAnnounced("linux", interfaces);

      for (const [ { ipv4, ipv6, name }, querier ] of [ [ eth0, "192.0.2.9" ], [ docker0, "198.51.100.9" ], [ eth0, "192.0.2.5" ], [ lo, "127.0.0.1" ] ] satisfies
        [NetworkInterface, string][]) {
        for (const port of [ 5353, 40000 ]) {
          assert.deepEqual(await answersTo(question => kernel.direct(question, { address: querier, port }, ipv4!), true), [
            [ name, querier, ipv6 ? ipv4 + " " + ipv6 : ipv4! ],
          ]);
        }
      }
    });
  }

  it("answers a direct question from another of the host's networks on that network, with the address the host holds there, on Linux", async () => {
    await startAnnounced("linux", [ lo, eth0, docker0 ]);

    for (const [ { ipv4, ipv6, name }, querier, sentTo ] of [ [ docker0, "198.51.100.9", eth0 ], [ eth0, "192.0.2.9", docker0 ] ] satisfies
      [NetworkInterface, string, NetworkInterface][]) {
      assert.deepEqual(await answersTo(question => kernel.direct(question, { address: querier }, sentTo.ipv4!), true), [[ name, querier, ipv4 + " " + ipv6 ]]);
    }
  });

  it("answers a direct question from a network the host is on twice from the interface whose address it was sent to, on Linux", async () => {
    await startAnnounced("linux", [ lo, eth0, eth1 ]);

    for (const { ipv4, ipv6, name } of [ eth0, eth1 ]) {
      assert.deepEqual(await answersTo(question => kernel.direct(question, { address: "192.0.2.9" }, ipv4!), true), [[ name, "192.0.2.9", ipv4 + " " + ipv6 ]]);
    }
  });

  for (const [ which, answering, refused ] of [ [ "the first of them", eth0, undefined ], [ "the one of them it has a socket on", eth1, eth0 ] ] satisfies
    [string, NetworkInterface, NetworkInterface | undefined][]) {
    it("answers a direct question from a network two interfaces are on, sent to the address of a third, from " + which + ", on Linux", async () => {
      if (refused) {
        joinRefusals[refused.ipv4!] = new Error("addMembership ENODEV");
        mock.method(console, "warn", () => { /* the line on the join refused */ });
      }
      await startAnnounced("linux", [ lo, docker0, eth0, eth1 ]);
      assert.deepEqual(await answersTo(question => kernel.direct(question, { address: "192.0.2.9" }, "198.51.100.1"), true), [
        [ answering.name, "192.0.2.9", answering.ipv4 + " " + answering.ipv6 ],
      ]);
    });
  }

  it("answers a direct question to a further IPv4 address of an interface from that interface, on Linux", async () => {
    const second = { ip4Netmask: "255.255.255.0", ipv4: "203.0.113.5", ipv4Netaddress: "203.0.113.0" };

    await startAnnounced("linux", [ lo, { ...eth0, otherIpv4: [second] }, docker0 ]);
    for (const querier of [ "192.0.2.9", "203.0.113.9" ]) {
      assert.deepEqual(await answersTo(question => kernel.direct(question, { address: querier }, "203.0.113.5"), true), [[ "eth0", querier, "192.0.2.5 fe80::5" ]]);
    }
  });

  it("answers a direct question to the link-local IPv6 address of an interface from that interface, on Linux", async () => {
    await startAnnounced("linux", [ lo, eth0, docker0 ], { advertiseIpv6: true });

    for (const { ipv4, ipv6, name } of [ eth0, docker0 ]) {
      // The second querier is another host that asks from a routable address, which has no zone.
      for (const [ querier, seenAs ] of [ [ "fe80::9", "fe80::9%" + name ], [ "2001:db8::9", "2001:db8::9" ] ]) {
        assert.deepEqual(await answersTo(question => kernel.direct(question, { address: querier }, ipv6 + "%" + name), true), [
          [ name + "/6", seenAs, ipv4 + " " + ipv6 ],
        ]);
      }
    }
  });

  it("answers a direct question from the loopback, to the address of another interface, on the loopback, on Linux", async () => {
    await startAnnounced("linux", [ lo, eth0, docker0 ]);

    for (const { ipv4 } of [ eth0, docker0 ]) {
      assert.deepEqual(await answersTo(question => kernel.direct(question, { address: "127.0.0.1", port: 40000 }, ipv4!), true), [[ "lo", "127.0.0.1", "127.0.0.1" ]]);
    }
  });

  it("answers a question from the network of an interface's second IPv4 address on that interface alone, on Linux", async () => {
    const second = { ip4Netmask: "255.255.255.0", ipv4: "203.0.113.5", ipv4Netaddress: "203.0.113.0" };

    await startAnnounced("linux", [ lo, { ...eth0, otherIpv4: [second] }, docker0 ]);
    assert.deepEqual(await answersTo(question => kernel.multicast(question, { address: "203.0.113.9" }, "192.0.2.5"), true), [
      [ "eth0", "203.0.113.9", "192.0.2.5 fe80::5" ],
    ]);
  });

  it("answers a direct question from no network it knows from the interface whose address it was sent to, but for the loopback, on Linux", async () => {
    await startAnnounced("linux", [ lo, eth0, docker0 ]);

    for (const { ipv4, ipv6, name } of [ eth0, docker0 ]) {
      assert.deepEqual(await answersTo(question => kernel.direct(question, { address: "203.0.113.9" }, ipv4!), true), [[ name, "203.0.113.9", ipv4 + " " + ipv6 ]]);
    }
    assert.deepEqual(await answersTo(question => kernel.direct(question, { address: "203.0.113.9" }, "127.0.0.1"), true), []);
  });

  // Has a host send a response to the address of eth0 that holds an SRV record of the service's name, with the hostname, the port and the ttl given.
  function respondDirectly(address: string, hostname: string, port: number, ttl = 120): void {
    const response = new DNSPacket({ answers: [new SRVRecord("Kitchen._hap._tcp.local.", hostname, port, true, ttl)], type: PacketType.RESPONSE });

    kernel.direct(response.encode(), { address }, "192.0.2.5");
  }

  /* A response sent to one host answers what that host asked, which an announced service did not (RFC 6762 6). No other host hears it either, so none of them loses a
   * record of ours to it. Only a socket that hears nothing but direct packets can tell, and there are those on Linux alone: on macOS a direct packet goes to the socket
   * bound first, where it reads as one sent to the group. The loopback's own drops what comes from off the host, so here that comes last.
   */
  for (const [ delivery, address, name ] of [
    [ "linux", "198.18.0.9", undefined ], [ "linux", "192.0.2.9", undefined ], [ "macos", "192.0.2.9", "Kitchen (2)" ],
  ] satisfies [Delivery, string, string | undefined][]) {
    it("has an announced service " + (name ? "give way to" : "take no notice of") + " responses " + address + " sends to the host alone (" + delivery + ")", async () => {
      const service = await startAnnounced(delivery, [ eth0, docker0, lo ]);
      const names: string[] = [];

      service.on(ServiceEvent.NAME_CHANGED, name => names.push(name));
      // The other host claims the name, and says with a ttl of zero that the service's own record is given up, until well past the probes that a claim brings about.
      for (let responses = 0; responses < 50; responses++) {
        respondDirectly(address, "other.local.", 9999);
        respondDirectly(address, "Kitchen.local.", 4711, 0);
        await clock.advanceWithJobs(100);
      }
      assert.deepEqual([ names, probes > 0, answers.length > 0 ], name ? [ [name], true, true ] : [ [], false, false ]);
    });
  }

  it("has an announced service take no notice of a response sent to the link-local address of the host alone, on Linux", async () => {
    const service = await startAnnounced("linux", [ eth0, docker0, lo ], { advertiseIpv6: true });
    const claim = new DNSPacket({ answers: [new SRVRecord(service.getFQDN(), "other.local.", 9999, true)], type: PacketType.RESPONSE });

    kernel.direct(claim.encode(), { address: "fe80::9" }, "fe80::5%eth0");
    await clock.advanceWithJobs(10000);
    assert.deepEqual([ probes, answers.length, service.serviceState ], [ 0, 0, ServiceState.ANNOUNCED ]);
  });

  // A probe asks, so a neighbor's direct response is an answer to it. One from off the networks of the host is dropped ahead of the service (RFC 6762 11).
  for (const [ address, name ] of [ [ "192.0.2.9", "Kitchen (2)" ], [ "198.18.0.9", "Kitchen" ] ]) {
    it("has a service being probed end up as " + name + " when " + address + " claims its name in a response sent to the host alone, on Linux", async () => {
      const service = startHost("linux", [ lo, eth0, docker0 ]).createService({ name: "Kitchen", port: 4711, type: "hap" });

      void service.advertise();
      await clock.advanceWithJobs(100);
      respondDirectly(address, "other.local.", 9999);
      await clock.advanceWithJobs(1100);
      respondDirectly(address, "other.local.", 9999);
      await clock.advanceWithJobs(10000);
      assert.deepEqual([ service.getFQDN(), service.serviceState ], [ name + "._hap._tcp.local.", ServiceState.ANNOUNCED ]);
    });
  }

  // macOS and Windows hand on a direct response as one sent to the group, so it has the same second chance on every platform. A query goes out on each interface.
  it("has a service being probed wait a second and keep its name when a neighbor claims it once in a response sent to the host alone, on Linux", async () => {
    const service = startHost("linux", [ lo, eth0, docker0 ]).createService({ name: "Kitchen", port: 4711, type: "hap" });

    void service.advertise();
    await clock.advanceWithJobs(100);
    respondDirectly("192.0.2.9", "other.local.", 9999);
    await clock.advanceWithJobs(10000);
    assert.deepEqual([ service.getFQDN(), service.serviceState, probes ], [ "Kitchen._hap._tcp.local.", ServiceState.ANNOUNCED, 4 * 3 ]);
  });

  it("answers no direct question from the network of an interface it has no socket on, and prints nothing, on Linux", async () => {
    const lines = [ "log", "warn" ].map(level => mock.method(console, level as "log" | "warn", () => { /* capture */ }));

    joinRefusals["198.51.100.1"] = new Error("addMembership ENODEV");
    await startAnnounced("linux", [ lo, eth0, docker0 ]);
    lines.forEach(line => line.mock.resetCalls());
    assert.deepEqual(await answersTo(question => kernel.direct(question, { address: "198.51.100.9" }, "192.0.2.5"), true), []);
    assert.deepEqual(await answersTo(question => kernel.direct(question, { address: "192.0.2.9" }, "192.0.2.5"), true), [
      [ "eth0", "192.0.2.9", "192.0.2.5 fe80::5" ],
    ]);
    assert.deepEqual(lines.map(line => line.mock.callCount()), [ 0, 0 ]);
  });

  it("goes on answering direct questions when an interface comes, moves or goes, with a receiver for each address held, on Linux", async () => {
    const interfaces = [lo];
    const service = await startAnnounced("linux", interfaces);
    const receivers = (): string[] => kernel.sockets.map(({ boundTo }) => boundTo!).filter(address => address !== EVERY_ADDRESS).sort();
    const change = async (...present: NetworkInterface[]): Promise<void> => {
      interfaces.splice(0, interfaces.length, ...present);
      await clock.advanceWithJobs(30000);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
      assert.deepEqual(receivers(), present.map(({ ipv4 }) => ipv4!).sort());
    };
    const ask = (address: string): Promise<Answer[]> => answersTo(question => kernel.direct(question, { address: "192.0.2.9" }, address), true);

    await change(lo, eth0);
    assert.deepEqual(await ask("192.0.2.5"), [[ "eth0", "192.0.2.9", "192.0.2.5 fe80::5" ]]);

    await change(eth0);
    await change(eth0, lo);
    assert.deepEqual(await ask("192.0.2.5"), [[ "eth0", "192.0.2.9", "192.0.2.5 fe80::5" ]]);

    await change({ ...eth0, ipv4: "192.0.2.7" }, lo);
    assert.deepEqual(await ask("192.0.2.7"), [[ "eth0", "192.0.2.9", "192.0.2.7 fe80::5" ]]);

    await change(lo);
  });

  it("opens receivers that join no group and send nothing, and leaves no socket open once it is shut down, on Linux", async () => {
    const responder = startHost("linux", [ lo, eth0, docker0 ], { advertiseIpv6: true });

    void responder.createService({ name: "Kitchen", port: 4711, type: "hap" }).advertise();
    await clock.advanceWithJobs(10000);

    const receivers = kernel.sockets.filter(({ boundTo }) => boundTo !== EVERY_ADDRESS);

    assert.deepEqual(receivers.map(({ boundTo }) => boundTo).sort(), [ "127.0.0.1", "192.0.2.5", "198.51.100.1", "fe80::5%eth0", "fe80::d%docker0" ]);
    assert.deepEqual(receivers.map(({ joinedOn, send }) => joinedOn.size + send.mock.callCount()), new Array(5).fill(0));

    void responder.shutdown();
    await clock.advanceWithJobs(0);
    assert.deepEqual(kernel.sockets, []);
  });

  it("goes on without a receiver that cannot be bound, and answers direct questions once it can, on Linux", async () => {
    mock.method(console, "log", () => { /* the line on the receiver being open */ });
    const warn = mock.method(console, "warn", () => { /* capture */ });

    refusals["192.0.2.5"] = new Error("bind EADDRINUSE 192.0.2.5:5353");
    await startAnnounced("linux", [ lo, eth0, docker0 ]);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(warn.mock.calls[0].arguments[0], /sent directly to 192\.0\.2\.5 on eth0 could not be opened\..* Reason: bind EADDRINUSE 192\.0\.2\.5:5353/);
    assert.deepEqual(kernel.sockets.map(({ boundTo }) => boundTo), [ ...new Array(3).fill(EVERY_ADDRESS), "127.0.0.1", "198.51.100.1" ]);
    assert.deepEqual(await answersTo(question => kernel.multicast(question, { address: "192.0.2.9" }, "192.0.2.5"), true), [
      [ "eth0", "192.0.2.9", "192.0.2.5 fe80::5" ],
    ]);
    assert.deepEqual(await answersTo(question => kernel.direct(question, { address: "192.0.2.9" }, "192.0.2.5"), true), []);

    refusals = {};
    await clock.advanceWithJobs(60000);
    assert.deepEqual(await answersTo(question => kernel.direct(question, { address: "192.0.2.9" }, "192.0.2.5"), true), [
      [ "eth0", "192.0.2.9", "192.0.2.5 fe80::5" ],
    ]);
  });

  it("answers a direct question to an address it does not know of, which has no receiver, from its one interface off the loopback, on Linux", async () => {
    for (const interfaces of [ [ lo, eth0 ], [ eth0, lo ] ]) {
      await startAnnounced("linux", interfaces);
      assert.deepEqual(await answersTo(question => kernel.direct(question, { address: "192.0.2.9" }, "192.0.2.77"), true), [
        [ "eth0", "192.0.2.9", "192.0.2.5 fe80::5" ],
      ]);
      mock.reset();
      clock = new FakeClock();
      mock.method(Math, "random", () => 0);
    }
  });

  for (const delivery of [ "linux", "macos" ] satisfies Delivery[]) {
    it(`probes on an interface that was made again, and hears a question there (${delivery})`, async () => {
      const interfaces = [ lo, { ...eth0, index: 2 } ];
      const service = await startAnnounced(delivery, interfaces);
      const ask = (question: Buffer): void => kernel.multicast(question, { address: "192.0.2.9" }, "192.0.2.5");

      kernel.remake("192.0.2.5");
      assert.deepEqual(await answersTo(ask, true), []);

      interfaces[1] = { ...eth0, index: 7 };
      await clock.advanceWithJobs(30000);
      assert.deepEqual([ probes, service.serviceState ], [ 6, ServiceState.ANNOUNCED ]);
      assert.deepEqual(await answersTo(ask, true), [[ "eth0", "192.0.2.9", "192.0.2.5 fe80::5" ]]);
    });
  }

  it("probes and announces a service again on an interface whose link went and came back between two checks, on Linux (RFC 6762 8)", async () => {
    const interfaces = [ lo, { ...eth0, linkReturns: 1 }, docker0 ];
    const service = await startAnnounced("linux", interfaces);

    interfaces[1] = { ...eth0, linkReturns: 2 };
    await clock.advanceWithJobs(30000);
    assert.deepEqual([ probes, service.serviceState ], [ 9, ServiceState.ANNOUNCED ]);
  });

  // RFC 6762 8 has a host that wakes from sleep probe and announce as at its start. The three probes go out on each interface.
  it("probes and announces a service again once the host has slept, and not while it stays awake, whatever its time of day is set to", async () => {
    const service = await startAnnounced("macos", [ lo, eth0 ]);

    clock.setTimeOfDayAhead(7200000);
    await clock.advanceWithJobs(60000);
    assert.deepEqual([ probes, answers ], [ 0, [] ]);

    clock.standStill(3600000);
    await clock.advanceWithJobs(10000);
    assert.equal(probes, 6);
    assert.deepEqual(answers.map(([ on, to ]) => [ on, to ]), new Array(3).fill([ [ "lo", "224.0.0.251" ], [ "eth0", "224.0.0.251" ] ]).flat());
    assert.equal(service.serviceState, ServiceState.ANNOUNCED);
  });

  it("binds no socket to an address on macOS, so what is sent directly to the host stays with the responder that was on the port first", async () => {
    const interfaces = [ lo, eth0 ];

    await startAnnounced("macos", interfaces);
    interfaces[1] = { ...eth0, ipv4: "192.0.2.7" };
    await clock.advanceWithJobs(30000);
    assert.deepEqual(kernel.sockets.map(({ boundTo }) => boundTo), [ EVERY_ADDRESS, EVERY_ADDRESS ]);
  });

  it("answers a direct question from the interface a consumer names on macOS, whose socket is bound first and hears it", async () => {
    await startAnnounced("macos", [ eth0, lo ]);
    assert.deepEqual(await answersTo(question => kernel.direct(question, { address: "192.0.2.9" }, "192.0.2.5"), true), [
      [ "eth0", "192.0.2.9", "192.0.2.5 fe80::5" ],
    ]);
  });
});
