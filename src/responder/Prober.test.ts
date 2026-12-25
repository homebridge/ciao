import assert from "node:assert/strict";
import type { Mock } from "node:test";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { ServiceOptions } from "../CiaoService.ts";
import { CiaoService, ServiceState } from "../CiaoService.ts";
import type { DNSProbeQueryDefinition } from "../coder/DNSPacket.ts";
import { DNSPacket, PacketType, QType } from "../coder/DNSPacket.ts";
import { Question } from "../coder/Question.ts";
import type { EndpointInfo, MDNSServer, TimedSendResult } from "../MDNSServer.ts";
import type { NetworkManager } from "../NetworkManager.ts";
import type { Responder } from "../Responder.ts";
import { Prober } from "./Prober.ts";
import { FakeClock } from "../fake-clock.helpers.ts";
import { reachedNetwork } from "../fake-sockets.helpers.ts";

let clock: FakeClock;

const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
const sentPacket: TimedSendResult = { interface: "en0", status: "fulfilled" };

/**
 * Enough of a CiaoService for the Prober to build its record set and name its
 * questions. The Prober only reads these, so plain stand-ins are fine.
 */
function fakeService() {
  // The Prober sorts its record set with rrComparator, which reads class, type and
  // the raw rdata off each record - so the stand-ins need those three.
  const record = (type: number) => ({
    flushFlag: true,
    class: 1,
    type,
    getRawData: () => Buffer.from([ type ]),
  });

  return {
    serviceState: ServiceState.PROBING,
    getFQDN: () => "Test._hap._tcp.local.",
    getHostname: () => "Test.local.",
    getLowerCasedFQDN: () => "test._hap._tcp.local.",
    getLowerCasedHostname: () => "test.local.",
    srvRecord: () => record(33),
    txtRecord: () => record(16),
    ptrRecord: () => record(12),
    subtypePtrRecords: () => [],
    allAddressRecords: () => [],
    advertisesOnInterface: () => true,
  };
}

