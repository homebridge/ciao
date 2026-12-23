import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { Announcer } from "./Announcer.ts";
import { CiaoService, ServiceState } from "../CiaoService.ts";
import { DNSPacket, RType } from "../coder/DNSPacket.ts";
import { AAAARecord } from "../coder/records/AAAARecord.ts";
import type { NSECRecord } from "../coder/records/NSECRecord.ts";
import type { ResourceRecord } from "../coder/ResourceRecord.ts";
import type { NetworkInterface, NetworkManager } from "../NetworkManager.ts";
import { InterfaceNotFoundError } from "../util/errors.ts";
import { FakeClock } from "../fake-clock.helpers.ts";

describe("Announcer", () => {
  describe("sendResponseAddingAddressRecords - sync throw handling", () => {
    beforeEach(() => {
      // The function builds a DNSPacket via createDNSResponsePacketsFromRRSet
      // which validates record shapes. We don't care about the packet content
      // here — server.send is the unit under test — so stub it out.
      mock.method(DNSPacket, "createDNSResponsePacketsFromRRSet", () => ({} as DNSPacket));
    });

    afterEach(() => {
      mock.reset();
    });
    // Regression: MDNSServer.send throws InterfaceNotFoundError synchronously
    // when the socket for the requested interface has been torn down (network
    // change race). Previously that throw escaped the Promise.race wrapper,
    // propagated through sendAnnouncement (invoked via setTimeout) and
    // surfaced as an uncaughtException — crashing the host process.
    it("converts a synchronous send throw into a rejected SendResult", async () => {
      const thrownError = new InterfaceNotFoundError("socket gone");

      const server = {
        getBoundInterfaceNames: () => ["eth0"],
        send: mock.fn(() => {
          throw thrownError;
        }),
      };

      // Minimal nsec stand-ins — the function only reads/writes .ttl on these
      // when goodbye=true, so plain objects are fine for goodbye=false.
      const nsec = { ttl: 120 };
      const serviceNsec = { ttl: 120 };

      const service = {
        advertisesOnInterface: () => true,
        aRecord: () => undefined,
        aaaaRecord: () => undefined,
        aaaaRoutableRecord: () => undefined,
        aaaaUniqueLocalRecord: () => undefined,
        addressNSECRecord: () => nsec,
        serviceNSECRecord: () => serviceNsec,
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const results = await (Announcer as any).sendResponseAddingAddressRecords(
        server, service, [], false,
      );

      assert.equal(server.send.mock.callCount(), 1);
      assert.equal(results.length, 1);
      assert.partialDeepStrictEqual(results[0], {
        status: "rejected",
        interface: "eth0",
        reason: thrownError,
      });
    });

    it("does not let the throw escape to the caller", () => {
      // The race-wrapping in the fix means the returned promise resolves
      // (with a rejected SendResult) rather than rejecting. A regression
      // would surface here as a synchronous throw escaping the call.
      const server = {
        getBoundInterfaceNames: () => ["eth0"],
        send: () => {
          throw new InterfaceNotFoundError("socket gone");
        },
      };
      const nsec = { ttl: 120 };
      const service = {
        advertisesOnInterface: () => true,
        aRecord: () => undefined,
        aaaaRecord: () => undefined,
        aaaaRoutableRecord: () => undefined,
        aaaaUniqueLocalRecord: () => undefined,
        addressNSECRecord: () => nsec,
        serviceNSECRecord: () => nsec,
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      assert.doesNotThrow(() => (Announcer as any).sendResponseAddingAddressRecords(
        server, service, [], false,
      ));
    });
  });

  describe("sendResponseAddingAddressRecords - send timeout", () => {
    afterEach(() => {
      mock.reset();
    });

    // Every send used to leave a 200 ms timer running after the packet was out, which held the event loop open for that long.
    it("leaves no timer behind once the packet is sent", async () => {
      const clock = new FakeClock();

      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: "Kitchen", port: 4711, type: "hap" });
      const server = {
        getBoundInterfaceNames: () => ["eth0"],
        send: mock.fn(() => Promise.resolve({ status: "fulfilled", interface: "eth0" })),
      };

      service.rebuildServiceRecords();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const results = await (Announcer as any).sendResponseAddingAddressRecords(server, service, [service.srvRecord()], false);

      assert.deepEqual(results, [{ status: "fulfilled", interface: "eth0" }]);
      assert.equal(clock.timerCount, 0);
    });
  });

  describe("an announcement whose records are too big for one packet", () => {
    afterEach(() => {
      mock.reset();
    });

    // Eight TXT entries of 200 octets take the record set past the 1440 octets of one packet, and the packet build throws. The send runs from the
    // announcer's timer, so the throw escaped as an uncaught exception.
    it("rejects the announcement instead of throwing out of its timer", async () => {
      const clock = new FakeClock();

      const eth0: NetworkInterface = { name: "eth0", loopback: false, mac: "00:00:5e:00:53:01", ipv4: "192.0.2.1" };
      const networkManager = { getInterfaceMap: () => new Map([[ eth0.name, eth0 ]]) } as unknown as NetworkManager;
      const txt = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [ "key" + index, "x".repeat(200) ]));
      const service = new CiaoService(networkManager, { name: "Kitchen", port: 4711, txt, type: "hap" });
      const server = {
        getBoundInterfaceNames: () => ["eth0"],
        send: mock.fn(() => Promise.resolve({ status: "fulfilled", interface: "eth0" })),
      };

      service.rebuildServiceRecords();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const announcement = new Announcer(server as any, service, { repetitions: 1 }).announce();
      const outcome = announcement.then(() => "resolved", (reason: Error) => reason.message);

      assert.doesNotThrow(() => clock.advance(0));
      assert.match(await outcome, /Couldn't construct a dns response packet/);
      assert.equal(server.send.mock.callCount(), 0);
    });
  });

  describe("an announcement whose service leaves ANNOUNCING while its packet is being sent", () => {
    afterEach(() => {
      mock.reset();
    });

    it("rejects with the cancel reason once the packet is sent, so whoever waits on it settles", async () => {
      const clock = new FakeClock();

      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: "Kitchen", port: 4711, type: "hap" });
      const outcomes: unknown[] = [];
      let releaseSend = (): void => undefined;
      const server = {
        getBoundInterfaceNames: () => ["eth0"],
        send: mock.fn(() => new Promise(resolve => {
          releaseSend = () => resolve({ status: "fulfilled", interface: "eth0" });
        })),
      };

      service.serviceState = ServiceState.ANNOUNCING;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      new Announcer(server as any, service, { repetitions: 1 }).announce().then(() => outcomes.push("resolved"), reason => outcomes.push(reason));

      await clock.advanceWithJobs(0);
      assert.equal(server.send.mock.callCount(), 1);

      service.serviceState = ServiceState.UNANNOUNCED;
      releaseSend();
      await clock.advanceWithJobs(0);

      assert.deepEqual(outcomes, [Announcer.CANCEL_REASON]);
    });
  });

  describe("goodbye keeping the address records (#20)", () => {
    function sentRecords(keepAddressRecords: boolean) {
      const packetSpy = mock.method(DNSPacket, "createDNSResponsePacketsFromRRSet", () => ({} as DNSPacket));
      const server = {
        getBoundInterfaceNames: () => ["eth0"],
        send: mock.fn(() => Promise.resolve({ status: "fulfilled", interface: "eth0" })),
      };
      const aRecord = { ttl: 120 } as ResourceRecord;
      const nsec = { ttl: 120 } as ResourceRecord;
      const serviceNsec = { ttl: 120 } as ResourceRecord;
      const service = {
        advertisesOnInterface: () => true,
        aRecord: () => aRecord,
        aaaaRecord: () => undefined,
        aaaaRoutableRecord: () => undefined,
        aaaaUniqueLocalRecord: () => undefined,
        addressNSECRecord: () => nsec,
        serviceNSECRecord: () => serviceNsec,
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (Announcer as any).sendResponseAddingAddressRecords(server, service, [], true, keepAddressRecords);
      const rrSet = packetSpy.mock.calls[0].arguments[0]!;
      packetSpy.mock.restore();
      return { rrSet, aRecord, nsec, serviceNsec };
    }

    it("withdraws the address records when no other service uses the hostname", () => {
      const { rrSet, aRecord, nsec } = sentRecords(false);
      assert.ok(rrSet.answers.includes(aRecord));
      assert.ok(rrSet.additionals!.includes(nsec));
      assert.equal(aRecord.ttl, 0);
    });

    it("leaves the address records alone when another service still uses the hostname", () => {
      const { rrSet, aRecord, nsec, serviceNsec } = sentRecords(true);
      assert.ok(!rrSet.answers.includes(aRecord));
      assert.ok(!rrSet.additionals!.includes(nsec));
      assert.ok(rrSet.additionals!.includes(serviceNsec));
    });
  });

  describe("sendResponseAddingAddressRecords - IPv6 socket", () => {
    // The bound interface names include each interface's IPv6 socket, "<name>/6", while the
    // service's address records are keyed by the interface's own name.
    it("adds the interface's address records to an announcement on its IPv6 socket", async () => {
      const packetSpy = mock.method(DNSPacket, "createDNSResponsePacketsFromRRSet", () => ({} as DNSPacket));
      const aaaaRecord = new AAAARecord("host.local.", "fe80::1");
      const server = {
        getBoundInterfaceNames: () => ["eth0/6"],
        send: mock.fn(() => Promise.resolve({ status: "fulfilled", interface: "eth0/6" })),
      };
      const nsec = { ttl: 120 };
      const service = {
        advertisesOnInterface: () => true,
        aRecord: () => undefined,
        aaaaRecord: (name: string) => name === "eth0" ? aaaaRecord : undefined,
        aaaaRoutableRecord: () => undefined,
        aaaaUniqueLocalRecord: () => undefined,
        addressNSECRecord: () => nsec,
        serviceNSECRecord: () => nsec,
      };

      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (Announcer as any).sendResponseAddingAddressRecords(server, service, [], false);

        assert.equal(packetSpy.mock.callCount(), 1);
        assert.ok(packetSpy.mock.calls[0].arguments[0]!.answers.includes(aaaaRecord));
      } finally {
        packetSpy.mock.restore();
      }
    });
  });

  describe("sendResponseAddingAddressRecords - address NSEC", () => {
    // An announcement's address NSEC lists the address types of the interface it goes out on, on either of that interface's sockets.
    for (const name of ["eth0", "eth0/6"]) {
      it(`lists only the address types of the interface an announcement on ${name} goes out on`, async () => {
        const packetSpy = mock.method(DNSPacket, "createDNSResponsePacketsFromRRSet", () => ({} as DNSPacket));
        const eth0: NetworkInterface = { name: "eth0", loopback: false, mac: "00:00:5e:00:53:01", ipv4: "192.0.2.1" };
        const networkManager = { getInterfaceMap: () => new Map([[ eth0.name, eth0 ]]) } as unknown as NetworkManager;
        const service = new CiaoService(networkManager, { name: "Kitchen", port: 4711, type: "hap" });
        const server = {
          getBoundInterfaceNames: () => [name],
          send: mock.fn(() => Promise.resolve({ status: "fulfilled", interface: name })),
        };

        service.rebuildServiceRecords();

        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await (Announcer as any).sendResponseAddingAddressRecords(server, service, [], false);

          const additionals: ResourceRecord[] = packetSpy.mock.calls[0].arguments[0]!.additionals ?? [];
          const addressNSEC = additionals.find(record => record.name === service.getHostname()) as NSECRecord | undefined;

          assert.deepEqual(addressNSEC?.rrTypeWindows.flatMap(window => window.rrtypes), [RType.A]);
        } finally {
          packetSpy.mock.restore();
        }
      });
    }
  });
});
