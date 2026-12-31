import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { pathToFileURL } from "node:url";
import { FakeClock } from "./fake-clock.helpers.ts";
import { FakeKernel } from "./fake-sockets.helpers.ts";

// The values the package's entry exports, by name.
const exported = [
  "CiaoService", "InternalServiceEvent", "Protocol", "Responder", "ServiceEvent", "ServiceState", "ServiceType", "default", "getResponder",
];

/* The built package as a consumer loads it, from lib/, where every other test runs the source. The build compiles a class field with no value to nothing, and
 * Node gives it the value undefined when it runs the source, so the rows that build a service and take it through its life put the built classes to work.
 */
describe("the built package", () => {
  const root = join(import.meta.dirname, "..");
  const lib = join(root, "lib");
  const require = createRequire(import.meta.url);
  const load = (path: string) => import(pathToFileURL(join(lib, path)).href);
  const en0 = { name: "en0", loopback: false, mac: "00:00:5e:00:53:01", ipv4: "192.0.2.1", ipv6: "fe80::1" };

  // What the process states of its Node.js version, which a row sets to another one and the end of each row puts back.
  const running = Object.getOwnPropertyDescriptor(process.versions, "node")!;
  const runAs = (version: string): void => {
    Object.defineProperty(process.versions, "node", { ...running, value: version });
  };
  // The oldest Node.js of the first line `engines` names, as "22.20".
  const floor = /^\^(\d+\.\d+)/.exec(require(join(root, "package.json")).engines.node)![1];

  afterEach(() => {
    mock.reset();
    Object.defineProperty(process.versions, "node", running);
  });

  it("refuses a Node.js below the floor that package.json states, with an error that names both", async () => {
    const { getResponder } = await load("index.js");
    const [ major, minor ] = floor.split(".").map(Number);

    for (const version of [ "18.20.8", "20.19.0", String(major - 1) + ".7.3", String(major) + "." + String(minor - 1) + ".9" ]) {
      runAs(version);
      assert.throws(() => getResponder(), { message: "ciao needs Node.js " + floor + " or later, and this is Node.js " + version + "." });
    }
  });

  it("gives a require() and an ES module every value of its entry, and no other", async () => {
    const required = require(root);
    const imported = await load("index.js");

    assert.deepEqual(Object.keys(required).sort(), exported);
    // An ES module gets the whole of what a require() returns as the default, and each other name on its own.
    assert.equal(imported.default, required);
    for (const name of exported.filter(name => name !== "default")) {
      assert.equal(imported[name], required[name]);
    }
    assert.equal(required.default.getResponder, required.getResponder);
    assert.equal(required.Protocol.UDP, "udp");
    assert.equal(required.ServiceEvent.NAME_CHANGED, "name-change");
    assert.equal(required.ServiceType.HAP, "hap");
  });

  it("gives HAP-NodeJS what it imports from the modules inside", async () => {
    const { getNetAddress } = await load("util/domain-formatter.js");

    assert.equal(getNetAddress("192.0.2.129", "255.255.255.0"), "192.0.2.0");
  });

  it("builds a service's records and reads them back from the packet that carries them", async () => {
    const { CiaoService, ServiceType } = require(root);
    const { DNSPacket } = await load("coder/DNSPacket.js");
    const networkManager = { getInterfaceMap: () => new Map([[ en0.name, en0 ]]) };
    const service = new CiaoService(networkManager, { name: "Kitchen", port: 4711, txt: { a: "1" }, type: ServiceType.HAP });

    service.rebuildServiceRecords();

    const answers = [ service.ptrRecord(), service.srvRecord(), service.txtRecord() ];
    const additionals = [ ...service.allAddressRecords(), service.addressNSECRecord(en0.name) ];
    const bytes = DNSPacket.createDNSResponsePacketsFromRRSet({ additionals, answers })[0].encode();
    const decoded = DNSPacket.decode({ address: "192.0.2.9", family: "IPv4", port: 5353 }, bytes);

    assert.deepEqual([...decoded.answers.values()].map(record => record.clone()), answers);
    assert.deepEqual([...decoded.additionals.values()].map(record => record.clone()), additionals);
    assert.deepEqual(decoded.encode(), bytes);
  });

  /* The package's own entry builds the Responder with its server and its network manager, over a stand-in for the sockets and for the read of the host's
   * interfaces, so nothing reaches the network. RFC 6762 8.1 puts 250 ms between two probes, and 8.3 at least a second between two announcements, twice as long
   * each time, which 8.4 has an update of a record repeat.
   */
  it("takes a service through its probes, its announcements, an update of its TXT record and its goodbye", async () => {
    const { getResponder, ServiceState, ServiceType } = require(root);
    const { DNSPacket, PacketType, RType } = await load("coder/DNSPacket.js");
    const { NetworkManager } = await load("NetworkManager.js");
    const clock = new FakeClock();
    const start = Date.now();
    // Every datagram the sockets are given to send, by when it was sent and what it carries.
    const sent: [number, string][] = [];
    const contentsOf = (message: Buffer): string => {
      const { answers, type } = DNSPacket.decode({ address: en0.ipv4, family: "IPv4", port: 5353 }, message);
      const records = [...answers.values()];

      if (type === PacketType.QUERY) {
        return "probe";
      } else if (records.every(record => record.type === RType.TXT)) {
        return "update to " + records.flatMap(record => record.txt).join(" ");
      }
      return records.every(record => record.ttl === 0) ? "goodbye" : "announcement";
    };

    // The first probe waits a random time of up to 250 ms, which is none here.
    mock.method(Math, "random", () => 0);
    mock.method(NetworkManager.prototype, "getCurrentNetworkInterfaces", async () => new Map([[ en0.name, en0 ]]));
    new FakeKernel({ send: ({ message }, done) => {
      sent.push([ Date.now() - start, contentsOf(message) ]);
      done();
    } });

    // The row runs as the floor itself, the oldest Node.js that is handed a Responder.
    runAs(floor + ".0");

    const responder = getResponder();
    const service = responder.createService({ name: "Kitchen", port: 4711, type: ServiceType.HAP });

    void service.advertise();
    await clock.advanceWithJobs(10000);
    assert.equal(service.serviceState, ServiceState.ANNOUNCED);

    service.updateTxt({ a: "1" });
    await clock.advanceWithJobs(10000);

    const shutdown = responder.shutdown();

    await clock.advanceWithJobs(1000);
    await shutdown;
    assert.equal(service.serviceState, ServiceState.UNANNOUNCED);
    assert.equal(clock.timerCount, 0);

    // The announcer's first timer has no delay, which the clock makes a millisecond, and an update waits 50 ms for further ones.
    assert.deepEqual(sent, [
      [ 0, "probe" ], [ 250, "probe" ], [ 500, "probe" ],
      [ 751, "announcement" ], [ 1751, "announcement" ], [ 3751, "announcement" ],
      [ 10051, "update to a=1" ], [ 11051, "update to a=1" ], [ 13051, "update to a=1" ],
      [ 20000, "goodbye" ],
    ]);
  });
});
