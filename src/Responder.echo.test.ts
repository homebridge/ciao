import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import dgram from "dgram";
import { EventEmitter } from "events";
import { ServiceState } from "./CiaoService.ts";
import { DNSPacket, PacketType } from "./coder/DNSPacket.ts";
import { MDNSServer } from "./MDNSServer.ts";
import { NetworkManager } from "./NetworkManager.ts";
import { Responder } from "./Responder.ts";
import { FakeClock } from "./fake-clock.helpers.ts";

/* A host with two interfaces on one network hears each of its packets twice. The socket a packet went out on hears it at once, as multicast loopback is on, and
 * the socket of the other interface hears it when the network has carried it there. An access point can hold a multicast packet back for a while, which is
 * 200 ms here.
 *
 * The server knows a packet for its own once on each socket it sent it on, and its own loopback has used that up by the time the second copy arrives. So the
 * Responder is handed that copy as it would be another host's.
 */
describe("Responder, hearing its own packets on another interface of the same network", () => {
  // The Responder built by its own constructor, as getResponder() would hand every row the same one.
  const Constructed = Responder as unknown as new () => Responder;
  const addresses = [ "192.0.2.5", "192.0.2.6" ];
  let clock: FakeClock;
  // Whether each packet sent on the first interface was a query or a response.
  let sent: PacketType[];

  beforeEach(() => {
    const sockets: Map<string, EventEmitter> = new Map();

    clock = new FakeClock();
    sent = [];
    mock.method(Math, "random", () => 0);
    mock.method(NetworkManager.prototype as unknown as { getCurrentNetworkInterfaces(): Promise<unknown> }, "getCurrentNetworkInterfaces", async () => new Map(
      addresses.map((ipv4, index) => [ "en" + index, {
        name: "en" + index, loopback: false, mac: "00:00:5e:00:53:0" + index, ip4Netmask: "255.255.255.0", ipv4, ipv4Netaddress: "192.0.2.0",
      } ]),
    ));
    mock.method(dgram, "createSocket", () => {
      let own = "";
      const socket = Object.assign(new EventEmitter(), {
        addMembership: (_group: string, address: string) => {
          own = address;
          sockets.set(address, socket);
        },
        bind: (_port: number, done: () => void) => done(), close: () => socket.emit("close"),
        send: (message: Buffer, _port: number, _address: string, done: () => void) => {
          const source = { address: own, family: "IPv4", port: MDNSServer.MDNS_PORT };

          if (own === addresses[0]) {
            sent.push(DNSPacket.decode(source, message).type);
          }
          done();
          for (const [ address, receiver ] of sockets) {
            setTimeout(() => receiver.emit("message", message, source), address === own ? 0 : 200);
          }
        },
        setMulticastInterface: mock.fn(), setMulticastLoopback: mock.fn(), setMulticastTTL: mock.fn(), setRecvBufferSize: mock.fn(), setTTL: mock.fn(),
      });

      return socket as unknown as dgram.Socket;
    });
  });

  afterEach(() => {
    mock.reset();
  });

  // A changed set is told of up to three seconds after the call that brought it (RFC 6762 8.4), and the next call can land right behind any packet that does.
  for (const gap of [ 60, 1060, 3060 ]) {
    it(`keeps a service announced whose TXT set changes again ${gap} ms after an update, when a packet that told of the first change arrives after that`, async () => {
      const service = new Constructed().createService({ name: "Kitchen", port: 4711, txt: { a: "1" }, type: "hap" });

      void service.advertise();
      await clock.advanceWithJobs(10000);
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
      sent.length = 0;

      service.updateTxt({ a: "2" });
      await clock.advanceWithJobs(gap);
      service.updateTxt({ a: "3" });
      await clock.advanceWithJobs(10000);

      // A service that gives way to a claim on its name is probed again.
      assert.ok(sent.length > 1);
      assert.ok(!sent.includes(PacketType.QUERY));
      assert.equal(service.serviceState, ServiceState.ANNOUNCED);
    });
  }
});