describe("Prober", () => {
  describe("send failure handling", () => {
    let errorSpy: Mock<typeof console.error>;
    let logSpy: Mock<typeof console.log>;
    let warnSpy: Mock<typeof console.warn>;

    beforeEach(() => {
      errorSpy = mock.method(console, "error", () => {
        // keep any unexpected error out of the test output
      });
      logSpy = mock.method(console, "log", () => {
        // as above
      });
      warnSpy = mock.method(console, "warn", () => {
        // as above
      });
    });

    afterEach(() => {
      mock.reset();
    });

    // Regression: sendQueryBroadcast builds and encodes the packet synchronously, so
    // an oversized probe query throws rather than rejecting. sendProbeRequest runs
    // from a setTimeout callback, so that throw used to escape as an uncaught
    // exception and take the host process down with it. It must fail just the probe.
    it("rejects the probe promise when the query cannot be built", async () => {
      const thrown = new Error("Probe query packet exceeds the mtu size (1600>1440).");
      const server = {
        sendQueryBroadcast: mock.fn(() => {
          throw thrown;
        }),
      };
      const responder = { getAnnouncedServices: () => [] };
      const service = fakeService();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const prober = new Prober(responder as any, server as any, service as any);

      const clock = new FakeClock();
      const probing = prober.probe();
      // probe() arms the first query behind a random jitter of up to PROBE_INTERVAL
      clock.advance(250);

      await assert.rejects(probing, error => error === thrown);
      assert.equal(server.sendQueryBroadcast.mock.callCount(), 1);
    });

    // Regression (homebridge/ciao#72): a failing probe is retried every 2 seconds by the
    // Responder, so logging it to the console here put a line out on every attempt,
    // forever. The failure still reaches the caller through the rejected promise, and
    // whatever actually broke is reported by MDNSServer - the console gets nothing.
    it("keeps a failing probe off the console", async () => {
      const server = {
        sendQueryBroadcast: mock.fn(() => {
          throw new Error("Probe query packet exceeds the mtu size (1600>1440).");
        }),
      };
      const responder = { getAnnouncedServices: () => [] };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const prober = new Prober(responder as any, server as any, fakeService() as any);

      const clock = new FakeClock();
      const probing = prober.probe();
      probing.catch(() => {
        // the rejection is the caller's channel - asserted in the test above
      });
      clock.advance(250);
      await Promise.resolve();

      assert.equal(errorSpy.mock.callCount(), 0);
      assert.equal(logSpy.mock.callCount(), 0);
      assert.equal(warnSpy.mock.callCount(), 0);
    });

    it("does not let the throw escape the timer callback", () => {
      const server = {
        sendQueryBroadcast: () => {
          throw new Error("nope");
        },
      };
      const responder = { getAnnouncedServices: () => [] };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const prober = new Prober(responder as any, server as any, fakeService() as any);

      const clock = new FakeClock();
      const probing = prober.probe();
      probing.catch(() => {
        // expected - asserted in the test above
      });

      assert.doesNotThrow(() => clock.advance(250));
    });
  });

  describe("conflicts with services of the same responder (#20)", () => {
    function makeService(options: Partial<ServiceOptions>): CiaoService {
      return new CiaoService(networkManager, { name: "Living Room", type: "http", port: 4711, ...options });
    }

    function hasLocalConflict(announced: CiaoService, probing: CiaoService): boolean {
      const responder = { getAnnouncedServices: () => [ announced ] };
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const prober = new Prober(responder as any, {} as any, probing);
      const handleNameChange = mock.method(prober as any, "handleNameChange", () => { /* no-op */ });
      (prober as any).checkLocalConflicts();
      /* eslint-enable @typescript-eslint/no-explicit-any */
      return handleNameChange.mock.callCount() > 0;
    }

    it("lets two services of different types keep the same name", () => {
      // both derive the hostname "Living-Room.local." from the name
      assert.equal(hasLocalConflict(makeService({ type: "http" }), makeService({ type: "ipp" })), false);
    });

    it("still renames a service whose name and type are taken", () => {
      assert.equal(hasLocalConflict(makeService({}), makeService({ port: 4712 })), true);
    });

    it("still renames a service whose hostname is taken with other addresses", () => {
      assert.equal(hasLocalConflict(makeService({ type: "http" }), makeService({ type: "ipp", disabledIpv6: true })), true);
    });
  });

  /* A tiebreak lost or a rename taken while a probe query is in flight ends the attempt that query belongs to, and probing starts over one second later:
   * after a lost tiebreak as RFC 6762 section 8.2 sets, and after a rename by the Prober's own back-off, with the renamed records (section 8.1). Each row
   * holds the second query open, because the Prober answers no traffic until its first query has gone out, ends the attempt while that query is held, and
   * reads what the query does once its send resolves.
   */
  describe("an attempt that ends while a probe query is in flight", () => {
    const endpoint: EndpointInfo = { address: "192.168.1.2", interface: "en0", port: 5353 };
    const failedSend: TimedSendResult = { interface: "en0", reason: new Error("The fake server fails this send."), status: "rejected" };

    interface HeldQuery {
      prober: Prober;
      rejection: Mock<() => void>;
      release: (results: TimedSendResult[]) => void;
      server: { sendQueryBroadcast: Mock<(...parameters: [DNSProbeQueryDefinition, CiaoService]) => Promise<TimedSendResult[]>> };
      service: CiaoService;
      twin: CiaoService;
    }

    beforeEach(() => {
      clock = new FakeClock();
      // The first query goes out at once rather than after its random delay.
      mock.method(Math, "random", () => 0);
    });

    afterEach(() => {
      mock.reset();
    });

    /* Starts a Prober on a service named "Kitchen" over a fake server and runs the clock until the second probe query is out and held open. The twin shares
     * the name on a greater port, so its records win a tiebreak against the service's and its SRV record answers the service's probe.
     */
    async function probingWithSecondQueryHeld(): Promise<HeldQuery> {
      const service = new CiaoService(networkManager, { name: "Kitchen", port: 4711, type: "http" });
      const twin = new CiaoService(networkManager, { name: "Kitchen", port: 4712, type: "http" });
      const rejection = mock.fn();
      const server = {
        reachedNetwork,
        sendQueryBroadcast: mock.fn<(...parameters: [DNSProbeQueryDefinition, CiaoService]) => Promise<TimedSendResult[]>>(async () => [sentPacket]),
      };
      let release: (results: TimedSendResult[]) => void = () => {
        throw new Error("The Prober sent no second probe query.");
      };

      // The second query is held open, and every other resolves at once.
      server.sendQueryBroadcast.mock.mockImplementationOnce(() => new Promise(resolve => {
        release = resolve;
      }), 1);

      // The Responder rebuilds a service's records and moves it to PROBING before it hands the service to a Prober.
      service.rebuildServiceRecords();
      twin.rebuildServiceRecords();
      service.serviceState = ServiceState.PROBING;

      const responder = { getAnnouncedServices: () => [] };
      const prober = new Prober(responder as unknown as Responder, server as unknown as MDNSServer, service);

      prober.probe().catch(rejection);

      // The first query resolves at once, and the second goes out a probe interval later.
      await clock.advanceWithJobs(250);
      assert.equal(server.sendQueryBroadcast.mock.callCount(), 2);

      return { prober, rejection, release, server, service, twin };
    }

    for (const [ label, results ] of [
      [ "is sent", [sentPacket] ],
      [ "fails", [failedSend] ],
    ] satisfies [string, TimedSendResult[]][]) {
      it(`a tiebreak lost with the second query held, which then ${label}, leaves one timer and probes again one second after the loss`, async () => {
        const held = await probingWithSecondQueryHeld();
        const opponentQuery = new DNSPacket({
          authorities: [ held.twin.ptrRecord(), held.twin.txtRecord(), held.twin.srvRecord() ],
          questions: [new Question(held.twin.getFQDN(), QType.ANY, true)],
          type: PacketType.QUERY,
        });

        held.prober.handleQuery(opponentQuery, endpoint);
        assert.equal(clock.timerCount, 1);

        held.release(results);
        await clock.advanceWithJobs(0);

        assert.equal(clock.timerCount, 1);
        assert.equal(held.rejection.mock.callCount(), 0);

        await clock.advanceWithJobs(999);
        assert.equal(held.server.sendQueryBroadcast.mock.callCount(), 2);

        await clock.advanceWithJobs(1);
        assert.equal(held.server.sendQueryBroadcast.mock.callCount(), 3);
      });
    }

    for (const heldQuery of [ 1, 2, 3 ]) {
      it("a probe started over with query " + heldQuery + " held leaves one timer, sends three more queries and ends once, whatever becomes of the held "
        + "one", async () => {
        const service = new CiaoService(networkManager, { name: "Kitchen", port: 4711, type: "http" });
        const server = {
          reachedNetwork,
          sendQueryBroadcast: mock.fn<(...parameters: [DNSProbeQueryDefinition, CiaoService]) => Promise<TimedSendResult[]>>(async () => [sentPacket]),
        };
        const ended = mock.fn();
        let release = (): void => undefined;

        server.sendQueryBroadcast.mock.mockImplementationOnce(() => new Promise(resolve => {
          release = () => resolve([failedSend]);
        }), heldQuery - 1);
        service.rebuildServiceRecords();
        service.serviceState = ServiceState.PROBING;

        const prober = new Prober({ getAnnouncedServices: () => [] } as unknown as Responder, server as unknown as MDNSServer, service);

        void prober.probe().then(ended);
        await clock.advanceWithJobs((heldQuery - 1) * 250);
        assert.deepEqual([ server.sendQueryBroadcast.mock.callCount(), clock.timerCount ], [ heldQuery, 0 ]);

        prober.startOver();
        assert.equal(clock.timerCount, 1);
        release();
        await clock.advanceWithJobs(749);
        assert.deepEqual([ server.sendQueryBroadcast.mock.callCount(), clock.timerCount, ended.mock.callCount() ], [ heldQuery + 3, 1, 0 ]);

        await clock.advanceWithJobs(1);
        assert.deepEqual([ server.sendQueryBroadcast.mock.callCount(), clock.timerCount, ended.mock.callCount() ], [ heldQuery + 3, 0, 1 ]);
      });
    }

    it("a goodbye for the probed name is no conflict, while a live record beside it still renames the service", async () => {
      const held = await probingWithSecondQueryHeld();
      const goodbye = held.twin.srvRecord();
      const additionalGoodbye = held.twin.txtRecord();

      // A ttl of zero says the sender gives the name up (RFC 6762 10.1).
      goodbye.ttl = 0;
      additionalGoodbye.ttl = 0;

      held.prober.handleResponse(DNSPacket.createDNSResponsePacketsFromRRSet({ additionals: [additionalGoodbye], answers: [goodbye] })[0], endpoint);
      assert.equal(held.service.getFQDN(), "Kitchen._http._tcp.local.");
      assert.equal(held.service.serviceState, ServiceState.PROBING);

      held.prober.handleResponse(DNSPacket.createDNSResponsePacketsFromRRSet({ additionals: [held.twin.txtRecord()], answers: [goodbye] })[0], endpoint);
      assert.equal(held.service.getFQDN(), "Kitchen (2)._http._tcp.local.");
    });

    it("a rename with the second query held leaves one timer, and the next query goes out one second later with the renamed records", async () => {
      const held = await probingWithSecondQueryHeld();

      held.prober.handleResponse(DNSPacket.createDNSResponsePacketsFromRRSet({ answers: [held.twin.srvRecord()] })[0], endpoint);
      assert.equal(held.service.getFQDN(), "Kitchen (2)._http._tcp.local.");

      held.release([sentPacket]);
      await clock.advanceWithJobs(0);
      assert.equal(clock.timerCount, 1);

      await clock.advanceWithJobs(999);
      assert.equal(held.server.sendQueryBroadcast.mock.callCount(), 2);

      await clock.advanceWithJobs(1);

      const probedNames = held.server.sendQueryBroadcast.mock.calls[2].arguments[0].authorities?.map(record => record.name) ?? [];

      assert.ok(probedNames.includes("Kitchen (2)._http._tcp.local."));
      assert.ok(!probedNames.includes("Kitchen._http._tcp.local."));
    });
  });
});
