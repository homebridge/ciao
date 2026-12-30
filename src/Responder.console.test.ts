import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CiaoService } from "./CiaoService.ts";
import { ServiceState } from "./CiaoService.ts";
import { severalServices } from "./several-services.helpers.ts";

/* What the console of a host with several services is told while something keeps them from being advertised: a network that is away, or another host that contests their
 * names.
 */
describe("Responder, with services that are not advertised", () => {
  const host = severalServices();
  const { advertise, change, claim, contest, eth0, eth1, instance, linesTold, namesOf } = host;

  const failed = (services: string, are: string): string => "CIAO: [" + services + "] Failed probing 5 times in a row, so the " + are + " retried every 2 seconds. ";
  const CAMERAS = "Camera 0._hap._tcp.local., Camera 1._hap._tcp.local., Camera 2._hap._tcp.local.";

  it("tells the console once of services that fail together, at the fifth failure in a row, and once when they are advertised", async () => {
    const lines = linesTold();

    host.refusal = "send ENETUNREACH";
    [ 0, 1, 2 ].forEach(index => advertise("Camera " + index));
    await host.clock.advanceWithJobs(20000);
    // The clock makes the random wait of no length ahead of each retry a millisecond.
    assert.deepEqual(lines.map(([ at, line ]) => [ at, line.split("Last reason")[0] ]), [[ 8004, failed(CAMERAS, "services are not advertised. They are") ]]);

    host.refusal = undefined;
    lines.length = 0;
    await host.clock.advanceWithJobs(20000);
    assert.equal([...host.responder.getAnnouncedServices()].length, 3);
    assert.deepEqual(lines.map(([ , line ]) => line), ["CIAO: [" + CAMERAS + "] The services are advertised now."]);
  });

  it("tells the console by itself of a service that began to fail later, and of one that fails for a reason of its own", async () => {
    const lines = linesTold();

    host.refusal = "send ENETUNREACH";
    [ 0, 1, 2 ].forEach(index => advertise("Camera " + index));
    advertise("Attic", { restrictedAddresses: ["eth1"] });
    await host.clock.advanceWithJobs(3000);
    advertise("Late");
    await host.clock.advanceWithJobs(17000);
    assert.deepEqual(lines.map(([ at, line ]) => [ at, line.split("Last reason")[0] ]), [
      [ 8004, failed(CAMERAS, "services are not advertised. They are") ],
      [ 8004, failed("Attic._hap._tcp.local.", "service is not advertised. It is") ],
      [ 11004, failed("Late._hap._tcp.local.", "service is not advertised. It is") ],
    ]);

    // The network comes back for all but the one whose interface is not there.
    host.refusal = undefined;
    lines.length = 0;
    await host.clock.advanceWithJobs(20000);
    assert.deepEqual(lines.map(([ , line ]) => line), ["CIAO: [" + CAMERAS + ", Late._hap._tcp.local.] The services are advertised now."]);

    lines.length = 0;
    await change(eth0, eth1);
    await host.clock.advanceWithJobs(20000);
    assert.deepEqual(lines.map(([ , line ]) => line), ["CIAO: [Attic._hap._tcp.local.] The service is advertised now."]);
  });

  // The second service is asked for once the console was told of the first, and fails once before the network comes back, so the console is told nothing of it.
  it("names no service the console was not told of as failing in the line on those that are advertised", async () => {
    const lines = linesTold();

    host.refusal = "send ENETUNREACH";
    advertise("Kitchen");
    await host.clock.advanceWithJobs(9000);
    advertise("Pantry");
    await host.clock.advanceWithJobs(500);
    host.refusal = undefined;
    await host.clock.advanceWithJobs(20000);
    assert.equal([...host.responder.getAnnouncedServices()].length, 2);
    assert.deepEqual(lines.map(([ , line ]) => line.split(" Failed probing")[0]), [
      "CIAO: [Kitchen._hap._tcp.local.]",
      "CIAO: [Kitchen._hap._tcp.local.] The service is advertised now.",
    ]);
  });

  // The first service fails four times before its interface comes, and it is being announced as the second, whose interface never comes, fails for the fifth time.
  it("names no service whose announcement has reached a network by then in the line on those that fail", async () => {
    const lines = linesTold();
    const early = advertise("Early", { restrictedAddresses: ["eth1"] });

    await host.clock.advanceWithJobs(1000);
    advertise("Late", { restrictedAddresses: ["eth2"] });
    await host.clock.advanceWithJobs(6000);
    await change(eth0, eth1);
    await host.clock.advanceWithJobs(2100);
    assert.equal(early.serviceState, ServiceState.ANNOUNCING);
    assert.deepEqual(lines.map(([ , line ]) => line.split("] ")[0]), ["CIAO: [Late._hap._tcp.local."]);
  });

  // A service is among the announced ones while its announcement is failing, so that alone does not keep it out of the line.
  it("tells the console once as well of services whose probes get through and whose announcements all fail", async () => {
    const lines = linesTold();

    host.refusalOfResponses = "send EPERM";
    [ 0, 1, 2 ].forEach(index => advertise("Camera " + index));
    await host.clock.advanceWithJobs(40000);
    assert.deepEqual(lines.map(([ , line ]) => line.split(" times")[0]), ["CIAO: [" + CAMERAS + "] Failed announcing 5"]);
  });

  // The network takes packets until just after the third query of the second service, so its probe succeeds and no packet of its announcement leaves.
  it("tells the console of a service that is back once its announcement has reached a network, and not with another before that", async () => {
    const lines = linesTold();

    host.refusal = "send ENETUNREACH";
    advertise("Kitchen");
    await host.clock.advanceWithJobs(1900);

    const second = advertise("Pantry");

    await host.clock.advanceWithJobs(18100);
    host.refusal = undefined;
    await host.clock.advanceWithJobs(2500);
    host.refusal = "send ENETUNREACH";
    await host.clock.advanceWithJobs(500);
    assert.equal(second.serviceState, ServiceState.ANNOUNCING);
    await host.clock.advanceWithJobs(37000);
    host.refusal = undefined;
    await host.clock.advanceWithJobs(20000);
    assert.deepEqual(lines.map(([ , line ]) => line.split(" Failed probing")[0]), [
      "CIAO: [Kitchen._hap._tcp.local., Pantry._hap._tcp.local.]",
      "CIAO: [Kitchen._hap._tcp.local.] The service is advertised now.",
      "CIAO: [Pantry._hap._tcp.local.] The service is advertised now.",
    ]);
  });

  // What another host does for as long as a row has it contest a service, whenever the service has probed or, in the last of these, begun to announce its records.
  const contests: Record<string, (service: CiaoService) => void> = {
    "answers each of its probes": service => service.serviceState === ServiceState.PROBING && claim(service),
    "claims its name after each of its first announcements": service => service.serviceState === ServiceState.ANNOUNCING && claim(service),
    "wins a tiebreak against each of its probes": service => service.serviceState === ServiceState.PROBING && contest(service),
  };

  async function contestFor(milliseconds: number, service: CiaoService, upset: (service: CiaoService) => void): Promise<void> {
    let heard = host.probes.length + host.responses.length;

    for (let passed = 0; passed < milliseconds; passed += 100) {
      await host.clock.advanceWithJobs(100);
      if (host.probes.length + host.responses.length > heard) {
        heard = host.probes.length + host.responses.length;
        upset(service);
      }
    }
  }

  // RFC 6762 9 has a host log an error message when a minute of probing has found no unused name.
  for (const [ what, upset ] of Object.entries(contests)) {
    it("tells the console once of a service that another host has kept from a name for a minute, as it " + what + ", and once when it is advertised", async () => {
      const lines = linesTold();
      const service = advertise("Kitchen");

      service.on("name-change", () => undefined);
      await contestFor(60000, service, upset);
      assert.deepEqual([...lines], []);

      await contestFor(60000, service, upset);
      assert.equal(lines.length, 1);
      assert.ok(lines[0][0] < 67000);
      assert.match(lines[0][1], /^CIAO: \[Kitchen( \(\d+\))?\._hap\._tcp\.local\.\] Another host on the network has kept the service from settling on a name /);

      await host.clock.advanceWithJobs(20000);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
      assert.deepEqual(lines.slice(1).map(([ , line ]) => line), ["CIAO: [" + service.getFQDN() + "] The service is advertised now."]);
    });
  }

  for (const [ what, between ] of [
    [ "an announcement has got through", () => host.clock.advanceWithJobs(20000) ],
    [ "it was withdrawn and asked for again", async service => {
      void service.end();
      await host.clock.advanceWithJobs(0);
      void service.advertise();
    } ],
  ] satisfies [string, (service: CiaoService) => Promise<void>][]) {
    it("tells the console nothing of a service that is contested for less than a minute, and once more for as long after " + what, async () => {
      const lines = linesTold();
      const service = advertise("Kitchen");

      service.on("name-change", () => undefined);
      await contestFor(50000, service, contests["answers each of its probes"]);
      await between(service);
      claim(service);
      await contestFor(50000, service, contests["answers each of its probes"]);
      await host.clock.advanceWithJobs(20000);
      assert.deepEqual([ lines, service.serviceState ], [ [], ServiceState.ANNOUNCED ]);
    });
  }

  // Services that one host begins to contest at one time have their minute together, and one that it begins to contest seconds after them has a minute of its own.
  it("tells the console in one line of ten services that another host has kept from a name together, and in a second one of a service it contests later", async () => {
    const lines = linesTold();
    const names = Array.from({ length: 10 }, (_, index) => "Camera " + index);
    const services = names.slice(0, 5).map(name => advertise(name));

    // Each of them is claimed whenever it has begun to announce its records, so some are between that and the claim as the first of them has had its minute.
    for (let passed = 0; passed < 75000; passed += 200) {
      await host.clock.advanceWithJobs(200);
      if (passed === 600) {
        services.push(...names.slice(5).map(name => advertise(name)));
      } else if (passed === 2000) {
        services.push(advertise("Doorbell"));
      }
      services.filter(({ serviceState }) => serviceState === ServiceState.ANNOUNCING).forEach(service => claim(service));
    }

    const bracketed = (...of: string[]): string => "CIAO: [" + of.map(name => name + "._hap._tcp.local.").join(", ") + "] ";

    assert.deepEqual(lines.map(([ , line ]) => line), [
      bracketed(...names) + "Another host on the network has kept the services from settling on a name for a minute, so they are not advertised. They go on trying.",
      bracketed("Doorbell") + "Another host on the network has kept the service from settling on a name for a minute, so it is not advertised. It goes on trying.",
    ]);

    // The host lets go of them all at once, and each is told of by its own announcement all the same, as a line on several could name one that is still contested.
    await host.clock.advanceWithJobs(20000);
    assert.deepEqual(lines.slice(2).map(([ , line ]) => line), [ ...names, "Doorbell" ].map(name => bracketed(name) + "The service is advertised now."));
  });

  // The host lets the first alone for the seconds in which its minute ends, so the line is printed for the second, which was first contested three seconds after it.
  it("names a service that was contested seconds earlier in the line on the one whose minute ends, though that service is contested no more", async () => {
    const lines = linesTold();
    const early = advertise("Early");
    const contestEach = async (milliseconds: number, ...services: CiaoService[]): Promise<void> => {
      for (let passed = 0; passed < milliseconds; passed += 100) {
        await host.clock.advanceWithJobs(100);

        for (const service of services.filter(({ serviceState }) => serviceState === ServiceState.PROBING)) {
          contest(service);
        }
      }
    };

    await contestEach(3000, early);

    const late = advertise("Late");

    await contestEach(56300, early, late);
    await contestEach(8000, late);
    assert.deepEqual(lines.filter(([ , line ]) => line.includes("Another host")).map(([ , line ]) => line.split("] ")[0]),
      ["CIAO: [Early._hap._tcp.local., Late._hap._tcp.local."]);
  });

  // The host claims each name 900 ms after the first packet that announces it, so the service it goes on contesting has such a packet out as the other one is back.
  it("tells the console of a service that another host let go of as advertised, and not of one beside it that is still contested", async () => {
    const lines = linesTold();
    const [ kitchen, pantry ] = [ "Kitchen", "Pantry" ].map(name => advertise(name));
    const claimLate = async (milliseconds: number, ...services: CiaoService[]): Promise<void> => {
      for (let passed = 0; passed < milliseconds; passed += 100) {
        await host.clock.advanceWithJobs(100);
        for (const service of services.filter(({ serviceState }) => serviceState === ServiceState.ANNOUNCING)) {
          if (Date.now() - host.start - host.responses.findLast(({ name }) => name === instance(service.getFQDN()))!.at >= 900) {
            claim(service);
          }
        }
      }
    };

    await claimLate(65000, kitchen, pantry);
    assert.deepEqual(lines.map(([ , line ]) => line.split("] ")[0]), ["CIAO: [Kitchen._hap._tcp.local., Pantry._hap._tcp.local."]);

    await claimLate(10000, pantry);
    assert.deepEqual([ kitchen, pantry ].map(({ serviceState }) => serviceState === ServiceState.ANNOUNCED), [ true, false ]);
    assert.deepEqual(lines.slice(1).map(([ , line ]) => line), ["CIAO: [Kitchen._hap._tcp.local.] The service is advertised now."]);

    await host.clock.advanceWithJobs(20000);
    assert.deepEqual(lines.slice(2).map(([ , line ]) => line), ["CIAO: [Pantry._hap._tcp.local.] The service is advertised now."]);
  });

  it("tells the console of a contested service a minute after the first contest, though an attempt of it failed meanwhile for a network that was away", async () => {
    const lines = linesTold();
    const service = advertise("Kitchen");

    service.on("name-change", () => undefined);
    await contestFor(30000, service, contests["answers each of its probes"]);

    const asked = host.probes.length;

    host.refusal = "send ENETUNREACH";
    await host.clock.advanceWithJobs(1500);
    host.refusal = undefined;
    assert.equal(host.probes.length, asked + 1);

    await contestFor(35000, service, contests["answers each of its probes"]);
    assert.equal(lines.length, 1);
    assert.match(lines[0][1], /Another host on the network has kept the service/);
    assert.ok(lines[0][0] > 60000 && lines[0][0] < 62000);
  });

  // The first is told of as failing, and the network is back as the second is asked for, so another host contests the two from one moment on.
  it("names no service the console was told of as failing in the line on those that another host contests", async () => {
    const lines = linesTold();

    host.refusal = "send ENETUNREACH";

    const kitchen = advertise("Kitchen");

    await host.clock.advanceWithJobs(10000);
    host.refusal = undefined;

    const services = [ kitchen, advertise("Pantry") ];

    services.forEach(service => service.on("name-change", () => undefined));
    await contestFor(65000, kitchen, () => services.forEach(contests["answers each of its probes"]));
    assert.deepEqual(lines.map(([ , line ]) => /^CIAO: \[(\w+)[^,]*\] (Failed probing|Another host)/.exec(line)?.slice(1)),
      [ [ "Kitchen", "Failed probing" ], [ "Pantry", "Another host" ] ]);
  });

  // The console knows that the service is not advertised, so the failures that follow the contest add nothing to it.
  it("tells the console nothing more of a service it was told of as contested whose attempts then all fail, and once when it is advertised", async () => {
    const lines = linesTold();
    const service = advertise("Kitchen");

    await contestFor(65000, service, contests["wins a tiebreak against each of its probes"]);
    assert.equal(lines.length, 1);
    assert.match(lines[0][1], /Another host on the network has kept the service/);

    host.refusal = "send ENETUNREACH";
    await host.clock.advanceWithJobs(30000);
    assert.equal(lines.length, 1);

    host.refusal = undefined;
    await host.clock.advanceWithJobs(20000);
    assert.deepEqual(lines.slice(1).map(([ , line ]) => line), ["CIAO: [" + service.getFQDN() + "] The service is advertised now."]);
  });

  /* The second takes another name at its first query, as the first holds the one it was given. The network is away from 1600 to 10000 ms, so its announcement and the
   * attempts that follow fail, too few times for a line, and another host contests it from its next attempt on.
   */
  it("counts the minute of a service from the first contest of another host and not from a name that another service of the host holds", async () => {
    const lines = linesTold();
    const [ , second ] = [ 4711, 4712 ].map(port => advertise("Kitchen", { port }));

    second.on("name-change", () => undefined);
    await host.clock.advanceWithJobs(1600);
    assert.deepEqual(namesOf(second), ["Kitchen (2)"]);

    host.refusal = "send ENETUNREACH";
    await host.clock.advanceWithJobs(8400);
    host.refusal = undefined;
    assert.deepEqual([ host.responses.at(-1)!.name, second.serviceState ], [ "Kitchen (2)", ServiceState.UNANNOUNCED ]);
    await contestFor(65000, second, contests["answers each of its probes"]);
    assert.equal(lines.length, 1);
    assert.match(lines[0][1], /Another host on the network has kept the service/);
    assert.ok(lines[0][0] > 70000 && lines[0][0] < 72000);
  });

  it("names a service in that line as it was called until then when the claim at the end of its minute takes the name", async () => {
    const lines = linesTold();
    const service = advertise("Kitchen");
    // What the service was called ahead of the last claim, which brings the line, and what it is called after it.
    const called = { after: "", before: "" };

    service.on("name-change", () => undefined);
    // Every second claim takes a name. A tiebreak lost ahead of them all has the one that ends the minute be such a claim.
    await host.clock.advanceWithJobs(100);
    contest(service);
    await contestFor(62000, service, () => {
      if (lines.length === 0) {
        called.before = service.getFQDN();
        claim(service);
        called.after = service.getFQDN();
      }
    });
    assert.notEqual(called.after, called.before);
    assert.deepEqual(lines.map(([ , line ]) => line.split("] ")[0]), ["CIAO: [" + called.before]);
  });
});
