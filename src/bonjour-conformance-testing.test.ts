import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import { afterEach, it, mock } from "node:test";
import { DNSPacket, PacketType, RType } from "./coder/DNSPacket.ts";
import { ARecord } from "./coder/records/ARecord.ts";
import { SRVRecord } from "./coder/records/SRVRecord.ts";
import type { TXTRecord } from "./coder/records/TXTRecord.ts";
import { FakeClock } from "./fake-clock.helpers.ts";
import { FakeKernel } from "./fake-sockets.helpers.ts";
import { NetworkManager } from "./NetworkManager.ts";

const en0 = { name: "en0", loopback: false, mac: "00:00:5e:00:53:01", ip4Netmask: "255.255.255.0", ipv4: "192.0.2.5", ipv4Netaddress: "192.0.2.0" };

afterEach(() => {
  mock.reset();
});

/* The Bonjour Conformance Test has the tester give the service another name by hand, after the tests that contest its first one. So the helper, which runs as it is
 * loaded, is told the name once a conflict has numbered both names of its service. The terminal and the TCP server it opens are stand-ins, as the sockets are.
 */
it("the conformance helper withdraws its service and advertises it under the name it is told, at the hostname it had", async () => {
  const clock = new FakeClock();
  let answer: (name: string) => void = () => assert.fail("The helper asked for no name.");
  let asked = 0;
  let sent: [ at: number, what: string, name: string, hostname: string, port: number, txt?: string ][] = [];
  let start = Date.now();
  // What every packet that announces or withdraws the service carries beside its names, under either name: the port and the TXT set the helper gave the first one. A
  // probe states the port alone.
  const kept = [ 8085, "test=key,test2=key2,ver=1" ];
  const probed = [ 8085, undefined ];

  mock.method(console, "warn", () => { /* the line on a new name nobody listens for */ });
  mock.method(Math, "random", () => 0);
  mock.method(NetworkManager.prototype as unknown as { getCurrentNetworkInterfaces: () => Promise<unknown> }, "getCurrentNetworkInterfaces",
    async () => new Map([[ en0.name, en0 ]]));
  mock.method(http, "createServer", () => Object.assign(new EventEmitter(), {
    listen(this: EventEmitter): void {
      process.nextTick(() => this.emit("listening"));
    },
  }));
  mock.method(readline, "createInterface", () => ({
    question: (_text: string, callback: typeof answer): void => {
      asked++;
      answer = callback;
    },
  }));

  const kernel = new FakeKernel({ send: ({ message }, done) => {
    const { answers, authorities, type } = DNSPacket.decode({ address: en0.ipv4, family: "IPv4", port: 5353 }, message);
    const query = type === PacketType.QUERY;
    const records = [...(query ? authorities : answers).values()];
    const srv = records.find(record => record.type === RType.SRV) as SRVRecord;
    const txt = records.find(record => record.type === RType.TXT) as TXTRecord | undefined;

    sent.push([ Date.now() - start, query ? "probe" : srv.ttl === 0 ? "goodbye" : "announcement", srv.name.split(".")[0], srv.hostname, srv.port, txt?.txt.join() ]);
    done();
  } });

  await import("./bonjour-conformance-testing.ts");
  await clock.advanceWithJobs(100);
  // The other host answers each attempt to probe, and the second answer takes the names.
  for (const passed of [ 1100, 10000 ]) {
    kernel.multicast(new DNSPacket({
      answers: [ new SRVRecord("My Test Service._http._tcp.local.", "other.local.", 9, true), new ARecord("My-Test-Service.local.", "192.0.2.77", true) ],
      type: PacketType.RESPONSE,
    }).encode(), { address: "192.0.2.9" }, en0.ipv4);
    await clock.advanceWithJobs(passed);
  }
  assert.deepEqual(sent.at(-1)?.slice(1), [ "announcement", "My Test Service (2)", "My-Test-Service-(2).local.", ...kept ]);
  assert.equal(asked, 1);

  // A name that is refused leaves the service as it was, and the tester is asked for another. The console's error line is caught from here on, so the first one
  // read is the helper's own and no warning Node prints as the test starts.
  const error = mock.method(console, "error", () => { /* the line on a name that is refused */ });

  sent = [];
  start = Date.now();
  answer("x".repeat(64));
  await clock.advanceWithJobs(1000);
  assert.deepEqual(sent, []);
  assert.match(error.mock.calls[0].arguments.join(), /^The service was not renamed: The service name 'x+' takes 64 octets/);
  assert.equal(asked, 2);

  start = Date.now();
  answer("Pantry");
  await clock.advanceWithJobs(10000);
  assert.deepEqual(sent, [
    [ 0, "goodbye", "My Test Service (2)", "My-Test-Service-(2).local.", ...kept ],
    ...[ 0, 250, 500 ].map(at => [ at, "probe", "Pantry", "My-Test-Service-(2).local.", ...probed ]),
    // The announcer waits on a timer with no delay, which the clock makes a millisecond.
    ...[ 751, 1751, 3751 ].map(at => [ at, "announcement", "Pantry", "My-Test-Service-(2).local.", ...kept ]),
  ]);
});
