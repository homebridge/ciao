import assert from "node:assert/strict";
import type { Mock } from "node:test";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { CiaoService, InternalServiceEvent, ServiceState } from "./CiaoService.ts";
import { Responder } from "./Responder.ts";
import type { NetworkManager } from "./NetworkManager.ts";
import { Announcer } from "./responder/Announcer.ts";
import { FakeClock } from "./fake-clock.helpers.ts";
import { reachedNetwork } from "./fake-sockets.helpers.ts";

let clock: FakeClock;

interface FakeResponderInternal {
  server: {
    reachedNetwork: typeof reachedNetwork;
    sendQueryBroadcast: Mock<() => Promise<{ status: string; interface: string }[]>>;
    socketNamesFor: () => string[];
    send: Mock<() => Promise<{ status: string; interface: string }>>;
  };
  promiseChain: Promise<void>;
  shutdownController: AbortController;
  servicePointer: Map<string, string[]>;
  announcedServices: Map<string, CiaoService>;
  departures: number;
  pendingUpdates: Map<CiaoService, unknown>;
  servicesWithRecordsOut: Map<CiaoService, unknown>;
  getAnnouncedServices: () => IterableIterator<CiaoService>;
  probe?: (service: CiaoService) => Promise<void>;
}

interface FakeResponderFacade {
  advertiseService: (service: CiaoService, callback: (error?: Error | undefined) => void) => Promise<void>;
  unpublishService: (service: CiaoService) => Promise<void>;
}

function makeFakeResponder() {
  const server = {
    reachedNetwork,
    sendQueryBroadcast: mock.fn(async () => [{ status: "fulfilled", interface: "en0" }]),
    socketNamesFor: () => ["en0"],
    send: mock.fn(async () => ({ status: "fulfilled", interface: "en0" })),
  };

  const responder = Object.create(Responder.prototype) as unknown as FakeResponderInternal;
  responder.server = server;
  responder.promiseChain = Promise.resolve();
  responder.shutdownController = new AbortController();
  responder.servicePointer = new Map();
  responder.announcedServices = new Map();
  responder.departures = 0;
  responder.pendingUpdates = new Map();
  responder.servicesWithRecordsOut = new Map();
  responder.getAnnouncedServices = () => responder.announcedServices.values();

  return { responder, server };
}

function makeService(): CiaoService {
  const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
  return new CiaoService(networkManager, {
    name: "Test Service",
    type: "http",
    port: 4711,
  });
}

function wire(responder: Responder | FakeResponderInternal, service: CiaoService): void {
  const responderFacade = responder as unknown as FakeResponderFacade;
  service.on(InternalServiceEvent.PUBLISH, responderFacade.advertiseService.bind(responderFacade, service));
  service.on(InternalServiceEvent.UNPUBLISH, responderFacade.unpublishService.bind(responderFacade, service));
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  clock.advance(ms);
  await flush();
}

describe("immediate advertise()/destroy() lifecycle race", () => {
  let announceSpy: Mock<Announcer["announce"]>;

  beforeEach(() => {
    clock = new FakeClock();
    announceSpy = mock.method(Announcer.prototype, "announce");
    mock.method(Math, "random", () => 0);
  });

  afterEach(() => {
    mock.reset();
  });

  it("does not probe, announce, or retry after a destroy raced before startup", async () => {
    const { responder, server } = makeFakeResponder();
    const service = makeService();
    wire(responder, service);

    const advertisePromise = service.advertise();
    assert.equal(service.serviceState, ServiceState.UNANNOUNCED);

    await service.destroy();

    for (let i = 0; i < 20; i++) {
      await advance(250);
    }

    assert.deepEqual({
      probeBroadcasts: server.sendQueryBroadcast.mock.callCount(),
      announcements: announceSpy.mock.callCount(),
      serviceState: service.serviceState,
      announcedServices: Array.from(responder.getAnnouncedServices()).length,
    }, {
      probeBroadcasts: 0,
      announcements: 0,
      serviceState: ServiceState.UNANNOUNCED,
      announcedServices: 0,
    });
    assert.equal(await advertisePromise, undefined);
    assert.equal(clock.timerCount, 0);
  });

  it("does not announce when destroy lands after probing has started", async () => {
    const { responder } = makeFakeResponder();
    const service = makeService();
    wire(responder, service);

    let finishProbe: () => void = () => {
      throw new Error("probe did not start");
    };
    const probePromise = new Promise<void>(resolve => {
      finishProbe = resolve;
    });
    const probe = mock.fn((probingService: CiaoService) => {
      probingService.serviceState = ServiceState.PROBING;
      return probePromise.then(() => {
        probingService.serviceState = ServiceState.PROBED;
      });
    });
    responder.probe = probe;

    const advertisePromise = service.advertise();
    await flush();

    assert.equal(probe.mock.callCount(), 1);
    assert.equal(service.serviceState, ServiceState.PROBING);

    await service.destroy();
    finishProbe();
    await flush();

    assert.equal(await advertisePromise, undefined);
    assert.equal(announceSpy.mock.callCount(), 0);
    assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
    assert.equal(Array.from(responder.getAnnouncedServices()).length, 0);
    assert.equal(clock.timerCount, 0);
  });

  it("survives repeated immediate advertise/destroy races without leftover work", async () => {
    const cycles = 50;

    for (let i = 0; i < cycles; i++) {
      const { responder, server } = makeFakeResponder();
      const service = makeService();
      wire(responder, service);

      const advertisePromise = service.advertise();
      await service.destroy();
      assert.equal(await advertisePromise, undefined);

      assert.equal(server.sendQueryBroadcast.mock.callCount(), 0);
      assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
      assert.equal(Array.from(responder.getAnnouncedServices()).length, 0);
    }

    await advance(5000);
    assert.equal(announceSpy.mock.callCount(), 0);
    assert.equal(clock.timerCount, 0);
  });

  it("keeps the service usable when shutdown rejects", async () => {
    const service = makeService();
    const shutdownError = new Error("goodbye failed");
    let shutdownAttempts = 0;
    service.serviceState = ServiceState.ANNOUNCED;
    service.on(InternalServiceEvent.UNPUBLISH, callback => {
      callback(shutdownAttempts++ === 0? shutdownError: undefined);
    });

    await assert.rejects(service.destroy(), error => error === shutdownError);

    assert.equal(await service.end(), undefined);
    assert.equal(shutdownAttempts, 2);
    assert.equal(service.listenerCount(InternalServiceEvent.UNPUBLISH), 1);
  });

  it("lets a destroyed service be destroyed again, while end() on it is still refused", async () => {
    const service = makeService();

    service.on(InternalServiceEvent.UNPUBLISH, callback => callback());
    await service.destroy();

    assert.equal(await service.destroy(), undefined);
    assert.throws(() => service.end(), /Cannot end destroyed service!/);
  });
});
