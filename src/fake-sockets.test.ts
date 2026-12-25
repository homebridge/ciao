import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import dgram from "dgram";
import { FakeClock, settle } from "./fake-clock.helpers.ts";
import type { Delivery } from "./fake-sockets.helpers.ts";
import { EVERY_ADDRESS, FakeKernel, FakeSocket } from "./fake-sockets.helpers.ts";

// The rows of MDNSServer.delivery.test.ts read some of Linux's rules from a real kernel. These hold the stand-in to them, and to the others it says it goes by.
describe("FakeKernel", () => {
  const GROUP = "224.0.0.251";
  const message = Buffer.from("a datagram");
  const source = { address: "192.0.2.9" };

  afterEach(() => {
    mock.reset();
  });

  // Opens the sockets named, in that order, and returns the names of those that hear a datagram, each with the source it read, whenever it is called.
  async function open(sockets: Record<string, { bindTo?: string; ipv6Only?: boolean; joinOn?: string; type?: "udp4" | "udp6" }>): Promise<() => string[]> {
    const heard: string[] = [];

    for (const [ name, { bindTo, ipv6Only, joinOn, type = "udp4" } ] of Object.entries(sockets)) {
      const socket = dgram.createSocket({ ipv6Only, reuseAddr: true, type });

      socket.on("message", (_message, { address }) => heard.push(name + " from " + address));
      await new Promise<void>(resolve => {
        if (bindTo) {
          socket.bind(5353, bindTo, resolve);
        } else {
          socket.bind(5353, resolve);
        }
      });
      if (joinOn) {
        socket.addMembership(GROUP, joinOn);
      }
    }

    return () => heard.splice(0);
  }

  for (const [ delivery, hearing ] of [
    [ "linux", [ "lan from 192.0.2.9", "other from 192.0.2.9", "joined nowhere from 192.0.2.9", "both families from ::ffff:192.0.2.9" ] ],
    [ "macos", ["lan from 192.0.2.9"] ],
  ] satisfies [Delivery, string[]][]) {
    it(`hands a multicast datagram to the sockets ${delivery} gives it to`, async () => {
      const kernel = new FakeKernel({ delivery });
      const heard = await open({
        lan: { joinOn: "192.0.2.5" }, other: { joinOn: "198.51.100.5" }, "joined nowhere": {}, receiver: { bindTo: "192.0.2.5" },
        "both families": { joinOn: "fe80::5%en0", type: "udp6" }, "IPv6 alone": { ipv6Only: true, joinOn: "fe80::6%en1", type: "udp6" },
      });

      kernel.multicast(message, source, "192.0.2.5");
      assert.deepEqual(heard(), hearing);
    });

    it(`gives a link-local source the interface it arrives on as its zone (${delivery})`, async () => {
      const kernel = new FakeKernel({ delivery });
      const heard = await open({ en0: { joinOn: "fe80::5%en0", type: "udp6" }, en1: { joinOn: "fe80::6%en1", type: "udp6" } });

      kernel.multicast(message, { address: "fe80::9" }, "fe80::6%en1");
      assert.deepEqual(heard(), delivery === "linux" ? [ "en0 from fe80::9%en1", "en1 from fe80::9%en1" ] : ["en1 from fe80::9%en1"]);
    });

    it(`hands a direct datagram to the socket bound to its address, and without one to the socket ${delivery} picks`, async () => {
      const kernel = new FakeKernel({ delivery });
      const heard = await open({ first: {}, last: {}, receiver: { bindTo: "192.0.2.5" } });

      kernel.direct(message, source, "192.0.2.5");
      kernel.direct(message, source, "198.51.100.5");
      assert.deepEqual(heard(), [ "receiver from 192.0.2.9", (delivery === "linux" ? "last" : "first") + " from 192.0.2.9" ]);

      kernel.sockets[2].close();
      kernel.direct(message, source, "192.0.2.5");
      assert.deepEqual(heard(), [(delivery === "linux" ? "last" : "first") + " from 192.0.2.9"]);
    });
  }

  it("hands a direct datagram to an address of one family to no socket of the other, and gives a link-local source the zone of the address it was sent to", async () => {
    const kernel = new FakeKernel({ delivery: "linux" });
    const heard = await open({ ipv6: { ipv6Only: true, type: "udp6" }, receiver: { bindTo: "fe80::5%en0", ipv6Only: true, type: "udp6" }, ipv4: {} });

    kernel.direct(message, { address: "fe80::9" }, "fe80::5%en0");
    kernel.direct(message, { address: "fe80::9" }, "fe80::6%en1");
    kernel.direct(message, source, "192.0.2.5");
    assert.deepEqual(heard(), [ "receiver from fe80::9%en0", "ipv6 from fe80::9%en1", "ipv4 from 192.0.2.9" ]);
  });

  it("holds the binds it is told to until they are ended, and keeps every socket that was opened", async () => {
    const kernel = new FakeKernel({ holdBind: address => address === "192.0.2.5" });

    dgram.createSocket({ reuseAddr: true, type: "udp4" }).bind(5353, "192.0.2.5", () => undefined);
    dgram.createSocket({ reuseAddr: true, type: "udp4" }).bind(5353, undefined, () => undefined);
    await settle();
    assert.deepEqual(kernel.opened.map(({ boundTo }) => boundTo), [ undefined, EVERY_ADDRESS ]);
    assert.deepEqual(kernel.sockets, [kernel.opened[1]]);

    kernel.opened[0].finishBind();
    assert.deepEqual(kernel.sockets.map(({ boundTo }) => boundTo), [ EVERY_ADDRESS, "192.0.2.5" ]);
  });

  it("refuses a bind as it is told to, and one without address reuse beside another socket", async () => {
    const kernel = new FakeKernel({ refuse: address => address === "192.0.2.5" ? new Error("bind EADDRNOTAVAIL") : undefined });
    const bind = (reuseAddr: boolean, address: string): Promise<string> => new Promise(resolve => {
      const socket = dgram.createSocket({ reuseAddr, type: "udp4" });

      socket.once("error", error => resolve(error.message));
      socket.bind(5353, address, () => resolve("bound"));
    });

    assert.deepEqual([
      await bind(true, "192.0.2.5"), await bind(false, "127.0.0.1"), await bind(false, "198.51.100.5"), await bind(true, "198.51.100.5"),
    ], [ "bind EADDRNOTAVAIL", "bound", "bind EADDRINUSE 198.51.100.5", "bound" ]);
    assert.deepEqual(kernel.sockets.map(({ boundTo }) => boundTo), [ "127.0.0.1", "198.51.100.5" ]);
  });

  it("refuses a join as it is told to, and a second one on an interface or a leave of one not joined on, and leaves the socket joined where it was", async () => {
    const kernel = new FakeKernel({ refuseJoin: on => on === "198.51.100.5" ? new Error("addMembership ENODEV") : undefined });

    await open({ lan: { joinOn: "192.0.2.5" } });
    assert.throws(() => kernel.sockets[0].addMembership(GROUP, "198.51.100.5"), /addMembership ENODEV/);
    assert.throws(() => kernel.sockets[0].addMembership(GROUP, "192.0.2.5"), /addMembership EADDRINUSE/);
    assert.throws(() => kernel.sockets[0].dropMembership(GROUP, "198.51.100.5"), /dropMembership EADDRNOTAVAIL/);
    assert.deepEqual([...kernel.sockets[0].joinedOn], ["192.0.2.5"]);
  });

  it("ends a bind and a close once their caller has returned, drops the end of a bind whose socket was closed meanwhile, and refuses a second close", async () => {
    const ended: string[] = [];
    const [ bound, dropped ] = [ "bound", "dropped" ].map(name => {
      const socket = new FakeSocket();

      socket.on("close", () => ended.push(name + ": close"));
      socket.bind(5353, () => ended.push(name + ": bind"));
      return socket;
    });

    dropped.close();
    assert.deepEqual([ ended, bound.boundTo ], [ [], undefined ]);
    assert.throws(() => dropped.close(), /Not running/);

    await settle();
    assert.deepEqual(ended, [ "bound: bind", "dropped: close" ]);
    bound.close();
    assert.equal(ended.length, 2);
    await settle();
    assert.equal(ended.at(-1), "bound: close");
  });

  for (const delivery of [ "linux", "macos" ] satisfies Delivery[]) {
    it(`takes nothing in and lets nothing out by an interface that was made again until a socket is put on it once more (${delivery})`, async () => {
      const kernel = new FakeKernel({ delivery });
      const heard = await open({ lan: { joinOn: "192.0.2.5" } });
      const [socket] = kernel.sockets;
      const failures: (string | undefined)[] = [];
      const send = (): void => socket.send(message, 5353, GROUP, error => failures.push(error?.message));

      socket.setMulticastInterface("192.0.2.5");
      kernel.remake("192.0.2.5");
      kernel.multicast(message, source, "192.0.2.5");
      send();
      assert.deepEqual([ heard(), failures ], [ [], ["send ENODEV"] ]);

      socket.addMembership(GROUP, "192.0.2.5");
      socket.setMulticastInterface("192.0.2.5");
      kernel.multicast(message, source, "192.0.2.5");
      send();
      assert.deepEqual([ heard(), failures ], [ ["lan from 192.0.2.9"], [ "send ENODEV", undefined ] ]);
    });
  }

  it("carries a multicast datagram to the interfaces named once its send went through, and a direct one nowhere", async () => {
    const clock = new FakeClock();
    let failure: Error | undefined = undefined;
    const kernel = new FakeKernel({ carry: on => [[ on, 0 ]], send: (_datagram, done) => done(failure) });
    const heard = await open({ lan: { joinOn: "192.0.2.5" } });
    const [socket] = kernel.sockets;
    const sendTo = async (address: string): Promise<string[]> => {
      socket.send(message, 5353, address, () => undefined);
      await clock.advanceWithJobs(0);
      return heard();
    };

    socket.setMulticastInterface("192.0.2.5");
    assert.deepEqual(await sendTo(GROUP), ["lan from 192.0.2.5"]);
    assert.deepEqual(await sendTo("192.0.2.9"), []);

    failure = new Error("send ENETDOWN");
    assert.deepEqual(await sendTo(GROUP), []);
  });
});
