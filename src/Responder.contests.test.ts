import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CiaoService } from "./CiaoService.ts";
import { ServiceState } from "./CiaoService.ts";
import { DNSPacket, PacketType, QType, RType } from "./coder/DNSPacket.ts";
import type { AAAARecord } from "./coder/records/AAAARecord.ts";
import { ARecord } from "./coder/records/ARecord.ts";
import { SRVRecord } from "./coder/records/SRVRecord.ts";
import { TXTRecord } from "./coder/records/TXTRecord.ts";
import type { ResourceRecord } from "./coder/ResourceRecord.ts";
import { severalServices } from "./several-services.helpers.ts";

/* What a host does with the names of its services while another host claims them or probes for them, one service or several, read from the datagrams of the host of
 * severalServices().
 */
describe("Responder, with services that another host contests", () => {
  const host = severalServices();
  const {
    Constructed, advertise, announced, change, claim, contest, countFromNow, drawWaits, eth0, eth1, hear, instance, namesOf, networkInterface,
    probeOf, respond,
  } = host;

  /* A service that is probed again keeps each name its records are out under from another that was asked for before it was taken off the network, and not one that
   * another host has claimed. The other publishes other addresses, so the two cannot share the hostname.
   */
  for (const [ claimed, claimOf, kitchenAt, pantryAt ] of [
    [ "instance name", () => new SRVRecord("Kitchen._hap._tcp.local.", "other.local.", 9999, true), "bridge.local.", "bridge-(2).local." ],
    [ "hostname", () => new ARecord("bridge.local.", "192.0.2.77", true), "bridge-(2).local.", "bridge.local." ],
  ] satisfies [string, () => ResourceRecord, string, string][]) {
    it("has a service that is probed again end up at " + kitchenAt + " when another host claims its " + claimed
      + " and a service asked for earlier wants its hostname", async () => {
      const kitchen = advertise("Kitchen", { hostname: "bridge" });

      await host.clock.advanceWithJobs(10000);
      // The first query of the later service leaves after that of the one that is probed again.
      drawWaits(0.8);

      const pantry = advertise("Pantry", { disabledIpv6: true, hostname: "bridge" });

      await change({ ...eth0, ipv4: "192.0.2.7" });
      await host.clock.advanceWithJobs(50);
      respond(claimOf());
      await host.clock.advanceWithJobs(20000);
      assert.deepEqual([ kitchen.getHostname(), pantry.getHostname(), ...namesOf(kitchen, pantry) ], [ kitchenAt, pantryAt, "Kitchen", "Pantry" ]);
    });
  }

  // RFC 6762 8.1 has a host that met fifteen conflicts within ten seconds wait at least five before each further attempt to probe.
  for (const [ conflicts, first ] of [ [ 14, 900 ], [ 15, 5000 ] ]) {
    it("sends no probe query for " + first + " ms after " + conflicts + " conflicts, when a new service is advertised at 900", async () => {
      claim(...await announced(conflicts));
      await host.clock.advanceWithJobs(900);
      advertise("Doorbell");
      await host.clock.advanceWithJobs(59100);
      assert.equal(host.probes[0].at, first);
      assert.equal([...host.responder.getAnnouncedServices()].length, conflicts + 1);
    });
  }

  // A name that is given up is a conflict, and one that costs a wait alone is none, so a host that holds the name brings one with its second answer.
  for (const [ what, name, upset, next ] of [
    [ "a first answer to a probe", "Doorbell", service => claim(service), 1100 ],
    [ "the second answer to a probe, which takes the name", "Doorbell", async service => {
      claim(service);
      await host.clock.advanceWithJobs(1100);
      claim(service);
    }, 6200 ],
    [ "a name that a service of the host itself holds", "Camera 14", () => undefined, 1000 ],
    [ "a lost tiebreak", "Doorbell", service => contest(service), 1100 ],
  ] satisfies [string, string, (service: CiaoService) => Promise<void> | void, number][]) {
    it("counts " + what + ", " + (next > 5000 ? "as a conflict" : "as none") + ", as one more than fourteen", async () => {
      const cameras = await announced(15);
      const probed = advertise(name);

      await host.clock.advanceWithJobs(100);
      assert.equal(host.probes.length, 1);
      await upset(probed);
      claim(...cameras.slice(0, 14));
      host.probes = [];
      await host.clock.advanceWithJobs(10000);
      assert.equal(host.probes[0].at, next);
    });
  }

  // A goodbye gives a name up (RFC 6762 10.1), so it is no conflict, whatever data it holds.
  it("counts no goodbye for a name of a service as a conflict, whatever data it holds", async () => {
    respond(...(await announced(15)).map(service => new SRVRecord(service.getFQDN(), "other.local.", 9999, true, 0)));
    await host.clock.advanceWithJobs(900);
    advertise("Doorbell");
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ host.probes.length, host.probes[0].at ], [ 3, 900 ]);
  });

  // Each service is one conflict, by its instance name where that is contested, wherever the hostname stands among the records.
  for (const [ where, order ] of [ [ "first", [ 0, 1, 2 ] ], [ "in the middle", [ 1, 0, 2 ] ], [ "last", [ 1, 2, 0 ] ] ] satisfies [string, number[]][]) {
    for (const [ state, waited ] of [ [ "announced", 20000 ], [ "being probed for the second time", 100 ] ] satisfies [string, number][]) {
      // The two make fourteen conflicts with the first number of others and fifteen with the second, which is what holds a probe back for five seconds (RFC 6762 8.1).
      for (const [ others, heldBack ] of [ [ 12, false ], [ 13, true ] ] satisfies [number, boolean][]) {
        it("counts a response that contests two services " + state + " and the hostname they share as two conflicts beside " + others + " others, with the hostname "
          + where, async () => {
          const cameras = await announced(others);
          const pair = [ "Kitchen", "Pantry" ].map(name => advertise(name, { hostname: "shared" }));

          await host.clock.advanceWithJobs(waited);

          const records = [ new ARecord("shared.local.", "192.0.2.77", true), ...pair.map(service => new SRVRecord(service.getFQDN(), "other.local.", 9999, true)) ];

          if (state !== "announced") {
            respond(...records);
            await host.clock.advanceWithJobs(1100);
          }
          claim(...cameras);
          respond(...order.map(index => records[index]));
          countFromNow();
          await host.clock.advanceWithJobs(10000);
          assert.equal(host.probes[0].at >= 5000, heldBack);
        });
      }
    }
  }

  // What a record is to a service is for the service to say (see the rows of judge() in CiaoService.test.ts). These hold what comes of it while the service is probed.
  const KITCHEN = "Kitchen._hap._tcp.local.";
  const theirSRV = (): SRVRecord => new SRVRecord(KITCHEN, "other.local.", 9999, true);
  const theirAddress = (): ARecord => new ARecord("Kitchen.local.", "192.0.2.77", true);
  const theirTXT = (name = KITCHEN): TXTRecord => new TXTRecord(name, [Buffer.from("a=2")], true);

  for (const [ what, records, name, hostname ] of [
    [ "an SRV record of another host", () => [theirSRV()], "Kitchen (2)", "Kitchen.local." ],
    [ "an address of another host", () => [theirAddress()], "Kitchen", "Kitchen-(2).local." ],
    [ "both, the address first", () => [ theirAddress(), theirSRV() ], "Kitchen (2)", "Kitchen-(2).local." ],
    [ "a TXT record of another host alone", () => [theirTXT()], "Kitchen", "Kitchen.local." ],
    [ "a TXT record of another host beside its SRV record", () => [ theirTXT(), theirSRV() ], "Kitchen (2)", "Kitchen.local." ],
    [ "a TXT record under its hostname", () => [theirTXT("Kitchen.local.")], "Kitchen", "Kitchen-(2).local." ],
    [ "a goodbye of another host", () => [Object.assign(theirSRV(), { ttl: 0 })], "Kitchen", "Kitchen.local." ],
    [ "its own records with a ttl too low, and its NSEC record", service => [
      ...[ service.srvRecord(), service.txtRecord(), service.ptrRecord(), ...service.allAddressRecords() ].map(record => Object.assign(record, { ttl: 1 })),
      service.serviceNSECRecord(),
    ], "Kitchen", "Kitchen.local." ],
    [ "an SRV record of another class", () => [Object.assign(theirSRV(), { class: 3 })], "Kitchen", "Kitchen.local." ],
  ] satisfies [string, (service: CiaoService) => ResourceRecord[], string, string][]) {
    const givesWay = name !== "Kitchen" || hostname !== "Kitchen.local.";

    it("has a service being probed " + (givesWay ? "end up as " + name + " at " + hostname : "go on with its probe") + " when it hears " + what, async () => {
      const service = advertise("Kitchen", { txt: { a: "1" } });

      await host.clock.advanceWithJobs(100);
      respond(...records(service));
      // A name is given up to the second response alone, which answers the next attempt.
      if (givesWay) {
        await host.clock.advanceWithJobs(1100);
        respond(...records(service));
      }
      await host.clock.advanceWithJobs(10000);
      assert.deepEqual([ ...namesOf(service), service.getHostname() ], [ name, hostname ]);
      // An attempt that a claim ends is followed by another one a second later.
      assert.deepEqual([ host.probes.map(({ at }) => at), host.responses.map(({ at }) => at) ],
        givesWay ? [ [ 0, 1100, 2200, 2450, 2700 ], [ 2951, 3951, 5951 ] ] : [ [ 0, 250, 500 ], [ 751, 1751, 3751 ] ]);
    });
  }

  // A stray packet, or one that is older than what holds now, is heard once, and a host that holds a name answers each attempt.
  for (const [ what, records ] of [
    [ "its instance name", () => [theirSRV()] ], [ "its hostname", () => [theirAddress()] ], [ "both its names", () => [ theirSRV(), theirAddress() ] ],
  ] satisfies [string, () => ResourceRecord[]][]) {
    it("has a service being probed wait a second and keep its names when one response claims " + what + ", heard on two interfaces", async () => {
      host.interfaces = [ eth0, eth1 ];
      host.responder = new Constructed();

      const service = advertise("Kitchen");

      await host.clock.advanceWithJobs(100);
      for (const { ipv4 } of host.interfaces) {
        host.kernel.multicast(new DNSPacket({ answers: records(), type: PacketType.RESPONSE }).encode(), { address: "192.0.2.9" }, ipv4!);
        await host.clock.advanceWithJobs(20);
      }
      await host.clock.advanceWithJobs(10000);
      assert.deepEqual([ ...namesOf(service), service.getHostname(), service.serviceState ], [ "Kitchen", "Kitchen.local.", ServiceState.ANNOUNCED ]);
      assert.deepEqual(host.probes.filter(({ on }) => on === "eth0").map(({ at }) => at), [ 0, 1100, 1350, 1600 ]);
    });
  }

  // What a service being probed hears at 100, 1200, 2300 and 3400 ms, each time in the attempt that began a second after the last, and what it is named then.
  for (const [ what, heard, name ] of [
    [ "a second claim, though a lost tiebreak came between", [ claim, contest, claim ], "Kitchen (2)" ],
    [ "a second claim, though the probe started over for a change of the network", [ claim, () => change({ ...eth0, ipv4: "192.0.2.7" }), claim ], "Kitchen (2)" ],
    [ "a claim after two lost tiebreaks", [ contest, contest, claim ], "Kitchen" ],
    [ "a first claim on the name it took", [ claim, claim, claim ], "Kitchen (2)" ],
    [ "a second claim on the name it took", [ claim, claim, claim, claim ], "Kitchen (3)" ],
  ] satisfies [string, ((service: CiaoService) => Promise<void> | void)[], string][]) {
    it("has a service being probed end up as " + name + " when it hears " + what, async () => {
      const service = advertise("Kitchen");

      await host.clock.advanceWithJobs(100);
      for (const hear of heard) {
        await hear(service);
        await host.clock.advanceWithJobs(hear === claim || hear === contest ? 1100 : 100);
      }
      await host.clock.advanceWithJobs(10000);
      assert.deepEqual([ ...namesOf(service), service.serviceState ], [ name, ServiceState.ANNOUNCED ]);
    });
  }

  // A claim on either name uses the second chance up for both. The hostname it was about stays the service's, as nobody claimed it again.
  it("numbers the instance name alone of a service being probed that hears a claim on its hostname and then one on its instance name", async () => {
    const service = advertise("Kitchen");

    await host.clock.advanceWithJobs(100);
    respond(theirAddress());
    await host.clock.advanceWithJobs(1100);
    respond(theirSRV());
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ ...namesOf(service), service.getHostname(), service.serviceState ], [ "Kitchen (2)", "Kitchen.local.", ServiceState.ANNOUNCED ]);
    assert.deepEqual(host.probes.map(({ at }) => at), [ 0, 1100, 2200, 2450, 2700 ]);
  });

  // Each name a service takes has a second chance of its own, a hostname that was taken by itself as well.
  for (const [ claims, hostname ] of [ [ 3, "Kitchen-(2).local." ], [ 4, "Kitchen-(3).local." ] ] satisfies [number, string][]) {
    it("has a service being probed end up at " + hostname + " when it hears " + claims + " claims on the hostname it carries, one in each attempt", async () => {
      const service = advertise("Kitchen");

      await host.clock.advanceWithJobs(100);

      for (let heard = 0; heard < claims; heard++) {
        respond(new ARecord(service.getHostname(), "192.0.2.77", true));
        await host.clock.advanceWithJobs(1100);
      }

      await host.clock.advanceWithJobs(10000);
      assert.deepEqual([ ...namesOf(service), service.getHostname(), service.serviceState ], [ "Kitchen", hostname, ServiceState.ANNOUNCED ]);
    });
  }

  // The first service of the name is asked for ahead of the second and probes later, so the second hears a claim ahead of it and finds the name taken at its next query.
  it("has a service being probed keep the name it took for another service of the host at a first claim on that, though it heard a claim before", async () => {
    const [ first, second ] = [ 4711, 4712 ].map(port => advertise("Kitchen", { port }));

    drawWaits(0.9);
    await host.clock.advanceWithJobs(100);
    claim(second);
    await host.clock.advanceWithJobs(1100);
    assert.deepEqual(namesOf(first, second), [ "Kitchen", "Kitchen (2)" ]);

    await host.clock.advanceWithJobs(1000);
    claim(second);
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ namesOf(first, second), second.serviceState ], [ [ "Kitchen", "Kitchen (2)" ], ServiceState.ANNOUNCED ]);
    assert.deepEqual(host.probes.filter(({ name }) => name === "Kitchen (2)").map(({ at }) => at), [ 2100, 3200, 3450, 3700 ]);
  });

  // The second chance is that of one prober, so an attempt that fails and an announcement each end it, and the claim that follows is a first one again.
  it("keeps the name of a service being probed at one claim ahead of an attempt that fails and one after it", async () => {
    const service = advertise("Kitchen");

    await host.clock.advanceWithJobs(100);
    claim(service);
    host.refusal = "send ENETUNREACH";
    await host.clock.advanceWithJobs(1500);
    assert.equal(service.serviceState, ServiceState.UNANNOUNCED);

    host.refusal = undefined;
    await host.clock.advanceWithJobs(1700);
    assert.equal(service.serviceState, ServiceState.PROBING);
    claim(service);
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ namesOf(service), service.serviceState ], [ ["Kitchen"], ServiceState.ANNOUNCED ]);
  });

  it("keeps the name of a service at one claim as it is first probed and one as it is probed again for an address that moved", async () => {
    const service = advertise("Kitchen");

    await host.clock.advanceWithJobs(100);
    claim(service);
    await host.clock.advanceWithJobs(20000);
    assert.equal(service.serviceState, ServiceState.ANNOUNCED);

    await change({ ...eth0, ipv4: "192.0.2.7" });
    await host.clock.advanceWithJobs(100);
    assert.equal(service.serviceState, ServiceState.PROBING);
    claim(service);
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ namesOf(service), service.serviceState ], [ ["Kitchen"], ServiceState.ANNOUNCED ]);
  });

  // The server forgets its own packets after five seconds, and a repeater can hold one for longer.
  it("keeps the hostname of a service that is probed for the address it moved to and hears its old one", async () => {
    const [service] = await announced(1);

    await change({ ...eth0, ipv4: "192.0.2.7" });
    await host.clock.advanceWithJobs(100);
    respond(new ARecord(service.getHostname(), "192.0.2.5", true));
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ service.getHostname(), service.serviceState ], [ "Camera-0.local.", ServiceState.ANNOUNCED ]);
    assert.deepEqual(host.probes.map(({ at }) => at), [ 0, 1100, 1350, 1600 ]);
  });

  it("keeps the names of a service whose first query has not left yet, whatever claims them (RFC 6762 8.1)", async () => {
    host.random = () => 0.9;

    const service = advertise("Kitchen");

    await host.clock.advanceWithJobs(200);
    assert.equal(host.probes.length, 0);
    respond(theirSRV(), theirAddress());
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ namesOf(service), service.getHostname(), host.probes.map(({ at }) => at) ], [ ["Kitchen"], "Kitchen.local.", [ 225, 475, 725 ] ]);
  });

  /* What a probe states and how one of another host is weighed (RFC 6762 8.2). A service named Kitchen is being probed at 0, 250 and 500 ms and hears the probe at 100. A
   * lost tiebreak has the next attempt begin a second later.
   */
  const GOES_ON = [ 0, 250, 500 ];
  const WAITS = [ 0, 1100, 1350, 1600 ];
  const HOSTNAME = "Kitchen.local.";
  // Records of another host that sort before and after those of the service, whose port is 4711 and whose address is 192.0.2.5.
  const earlierSRV = (): SRVRecord => new SRVRecord(KITCHEN, HOSTNAME, 1);
  const laterSRV = (): SRVRecord => new SRVRecord(KITCHEN, HOSTNAME, 9999);
  const earlierAddress = (): ARecord => new ARecord(HOSTNAME, "192.0.2.4");
  const laterAddress = (): ARecord => new ARecord(HOSTNAME, "192.0.2.200");

  it("states in a probe the SRV record and every address of the service, none marked for the caches, and neither its TXT record nor a pointer", async () => {
    host.interfaces = [ { ...eth0, globallyRoutableIpv6: "2001:db8::5" }, eth1 ];
    host.responder = new Constructed();
    advertise("Kitchen", { subtypes: ["printer"], txt: { a: "1" } });
    await host.clock.advanceWithJobs(0);

    const [{ packet }] = host.probes;
    const stated = [...packet.authorities.values()];

    assert.deepEqual([...packet.questions.values()].map(({ name, type }) => [ name, type ]), [ [ KITCHEN, QType.ANY ], [ HOSTNAME, QType.ANY ] ]);
    assert.deepEqual(stated.map(({ name, type }) => [ name, type ]), [
      [ KITCHEN, RType.SRV ], [ HOSTNAME, RType.A ], [ HOSTNAME, RType.A ], [ HOSTNAME, RType.AAAA ],
    ]);
    assert.deepEqual(stated.slice(1).map(record => (record as AAAARecord | ARecord).ipAddress), [ "192.0.2.5", "198.51.100.5", "2001:db8::5" ]);
    assert.ok(stated.every(({ flushFlag }) => !flushFlag));
  });

  it("leaves an address that goes during a probe out of its next query", async () => {
    host.interfaces = [{ ...eth0, globallyRoutableIpv6: "2001:db8::5" }];
    host.responder = new Constructed();
    advertise("Kitchen");
    await host.clock.advanceWithJobs(300);
    await change(eth0);
    await host.clock.advanceWithJobs(10000);

    const addresses = host.probes.map(({ packet }) => [...packet.authorities.values()].filter(({ name }) => name === HOSTNAME).length);

    assert.deepEqual([ host.probes.map(({ at }) => at), addresses ], [ GOES_ON, [ 2, 2, 1 ] ]);
  });

  // Each name is decided by its own records, so what a host proposes for one says nothing of the other.
  for (const [ what, names, records, times ] of [
    [ "a later SRV record alone", [KITCHEN], () => [laterSRV()], WAITS ],
    // Names are compared without regard to case (RFC 6762 16).
    [ "a later SRV record alone, its name spelled in capitals", [KITCHEN.toUpperCase()], () => [new SRVRecord(KITCHEN.toUpperCase(), HOSTNAME, 9999)], WAITS ],
    [ "an earlier SRV record alone", [KITCHEN], () => [earlierSRV()], GOES_ON ],
    // A host that states its TXT record as well has the earlier list, by the type of its first record, and finds that out for itself.
    [ "a TXT record beside its own SRV record", [KITCHEN], () => [ theirTXT(), new SRVRecord(KITCHEN, HOSTNAME, 4711) ], GOES_ON ],
    [ "a TXT record beside a later SRV record", [KITCHEN], () => [ theirTXT(), laterSRV() ], GOES_ON ],
    [ "a later address of its hostname", [HOSTNAME], () => [laterAddress()], WAITS ],
    [ "earlier records of both its names", [ KITCHEN, HOSTNAME ], () => [ earlierSRV(), earlierAddress() ], GOES_ON ],
    [ "an earlier record of its instance name and a later address", [ KITCHEN, HOSTNAME ], () => [ earlierSRV(), laterAddress() ], WAITS ],
    [ "a later record of its instance name and an earlier address", [ KITCHEN, HOSTNAME ], () => [ laterSRV(), earlierAddress() ], WAITS ],
    [ "a later address of its hostname, which the packet does not ask for", [KITCHEN], () => [ earlierSRV(), laterAddress() ], GOES_ON ],
    [ "later records of both its names, neither of which the packet asks for", ["Pantry.local."], () => [ laterSRV(), laterAddress() ], GOES_ON ],
    [ "its own address and an earlier one, the later first", [HOSTNAME], () => [ new ARecord(HOSTNAME, "192.0.2.5"), earlierAddress() ], GOES_ON ],
    [ "its own address and a later one, the later first", [HOSTNAME], () => [ laterAddress(), new ARecord(HOSTNAME, "192.0.2.5") ], WAITS ],
  ] satisfies [string, string[], () => ResourceRecord[], number[]][]) {
    it("has a service being probed " + (times === WAITS ? "wait a second" : "go on") + " when the probe of another host states " + what, async () => {
      const service = advertise("Kitchen", { txt: { a: "1" } });

      await host.clock.advanceWithJobs(100);
      hear(probeOf(names, records()));
      await host.clock.advanceWithJobs(10000);
      assert.deepEqual([ host.probes.map(({ at }) => at), ...namesOf(service), service.getHostname() ], [ times, "Kitchen", HOSTNAME ]);
    });
  }

  it("weighs a probe in two packets by each of them, as a name's question and its records share one", async () => {
    advertise("Kitchen");
    await host.clock.advanceWithJobs(100);
    hear(probeOf([KITCHEN], [earlierSRV()]));
    await host.clock.advanceWithJobs(200);
    hear(probeOf([HOSTNAME], [laterAddress()]));
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual(host.probes.map(({ at }) => at), [ 0, 250, 1300, 1550, 1800 ]);
  });

  // The known answers a truncated query waits for, for up to half a second (RFC 6762 7.2), have no part in a tiebreak.
  it("weighs a probe that is marked as truncated as it comes", async () => {
    advertise("Kitchen");
    await host.clock.advanceWithJobs(100);
    hear(probeOf([KITCHEN], [laterSRV()], true));
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual(host.probes.map(({ at }) => at), WAITS);
  });

  /* Two hosts that take 5 ms to hear each other probe for one instance name and one hostname at one moment, each with the later record of one of them, so each loses a
   * name to the other and waits a second for it. What each waits beside that is random (RFC 6762 8.1), and without it their probes would cross again each time.
   */
  it("announces the services of two hosts that each lost a name to the other's probe, and gives one of them another name", async () => {
    const neighbor = networkInterface("eth0", "192.0.2.6");

    host.carry = () => [ eth0, neighbor ].map(({ ipv4 }) => [ ipv4!, 5 ]);
    await host.clock.advanceWithJobs(0);
    host.interfaces = [neighbor];

    const other = new Constructed();

    await host.clock.advanceWithJobs(0);
    host.interfaces = [eth0];
    drawWaits(0, 0, 0, 0.5);

    const [ first, second ] = [ host.responder, other ].map((host, index) => host.createService({ name: "Kitchen", port: 4712 - index, type: "hap" }));

    void first.advertise();
    void second.advertise();
    await host.clock.advanceWithJobs(10);
    assert.deepEqual([ first, second ].map(({ serviceState }) => serviceState), [ ServiceState.PROBING, ServiceState.PROBING ]);
    await host.clock.advanceWithJobs(10000);
    // The second hears the first's probe within its own attempt and waits once more, and the first has heard nothing since its attempt began, so it goes through.
    assert.deepEqual(host.probes.slice(0, 6).map(({ at, on }) => [ at, on ]), [ [ 0, "eth0" ], [ 0, "no interface" ], [ 1005, "no interface" ],
      ...[ 1130, 1380, 1630 ].map(at => [ at, "eth0" ]) ]);
    assert.deepEqual([ namesOf(first, second), [ first, second ].map(service => service.getHostname()) ],
      [ [ "Kitchen", "Kitchen (2)" ], [ "Kitchen.local.", "Kitchen-(2).local." ] ]);
    assert.deepEqual([ first, second ].map(({ serviceState }) => serviceState), [ ServiceState.ANNOUNCED, ServiceState.ANNOUNCED ]);
  });

  // A host with so many interfaces that the addresses under its hostname fill a packet of their own.
  it("announces a service whose probe takes two packets once both have left, and none while the one for its hostname leaves nowhere", async () => {
    host.interfaces = Array.from({ length: 86 }, (_, index) => networkInterface("eth" + index, "10.0." + index + ".5"));
    host.responder = new Constructed();
    host.refusalOfHostnames = "send EMSGSIZE";

    const service = advertise("Kitchen");
    const asked = (): string[] => host.probes.filter(({ on }) => on === "eth0").flatMap(({ packet }) => [...packet.questions.values()].map(({ name }) => name));

    await host.clock.advanceWithJobs(3000);
    assert.deepEqual([ asked(), host.responses, service.serviceState ], [ [ KITCHEN, HOSTNAME, KITCHEN, HOSTNAME ], [], ServiceState.UNANNOUNCED ]);

    host.refusalOfHostnames = undefined;
    countFromNow();
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ asked(), service.serviceState ], [ Array(3).fill([ KITCHEN, HOSTNAME ]).flat(), ServiceState.ANNOUNCED ]);
  });

  // Another responder can share the port, and a unicast answer would then reach that one alone (RFC 6762 15.1), so the server takes the QU bit off every query it sends.
  it("asks for no unicast answer in either packet of a probe that takes two", async () => {
    host.interfaces = Array.from({ length: 86 }, (_, index) => networkInterface("eth" + index, "10.0." + index + ".5"));
    host.responder = new Constructed();
    advertise("Kitchen");
    await host.clock.advanceWithJobs(1);
    assert.deepEqual(host.probes.filter(({ on }) => on === "eth0")
      .map(({ packet }) => [...packet.questions.values()].map(({ unicastResponseFlag }) => unicastResponseFlag)), [ [false], [false] ]);
  });

  it("goes on when a probe that would win is heard ahead of its first query, or on an interface it is not advertised on", async () => {
    host.interfaces = [ eth0, eth1 ];
    host.responder = new Constructed();
    host.random = () => 0.9;
    advertise("Kitchen", { restrictedAddresses: ["eth0"] });
    await host.clock.advanceWithJobs(100);
    hear(probeOf([HOSTNAME], [laterAddress()]));
    await host.clock.advanceWithJobs(200);
    hear(probeOf([HOSTNAME], [laterAddress()]), eth1);
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual(host.probes.map(({ at }) => at), [ 225, 475, 725 ]);
  });

  // The server knows its own packets by their bytes, so what a repeater built anew comes back as the probe of another host.
  it("has two services at one hostname go on with their probes when the probe of each comes back as other bytes", async () => {
    [ "Kitchen", "Pantry" ].forEach((name, index) => advertise(name, { hostname: "shared", port: 4711 + index }));
    await host.clock.advanceWithJobs(100);
    for (const { packet } of [...host.probes]) {
      hear(probeOf([...packet.questions.values()].map(({ name }) => name).reverse(), [...packet.authorities.values()]));
    }
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual(host.probes.map(({ at }) => at), GOES_ON.flatMap(at => [ at, at ]));
  });

  // One probe is weighed against every service that is being probed, so each one that loses to it waits.
  it("has two services at one hostname both wait a second when the probe of another host states a later address of it", async () => {
    for (const [ index, name ] of [ "Kitchen", "Pantry" ].entries()) {
      advertise(name, { hostname: "shared", port: 4711 + index });
    }

    await host.clock.advanceWithJobs(100);
    hear(probeOf(["shared.local."], [new ARecord("shared.local.", "192.0.2.200")]));
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual(host.probes.map(({ at }) => at), WAITS.flatMap(at => [ at, at ]));
  });

  /* A label holds up to 63 octets, and each octet of one that is no UTF-8 is read as a character of three. So a record can be read whose name fits no label once it is
   * written again, as a tiebreak has it.
   */
  it("goes on when a record proposed for its name cannot be compared, with the question beside it answered and another service's tiebreak decided", async () => {
    advertise("Doorbell");
    await host.clock.advanceWithJobs(10000);
    [ "Kitchen", "Pantry" ].forEach(name => advertise(name));
    countFromNow();
    await host.clock.advanceWithJobs(100);

    const [ doorbell, pantry ] = [ "Doorbell", "Pantry" ].map(name => name + "._hap._tcp.local.");
    const message = probeOf([ KITCHEN, pantry, doorbell ], [
      new SRVRecord(KITCHEN, "x".repeat(30) + ".local.", 9999), new SRVRecord(pantry, "zzz.local.", 9999),
    ]);

    message.fill(0xff, message.indexOf("xxx"), message.indexOf("xxx") + 30);
    hear(message);
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual(host.responses.filter(({ at }) => at === 100).map(({ name }) => name), ["Doorbell"]);
    assert.deepEqual([ "Kitchen", "Pantry" ].map(name => host.probes.filter(probe => probe.name === name).map(({ at }) => at)), [ GOES_ON, WAITS ]);
  });

  for (const [ what, upset ] of [ [ "a lost tiebreak", contest ], [ "a first answer to a probe", claim ] ] satisfies [string, (service: CiaoService) => void][]) {
    it("holds the attempt after " + what + " back for the five seconds as well", async () => {
      const cameras = await announced(15);
      const probed = advertise("Doorbell");

      await host.clock.advanceWithJobs(100);
      upset(probed);
      claim(...cameras);
      host.probes = [];
      await host.clock.advanceWithJobs(10000);
      assert.equal(host.probes[0].at, 5100);
    });
  }

  it("begins no attempt within five seconds of the conflict that took the name before it, for as long as another host contests the services", async () => {
    const services = [ "Kitchen", "Pantry", "Porch" ].map(name => advertise(name));
    const contestedAt = new Map<CiaoService, number>();
    // How long after the claim that ended the one before it each attempt began: one that cost a second alone, and one that took the name.
    const waits: { forgiven: number[]; lost: number[] } = { forgiven: [], lost: [] };

    for (let passed = 0; passed < 60000; passed += 10) {
      await host.clock.advanceWithJobs(10);
      for (const service of services) {
        // Each claim ends an attempt, so the first query after the last of them began the next one. The first attempt under a name is the one after a name was taken.
        const first = host.probes.find(({ at, name }) => name === instance(service.getFQDN()) && at > (contestedAt.get(service) ?? -1));

        if (first) {
          if (contestedAt.has(service)) {
            waits[host.probes.filter(({ name }) => name === first.name).length === 1 ? "lost" : "forgiven"].push(first.at - contestedAt.get(service)!);
          }
          claim(service);
          contestedAt.set(service, Date.now() - host.start);
        }
      }
    }
    // The fifteenth conflict comes with the fifth name of each service, so the four attempts before that wait the second that follows a claim. The claims between them
    // are no conflicts, so they do not begin the five seconds again, which are over by then.
    assert.deepEqual([ waits.lost.slice(0, 12), waits.lost.slice(12), waits.forgiven ].map(some => [...new Set(some)]), [ [1000], [5000], [1000] ]);
    assert.ok(waits.lost.length > 30);
  });

  // A name that services share is contested once, whichever of them hear of it, those that are announced and those that are being probed.
  it("counts a hostname that two services share as one conflict, as the fourteenth", async () => {
    const cameras = await announced(13);

    advertise("Kitchen", { hostname: "shared" });
    await host.clock.advanceWithJobs(10000);

    const pantry = advertise("Pantry", { hostname: "shared" });

    // The next claim on the one being probed takes the name, as the one on the announced service does.
    await host.clock.advanceWithJobs(100);
    claim(pantry);
    await host.clock.advanceWithJobs(1100);
    claim(...cameras);
    respond(new ARecord("shared.local.", "192.0.2.77", true));
    countFromNow();
    await host.clock.advanceWithJobs(10000);
    assert.equal(host.probes[0].at, 1000);
  });
});
