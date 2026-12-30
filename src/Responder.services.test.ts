import assert from "node:assert/strict";
import type { Mock } from "node:test";
import { describe, it, mock } from "node:test";
import type { CiaoService, ServiceOptions } from "./CiaoService.ts";
import { ServiceState } from "./CiaoService.ts";
import { DNSPacket, PacketType } from "./coder/DNSPacket.ts";
import { ARecord } from "./coder/records/ARecord.ts";
import type { PTRRecord } from "./coder/records/PTRRecord.ts";
import { SRVRecord } from "./coder/records/SRVRecord.ts";
import type { ResourceRecord } from "./coder/ResourceRecord.ts";
import { Responder } from "./Responder.ts";
import { severalServices } from "./several-services.helpers.ts";

/* What a host with several services sends as they are probed and announced together, read from the datagrams of the host of severalServices(). */
describe("Responder, with several services", () => {
  const host = severalServices();
  const {
    Constructed, advertise, announced, change, claim, contest, countFromNow, drawWaits, drawn, eth0, eth1, instance, namesOf, respond,
  } = host;

  it("announces thirty services within a second of a start and of an address that moves, each with three queries and three announcements", async () => {
    const names = Array.from({ length: 30 }, (_, index) => "Camera " + index);
    const thriceEach = (packets: { name: string }[]): boolean => packets.length === 90
      && names.every(name => packets.filter(packet => packet.name === name).length === 3);

    host.random = drawn(7);
    names.forEach(name => advertise(name));
    await host.clock.advanceWithJobs(1001);
    assert.equal([...host.responder.getAnnouncedServices()].length, 30);
    // Each service has a random wait of its own ahead of its first query, so they do not all leave at once (RFC 6762 8.1).
    assert.ok(new Set(host.probes.slice(0, 30).map(({ at }) => at)).size > 20);

    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ thriceEach(host.probes), thriceEach(host.responses) ], [ true, true ]);

    countFromNow();
    await change({ ...eth0, ipv4: "192.0.2.7" });
    assert.equal([...host.responder.getAnnouncedServices()].length, 0);
    await host.clock.advanceWithJobs(1001);
    assert.equal([...host.responder.getAnnouncedServices()].length, 30);

    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ thriceEach(host.probes), thriceEach(host.responses) ], [ true, true ]);
  });

  it("sends the first query of a service once the sockets are bound, however long that takes, with no attempt that fails ahead of it", async () => {
    const warn = mock.method(console, "warn", () => { /* the line on a service that keeps failing */ });

    await host.clock.advanceWithJobs(0);
    host.holding = true;
    host.responder = new Constructed();
    advertise("Kitchen");
    await host.clock.advanceWithJobs(11111);
    assert.deepEqual(host.probes, []);

    host.kernel.opened.filter(({ boundTo }) => boundTo === undefined).forEach(socket => socket.finishBind());
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ host.probes.map(({ at }) => at), warn.mock.callCount() ], [ [ 11111, 11361, 11611 ], 0 ]);
  });

  /* Which of two services of one name keeps it: the one asked for first, from its first query on. The later one finds that out after a query of its own, so it can send
   * two under the name when the first one's random wait is the longer.
   */
  for (const [ what, waits ] of [ [ "first", [ 0, 0.9 ] ], [ "last", [ 0.9, 0 ] ] ] satisfies [string, number[]][]) {
    it("leaves a name that two services are probed under to the one asked for first, whose own query leaves " + what, async () => {
      const [ first, second ] = [ 4711, 4712 ].map(port => advertise("Kitchen", { port }));

      // Each draws its wait once the sockets are bound, in the order they were asked for.
      drawWaits(...waits);
      await host.clock.advanceWithJobs(1000);
      assert.deepEqual(namesOf(first, second), [ "Kitchen", "Kitchen (2)" ]);

      await host.clock.advanceWithJobs(10000);
      assert.deepEqual([ first, second ].map(({ serviceState }) => serviceState), [ ServiceState.ANNOUNCED, ServiceState.ANNOUNCED ]);
      assert.deepEqual([...new Set(host.responses.map(({ name }) => name))].sort(), [ "Kitchen", "Kitchen (2)" ]);
    });
  }

  it("leaves a name to the second service asked for when no query of the first ever leaves", async () => {
    const first = advertise("Kitchen", { restrictedAddresses: ["eth1"] });

    // Each random wait of the first is 225 ms, and the second sends its first query within the one ahead of the next attempt, which begins at 2225.
    host.random = () => 0.9;
    await host.clock.advanceWithJobs(2300);
    host.random = () => 0;

    const second = advertise("Kitchen");

    await host.clock.advanceWithJobs(3000);
    assert.deepEqual([ namesOf(second), second.serviceState ], [ ["Kitchen"], ServiceState.ANNOUNCING ]);

    // The interface comes, and the first finds the name taken.
    await change(eth0, eth1);
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ namesOf(first, second), first.serviceState ], [ [ "Kitchen (2)", "Kitchen" ], ServiceState.ANNOUNCED ]);
  });

  // Other hosts hold the records of a service that was announced, so it keeps its name against one that was not, whichever of the two is ahead with its probe.
  for (const [ what, begin ] of [
    [ "is probed again as the other is asked for, its own query the later one", async () => {
      drawWaits(0, 0.9);

      const second = advertise("Camera 0", { port: 4712 });

      await change({ ...eth0, ipv4: "192.0.2.7" });
      return second;
    } ],
    [ "waits for its next attempt after a probe that failed", async () => {
      host.refusal = "send ENETUNREACH";
      await change({ ...eth0, ipv4: "192.0.2.7" });
      await host.clock.advanceWithJobs(0);
      host.refusal = undefined;
      return advertise("Camera 0", { port: 4712 });
    } ],
  ] satisfies [string, () => Promise<CiaoService>][]) {
    it("leaves a name to the service whose records are out under it when that one " + what, async () => {
      const [first] = await announced(1);
      const second = await begin();

      await host.clock.advanceWithJobs(10000);
      assert.deepEqual(namesOf(first, second), [ "Camera 0", "Camera 0 (2)" ]);
      assert.deepEqual([ first.serviceState, second.serviceState ], [ ServiceState.ANNOUNCED, ServiceState.ANNOUNCED ]);
    });
  }

  it("leaves a name to the service asked for later when another host claimed it from the one whose records were out", async () => {
    const [first] = await announced(1);

    host.refusal = "send ENETUNREACH";
    await change({ ...eth0, ipv4: "192.0.2.7" });
    await host.clock.advanceWithJobs(0);
    host.refusal = undefined;
    claim(first);

    const second = advertise("Camera 0", { port: 4712 });

    await host.clock.advanceWithJobs(10000);
    assert.deepEqual(namesOf(first, second), [ "Camera 0 (2)", "Camera 0" ]);
  });

  it("has each service that is being probed hear a response and a probe of another host that concern it, while the others go on", async () => {
    const services = [ "Doorbell", "Kitchen", "Pantry" ].map(name => advertise(name));

    await host.clock.advanceWithJobs(100);
    countFromNow();
    claim(services[1]);
    contest(services[2]);
    await host.clock.advanceWithJobs(1100);
    claim(services[1]);
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual(namesOf(...services), [ "Doorbell", "Kitchen (2)", "Pantry" ]);
    // The third lost the tiebreak and waits a second for it, as the second does for each claim, and with the later one that takes another name.
    assert.deepEqual(host.probes.map(({ at, name }) => [ at, name ]), [
      [ 150, "Doorbell" ], [ 400, "Doorbell" ], [ 1000, "Kitchen" ], ...[ 1000, 1250, 1500 ].map(at => [ at, "Pantry" ]),
      ...[ 2100, 2350, 2600 ].map(at => [ at, "Kitchen (2)" ]),
    ]);
  });

  // What two services at one hostname are left with once another host claims a name of theirs that it holds for good.
  for (const [ what, claimed, names, hostname ] of [
    [ "the name of one, at the hostname they share", new SRVRecord("Kitchen._hap._tcp.local.", "other.local.", 9999, true), [ "Kitchen (2)", "Pantry" ],
      "shared.local." ],
    [ "the hostname, at the next one, under their own names", new ARecord("shared.local.", "192.0.2.77", true), [ "Kitchen", "Pantry" ], "shared-(2).local." ],
  ] satisfies [string, ResourceRecord, string[], string][]) {
    it("keeps two services together that lose " + what, async () => {
      const services = [ "Kitchen", "Pantry" ].map(name => advertise(name, { hostname: "shared" }));

      await host.clock.advanceWithJobs(10000);
      // Both are probed under the claimed name by the second and the third response, if it is theirs, and the third takes it.
      for (const passed of [ 1100, 1100, 10000 ]) {
        respond(claimed);
        await host.clock.advanceWithJobs(passed);
      }
      assert.deepEqual([ namesOf(...services), services.map(service => service.getHostname()) ], [ names, [ hostname, hostname ] ]);
      assert.ok(services.every(({ serviceState }) => serviceState === ServiceState.ANNOUNCED));
    });
  }

  it("has a service that is being probed give its name up to a record in the additional section of a response (RFC 6762 9)", async () => {
    const service = advertise("Kitchen");

    for (const passed of [ 100, 1100 ]) {
      await host.clock.advanceWithJobs(passed);
      host.kernel.multicast(new DNSPacket({
        additionals: [new SRVRecord(service.getFQDN(), "other.local.", 9999, true)], answers: [new SRVRecord("Pantry._hap._tcp.local.", "other.local.", 1, true)],
        type: PacketType.RESPONSE,
      }).encode(), { address: "192.0.2.9" }, eth0.ipv4!);
    }
    assert.deepEqual(namesOf(service), ["Kitchen (2)"]);
  });

  it("announces nothing for a service that is withdrawn once more while its goodbye is being sent and an advertise() waits for that", async () => {
    const [service] = await announced(1);
    const release: (() => void)[] = [];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mock.method((host.responder as any).server, "send", () => new Promise(resolve => release.push(() => resolve({ interface: "eth0", status: "fulfilled" }))));
    void service.end();
    await host.clock.advanceWithJobs(10);
    void service.advertise();
    void service.end();
    assert.equal(release.length, 1);
    release[0]();
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ host.probes, service.serviceState ], [ [], ServiceState.UNANNOUNCED ]);
  });

  it("makes the next attempt of a service two seconds after the one that failed, though its address changes meanwhile", async () => {
    host.refusal = "send ENETUNREACH";

    const service = advertise("Kitchen");

    await host.clock.advanceWithJobs(500);
    host.refusal = undefined;
    await change({ ...eth0, ipv4: "192.0.2.7" });
    await host.clock.advanceWithJobs(10000);
    // The clock makes the random wait of no length ahead of the attempt a millisecond.
    assert.deepEqual([ host.probes.map(({ at }) => at), service.serviceState ], [ [ 0, 2001, 2251, 2501 ], ServiceState.ANNOUNCED ]);
  });

  // A packet that carries a pointer of the service type enumeration (RFC 6763 9): when it left, whom it announces and the type the pointer names.
  type TypeTold = [ at: number, name: string, type: string ];

  const typesTold = (on: string): TypeTold[] => host.responses.filter(response => response.on === on).flatMap(({ at, name, packet }) => (
    [...packet.answers.values()].filter(record => record.name === Responder.SERVICE_TYPE_ENUMERATION_NAME)
      .map((record): TypeTold => [ at, name, instance((record as PTRRecord).ptrName) ])
  ));
  // The three packets of a first announcement, all of which carry it.
  const toldBy = (name: string, type = "_hap"): TypeTold[] => [ 751, 1751, 3751 ].map(at => [ at, name, type ]);
  const inOrder = (told: TypeTold[]): TypeTold[] => told.toSorted(([ at ], [ other ]) => at - other);

  for (const [ what, options, eth0Told, eth1Told ] of [
    [ "one of three", [ {}, {}, {} ], [toldBy("Camera 0")], [toldBy("Camera 0")] ],
    [ "the first that is advertised there", [ { restrictedAddresses: ["eth0"] }, { restrictedAddresses: ["eth1"] }, {} ], [toldBy("Camera 0")], [toldBy("Camera 1")] ],
    [ "one of each type", [ {}, { type: "http" }, { type: "http" } ], [ toldBy("Camera 0"), toldBy("Camera 1", "_http") ],
      [ toldBy("Camera 0"), toldBy("Camera 1", "_http") ] ],
  ] satisfies [string, Partial<ServiceOptions>[], TypeTold[][], TypeTold[][]][]) {
    it("has the pointer to a type multicast on each interface with the announcements of " + what + ", and no more than once a second (RFC 6762 6)", async () => {
      host.interfaces = [ eth0, eth1 ];
      host.responder = new Constructed();
      options.forEach((given, index) => advertise("Camera " + index, given));
      await host.clock.advanceWithJobs(10000);
      assert.deepEqual([ typesTold("eth0"), typesTold("eth1") ], [ eth0Told, eth1Told ].map(told => inOrder(told.flat())));
    });
  }

  /* The next in line carries the pointer from its next packet on, whenever the one before it last did, as a service counts the second of RFC 6762 6 from packets of its
   * own. So the pointer can go out twice within a second there, here 25 ms apart.
   */
  it("has the next service in line carry the pointer to their type once the one that carried it is withdrawn, whose goodbye leaves it out", async () => {
    // The first announcements of the three leave 25 ms apart.
    drawWaits(0, 0.1, 0.2);

    const [ first, second ] = [ 0, 1, 2 ].map(index => advertise("Camera " + index));

    // The first is withdrawn just after its first announcing packet, and the second between its second and its third.
    await host.clock.advanceWithJobs(760);
    void first.end();
    await host.clock.advanceWithJobs(2000);
    void second.end();
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual(typesTold("eth0"), [ [ 751, "Camera 0", "_hap" ], [ 776, "Camera 1", "_hap" ], [ 1776, "Camera 1", "_hap" ], [ 3801, "Camera 2", "_hap" ] ]);
  });

  it("has the pointer to a type multicast once a second as well when every service announces that an address went", async () => {
    host.interfaces = [{ ...eth0, globallyRoutableIpv6: "2001:db8::5" }];
    host.responder = new Constructed();
    await announced(3);
    await change(eth0);
    await host.clock.advanceWithJobs(10000);
    assert.equal(host.responses.length, 9);
    assert.deepEqual(typesTold("eth0"), [ 51, 1051, 3051 ].map(at => [ at, "Camera 0", "_hap" ]));
  });

  it("keeps the name of a service that is probed again and hears its own TXT set from before an update", async () => {
    const service = advertise("Kitchen", { txt: { a: "1" } });

    await host.clock.advanceWithJobs(10000);

    const before = service.txtRecord();

    service.updateTxt({ a: "2" });
    await host.clock.advanceWithJobs(10000);
    await change({ ...eth0, ipv4: "192.0.2.7" });
    await host.clock.advanceWithJobs(100);
    assert.equal(service.serviceState, ServiceState.PROBING);
    respond(before);
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ namesOf(service), service.serviceState ], [ ["Kitchen"], ServiceState.ANNOUNCED ]);
  });

  it("counts no claim on a service that waits to be probed again as a conflict", async () => {
    const cameras = await announced(15);

    // The probes that follow the change all fail, so the services wait two seconds for their next attempt, with their records out.
    host.refusal = "send ENETUNREACH";
    await change({ ...eth0, ipv4: "192.0.2.7" });
    await host.clock.advanceWithJobs(100);
    host.refusal = undefined;
    assert.deepEqual([...new Set(cameras.map(({ serviceState }) => serviceState))], [ServiceState.UNANNOUNCED]);
    claim(...cameras);
    countFromNow();
    advertise("Doorbell");
    await host.clock.advanceWithJobs(1000);
    assert.deepEqual(host.probes.map(({ at, name }) => [ at, name ]), [ 0, 250, 500 ].map(at => [ at, "Doorbell" ]));
  });

  it("has only the services whose own records are heard with a low ttl announce them again", async () => {
    const services = await announced(3);

    respond(...services.slice(1).map(service => new SRVRecord(service.getFQDN(), service.getHostname(), 4711, true, 10)));
    await host.clock.advanceWithJobs(900);
    assert.deepEqual(host.responses.map(({ at, name }) => [ at, name ]), [ [ 0, "Camera 1" ], [ 0, "Camera 2" ] ]);
  });

  // Each keeps the second of RFC 6762 6 from packets of its own, and tells the address again whatever another of them does.
  it("has each of the services at one hostname announce its address again for one low ttl, a second after its own last announcement", async () => {
    const [ kitchen, pantry ] = [ "Kitchen", "Pantry", "Porch" ].map(name => advertise(name, { hostname: "shared", txt: { a: "1" } }));

    advertise("Attic");
    await host.clock.advanceWithJobs(20000);
    countFromNow();
    respond(new SRVRecord(kitchen.getFQDN(), "shared.local.", 4711, true, 10));
    pantry.updateTxt({ a: "2" });
    await host.clock.advanceWithJobs(500);
    respond(new ARecord("shared.local.", "192.0.2.5", true, 10));
    await host.clock.advanceWithJobs(10000);

    const told = host.responses.filter(({ packet }) => [...packet.answers.values()].some(({ name }) => name === "shared.local."));

    // The first of Kitchen's answers its own SRV record. The packet of Pantry is the second of the step for its set, which began at 51.
    assert.deepEqual(told.map(({ at, name }) => [ at, name ]), [ [ 0, "Kitchen" ], [ 500, "Porch" ], [ 1000, "Kitchen" ], [ 1051, "Pantry" ] ]);
  });

  // Each first query waits 225 ms past the five seconds, and a probe that started over would draw a wait of its own, which is the shortest by then.
  it("leaves the first query of each service that waits out the five seconds where it is when an address changes meanwhile", async () => {
    claim(...await announced(15));
    host.random = () => 0.9;
    await host.clock.advanceWithJobs(3000);
    host.random = () => 0;
    await change({ ...eth0, ipv4: "192.0.2.7" });
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ host.probes[0].at, host.probes.length ], [ 5225, 45 ]);
  });

  it("arms no timer that holds the process open while a service waits for its next attempt, for the five seconds and between its queries", async () => {
    const arm = globalThis.setTimeout as unknown as Mock<typeof setTimeout>;

    claim(...await announced(15));

    const armedBefore = arm.mock.callCount();

    await host.clock.advanceWithJobs(10000);
    assert.equal(host.probes[0].at, 5000);
    assert.ok(arm.mock.callCount() > armedBefore);
    assert.deepEqual(arm.mock.calls.filter(({ result }) => result!.hasRef()), []);
  });

  it("sends the first query of a service that waited out the five seconds, though another service met a conflict meanwhile", async () => {
    const [ last, ...fifteen ] = await announced(16);

    claim(...fifteen);
    await host.clock.advanceWithJobs(3000);
    claim(last);
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ host.probes[0].at, host.probes[0].name ], [ 5000, "Camera 1" ]);
  });

  /* The probe of a service has failed, and the engine is told of it in a job of its own. A change of the network in the job between them has that prober start over, and
   * the five seconds would then have its queries leave with those of the next attempt.
   */
  it("sends the queries of one attempt alone when the network changes between the failure of a probe and the end of its attempt", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const engine = host.responder as any;
    const { probe } = engine;

    mock.method(engine, "probe", (...given: unknown[]) => probe.apply(engine, given).catch((error: unknown) => {
      for (let conflict = 0; conflict < 15; conflict++) {
        host.responder.conflictRate.count();
      }
      host.responder.handleNetworkChange({ appeared: ["eth0"], gained: [], lost: [] });
      throw error;
    }), { times: 1 });
    host.refusal = "send ENETUNREACH";
    advertise("Kitchen");
    await host.clock.advanceWithJobs(0);
    host.refusal = undefined;
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual(host.probes.map(({ at }) => at), [ 0, 5000, 5250, 5500 ]);
  });

  // The twin of the row above: the engine is told of a probe that succeeded in a job of its own as well.
  it("probes a service again and announces it once when the network changes between the success of its probe and the end of its attempt", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const engine = host.responder as any;
    const { probe } = engine;

    mock.method(engine, "probe", (...given: unknown[]) => probe.apply(engine, given)
      .then(() => host.responder.handleNetworkChange({ appeared: ["eth0"], gained: [], lost: [] })), { times: 1 });

    const service = advertise("Kitchen");

    await host.clock.advanceWithJobs(20000);
    assert.deepEqual([ host.probes.map(({ at }) => at), host.responses.map(({ at }) => at) ], [ [ 0, 250, 500, 751, 1001, 1251 ], [ 1502, 2502, 4502 ] ]);
    assert.equal(service.serviceState, ServiceState.ANNOUNCED);
  });
});
