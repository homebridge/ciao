import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CiaoService } from "./CiaoService.ts";
import { ServiceState } from "./CiaoService.ts";
import { dnsTypeToString } from "./coder/dns-string-utils.ts";
import { DNSPacket, PacketType } from "./coder/DNSPacket.ts";
import { ARecord } from "./coder/records/ARecord.ts";
import { SRVRecord } from "./coder/records/SRVRecord.ts";
import type { ResourceRecord } from "./coder/ResourceRecord.ts";
import { severalServices } from "./several-services.helpers.ts";

/* What a host withdraws when a service of it leaves (RFC 6762 10.1), while another host has claimed one of its names or another service of the host is at its hostname,
 * read from the datagrams of the host of severalServices().
 */
describe("Responder, with a service that says goodbye", () => {
  const host = severalServices();
  const { advertise, change, claim, countFromNow, drawWaits, eth0, instance, respond } = host;

  // The records of every goodbye that left since the time the row counts from, a list for each packet: its answers, by their types and the names they stand under.
  const withdrawn = (): string[][] => host.responses.map(({ packet }) => [...packet.answers.values()]).filter(answers => answers.every(({ ttl }) => ttl === 0))
    .map(answers => answers.map(({ name, type }) => dnsTypeToString(type) + " " + instance(name)));

  // The goodbye for everything that is out under the instance name given, and the one for the addresses under the hostname given.
  const forInstance = (name: string): string[] => [ "PTR _hap", "SRV " + name, "TXT " + name ];
  const forHostname = (name: string): string[] => ["A " + name];

  // Another host's record under the instance name of "Kitchen", and the one under its hostname.
  const claimOfInstance = new SRVRecord("Kitchen._hap._tcp.local.", "other.local.", 9999, true);
  const claimOfHostname = new ARecord("bridge.local.", "192.0.2.77", true);

  async function announcedAtBridge(...names: string[]): Promise<CiaoService[]> {
    const services = names.map(name => advertise(name, { hostname: "bridge" }));

    await host.clock.advanceWithJobs(10000);
    assert.ok(services.every(({ serviceState }) => serviceState === ServiceState.ANNOUNCED));
    countFromNow();
    return services;
  }

  // Has the services probed again for an address that moved, up to the wait for the answers to their first query.
  async function probeAgain(): Promise<void> {
    await change({ ...eth0, ipv4: "192.0.2.7" });
    await host.clock.advanceWithJobs(100);
  }

  for (const [ where, place ] of [
    [ "that is announced", async () => undefined ], [ "that is being probed again", probeAgain ],
  ] satisfies [string, () => Promise<void>][]) {
    for (const [ what, claims, expected ] of [
      [ "the instance name alone", [[claimOfInstance]], [forHostname("bridge")] ],
      [ "the hostname alone", [[claimOfHostname]], [forInstance("Kitchen")] ],
      [ "both names", [[ claimOfInstance, claimOfHostname ]], [] ],
      [ "the instance name and, in a response of its own, one on the hostname", [ [claimOfInstance], [claimOfHostname] ], [] ],
    ] satisfies [string, ResourceRecord[][], string[][]][]) {
      it("withdraws only what is out under a name nobody claimed when end() follows a claim on " + what + " of a service " + where, async () => {
        const [kitchen] = await announcedAtBridge("Kitchen");

        await place();
        for (const claimed of claims) {
          respond(...claimed);
          await host.clock.advanceWithJobs(300);
        }
        void kitchen.end();
        await host.clock.advanceWithJobs(10000);
        assert.deepEqual(withdrawn(), expected);
      });
    }
  }

  // Every host heard the claim, so it is weighed for each service at the hostname, and none of them has the address left to withdraw (RFC 6762 10.2).
  for (const [ where, place ] of [
    [ "are announced", async () => undefined ], [ "are being probed again", probeAgain ],
  ] satisfies [string, () => Promise<void>][]) {
    it("withdraws no address at a shutdown() that follows a claim on the hostname of two services that " + where, async () => {
      await announcedAtBridge("Kitchen", "Pantry");
      await place();
      respond(claimOfHostname);
      await host.clock.advanceWithJobs(300);
      void host.responder.shutdown();
      await host.clock.advanceWithJobs(10000);
      assert.deepEqual(withdrawn(), [ forInstance("Kitchen"), forInstance("Pantry") ]);
    });
  }

  // The names a goodbye withdraws are those that are out as it is asked for, so a claim that is heard after that must find it sent (RFC 6762 10.2).
  it("says goodbye in the call of end() and of shutdown(), with nothing heard between the two", async () => {
    const [kitchen] = await announcedAtBridge("Kitchen", "Pantry", "Porch");

    void kitchen.end();
    assert.deepEqual(withdrawn(), [forInstance("Kitchen")]);

    void host.responder.shutdown();
    assert.deepEqual(withdrawn(), [ forInstance("Kitchen"), forInstance("Pantry"), [ ...forInstance("Porch"), ...forHostname("bridge") ] ]);
    respond(claimOfInstance, claimOfHostname);
    await host.clock.advanceWithJobs(10000);
    assert.equal(withdrawn().length, 3);
  });

  // The address is still out for the one that lost its instance name, so whichever of the two is taken last withdraws it.
  for (const [ which, expected ] of [
    [ "first", [[ ...forInstance("Pantry"), ...forHostname("bridge") ]] ],
    [ "last", [ forInstance("Kitchen"), forHostname("bridge") ] ],
  ] satisfies [string, string[][]][]) {
    it("withdraws the address of two services at one hostname once at a shutdown() that follows a claim on the instance name of the one announced " + which
      + ", while both are being probed again", async () => {
      const [ kitchen, pantry ] = await announcedAtBridge("Kitchen", "Pantry");

      await probeAgain();
      claim(which === "first" ? kitchen : pantry);
      await host.clock.advanceWithJobs(300);
      void host.responder.shutdown();
      await host.clock.advanceWithJobs(10000);
      assert.deepEqual(withdrawn(), expected);
    });
  }

  // The first goodbye that fails is the one a shutdown() rejects with, so which it is does not turn on who was contested.
  it("withdraws the services at a shutdown() in the order they were first announced in, one that was claimed and is announced again among them", async () => {
    const [kitchen] = await announcedAtBridge("Kitchen", "Pantry");

    claim(kitchen);
    await host.clock.advanceWithJobs(10000);
    assert.equal(kitchen.serviceState, ServiceState.ANNOUNCED);
    countFromNow();
    void host.responder.shutdown();
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual(withdrawn(), [ forInstance("Kitchen"), [ ...forInstance("Pantry"), ...forHostname("bridge") ] ]);
  });

  it("leaves the address of two services at one hostname when one ends just after another host claimed the instance name of the other", async () => {
    const [ kitchen, pantry ] = await announcedAtBridge("Kitchen", "Pantry");

    claim(pantry);
    void kitchen.end();
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual([ withdrawn(), pantry.serviceState ], [ [forInstance("Kitchen")], ServiceState.ANNOUNCED ]);
  });

  // The host that sent it holds the hostname, and a goodbye for the address would take its own out of every cache (RFC 6762 10.2).
  it("leaves the address of a service that is being probed again when end() follows a claim on its hostname in a response sent to this host alone", async () => {
    const [kitchen] = await announcedAtBridge("Kitchen");

    await probeAgain();
    host.responder.handleResponse(new DNSPacket({ answers: [claimOfHostname], type: PacketType.RESPONSE }),
      { address: "192.0.2.9", direct: true, interface: "eth0", port: 5353 });
    void kitchen.end();
    await host.clock.advanceWithJobs(10000);
    assert.deepEqual(withdrawn(), [forInstance("Kitchen")]);
  });

  // A response sent to this host alone counts for the service that asked and for no other (RFC 6762 6). Were it to take the hostname from the one that stays announced as
  // well, that one would have it out no more until it is announced anew.
  it("leaves the address of two services at one hostname to the one that stayed announced when a response sent to this host alone claimed the hostname from the other",
    async () => {
      const [ kitchen, pantry ] = await announcedAtBridge("Kitchen", "Pantry");

      drawWaits(0, 0.9);
      await change({ ...eth0, ipv4: "192.0.2.7" });
      await host.clock.advanceWithJobs(800);
      assert.deepEqual([ [...host.responder.getAnnouncedServices()], pantry.serviceState ], [ [kitchen], ServiceState.PROBING ]);
      host.responder.handleResponse(new DNSPacket({ answers: [claimOfHostname], type: PacketType.RESPONSE }),
        { address: "192.0.2.9", direct: true, interface: "eth0", port: 5353 });
      await host.clock.advanceWithJobs(10000);
      assert.deepEqual([ pantry.serviceState, pantry.getHostname() ], [ ServiceState.ANNOUNCED, "bridge.local." ]);
      countFromNow();
      for (const service of [ pantry, kitchen ]) {
        void service.end();
        await host.clock.advanceWithJobs(1000);
      }
      assert.deepEqual(withdrawn(), [ forInstance("Pantry"), [ ...forInstance("Kitchen"), ...forHostname("bridge") ] ]);
    });
});
