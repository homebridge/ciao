import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import dgram from "dgram";
import os from "os";

/* The rules by which Linux hands a UDP packet to one of several sockets on a port, read from a real kernel through real sockets. The server binds a
 * socket to every address for each interface, all on one port, and on Linux receivers to the interface's own addresses beside it. That it goes by a
 * packet's source there, as each of those sockets hears every interface's multicast packets, and that a receiver hears what is sent to its address, rest
 * on these rules. They are the kernel's and no part of Node, which is why nothing stands in for the sockets here, and why the rows wait on the real clock.
 *
 * The port is one the kernel picks, as delivery is decided by the port whatever its number, and every packet of the rows stays on the host: a multicast
 * packet is copied back to its sender's host before it leaves, and the rows read that copy.
 */
const GROUP = "224.0.0.251";
const LOOPBACK = "127.0.0.1";

const wait = (milliseconds: number): Promise<void> => new Promise(resolve => setTimeout(resolve, milliseconds));

// The first IPv4 address of this host that is not the loopback's, if it has one.
function lanAddress(): string | undefined {
  return Object.values(os.networkInterfaces()).flatMap(addresses => addresses ?? []).find(address => address.family === "IPv4" && !address.internal)?.address;
}

// Sends one marker and settles once the kernel has taken it.
function send(socket: dgram.Socket, marker: string, port: number, address: string): Promise<void> {
  return new Promise((resolve, reject) => socket.send(marker, port, address, error => error ? reject(error) : resolve()));
}

/* Sends until the packets have arrived where they are sure to, or the tries run out, and then waits a little longer, so a copy still on its way to a
 * socket that should not hear it is counted too. UDP gives no receipt, and one packet the kernel drops must not decide a row.
 */
async function deliver(sendAll: () => Promise<void>, arrived: () => boolean): Promise<void> {
  for (let tries = 0; tries < 20 && !arrived(); tries++) {
    await sendAll();
    await wait(50);
  }

  await wait(200);
}

// The reason the rows are left out anywhere but on Linux, whose rules these are.
const ELSEWHERE = "Other platforms hand a multicast packet only to a socket that joined the group on the interface it arrived on.";

describe("delivery on Linux, which the socket model is built on", { skip: os.platform() !== "linux" && ELSEWHERE }, () => {
  let sockets: dgram.Socket[] = [];

  afterEach(async () => {
    await Promise.all(sockets.map(socket => new Promise<void>(resolve => socket.close(() => resolve()))));
    sockets = [];
  });

  // Binds a socket as the server binds its own, sharing its port with the others, to every address unless one is given.
  async function boundSocket(port: number, address?: string, type: "udp4" | "udp6" = "udp4"): Promise<dgram.Socket> {
    const socket = dgram.createSocket({ ipv6Only: type === "udp6", reuseAddr: true, type });

    sockets.push(socket);
    // A row that fails must not hold the process open with the sockets it left.
    socket.unref();
    await new Promise<void>(resolve => socket.bind(port, address, resolve));
    return socket;
  }

  // The markers a socket has heard, added to as they arrive.
  function markersHeardBy(socket: dgram.Socket): Set<string> {
    const heard = new Set<string>();

    socket.on("message", message => heard.add(message.toString()));
    return heard;
  }

  it("hands a multicast packet to every socket bound to every address, whichever interface it joined the group on and whichever the packet arrived on", async test => {
    const lan = lanAddress();

    if (!lan) {
      test.skip("This host has no IPv4 address off the loopback to join the group on.");
      return;
    }

    const joinedOnLan = await boundSocket(0);
    const port = joinedOnLan.address().port;
    const joinedOnLoopback = await boundSocket(port);
    const joinedNowhere = await boundSocket(port);
    // Bound as a receiver is, which hears a direct packet and is to hear none of these.
    const boundToLan = await boundSocket(port, lan);
    const sender = await boundSocket(0);

    joinedOnLan.addMembership(GROUP, lan);
    joinedOnLoopback.addMembership(GROUP, LOOPBACK);
    sender.setMulticastLoopback(true);
    sender.setMulticastTTL(1);

    const [ onLan, onLoopback, nowhere, toLan ] = [ joinedOnLan, joinedOnLoopback, joinedNowhere, boundToLan ].map(markersHeardBy);

    await deliver(async () => {
      sender.setMulticastInterface(lan);
      await send(sender, "by the lan", port, GROUP);
      sender.setMulticastInterface(LOOPBACK);
      await send(sender, "by the loopback", port, GROUP);
    }, () => onLan.has("by the lan") && onLoopback.has("by the loopback"));

    // Under any rule a socket hears the packets of the interface it joined on. A host where even those are lost says nothing about the rest.
    if (!onLan.has("by the lan") || !onLoopback.has("by the loopback")) {
      test.skip("No multicast packet came back to this host's own sockets, so the row has nothing to read.");
      return;
    }

    assert.deepEqual({
      boundToLan: [...toLan],
      joinedNowhere: [...nowhere].sort(),
      joinedOnLan: [...onLan].sort(),
      joinedOnLoopback: [...onLoopback].sort(),
    }, {
      boundToLan: [],
      joinedNowhere: [ "by the lan", "by the loopback" ],
      joinedOnLan: [ "by the lan", "by the loopback" ],
      joinedOnLoopback: [ "by the lan", "by the loopback" ],
    });
  });

  it("hands a direct packet to the socket bound last of those bound to every address, and to a socket bound to the address itself once there is one", async () => {
    const boundFirst = await boundSocket(0);
    const port = boundFirst.address().port;
    const boundLast = await boundSocket(port);
    const sender = await boundSocket(0);
    const [ first, last ] = [ boundFirst, boundLast ].map(markersHeardBy);

    await deliver(() => send(sender, "before", port, LOOPBACK), () => first.has("before") || last.has("before"));

    const boundToAddress = await boundSocket(port, LOOPBACK);
    const exact = markersHeardBy(boundToAddress);

    await deliver(() => send(sender, "after", port, LOOPBACK), () => first.has("after") || last.has("after") || exact.has("after"));

    assert.deepEqual({
      boundFirst: [...first],
      boundLast: [...last],
      boundToAddress: [...exact],
    }, {
      boundFirst: [],
      boundLast: ["before"],
      boundToAddress: ["after"],
    });
  });

  it("hands a direct IPv6 packet to the socket bound to its address, though another was bound to every address after it", async test => {
    const loopback = Object.values(os.networkInterfaces()).flat().find(address => address?.family === "IPv6" && address.internal)?.address;

    if (!loopback) {
      test.skip("This host has no IPv6 address on the loopback to send to.");
      return;
    }

    const boundToAddress = await boundSocket(0, loopback, "udp6");
    const port = boundToAddress.address().port;
    const boundLast = await boundSocket(port, undefined, "udp6");
    const sender = await boundSocket(0, undefined, "udp6");
    const [ exact, last ] = [ boundToAddress, boundLast ].map(markersHeardBy);

    await deliver(() => send(sender, "direct", port, loopback), () => exact.has("direct") || last.has("direct"));
    assert.deepEqual({ boundLast: [...last], boundToAddress: [...exact] }, { boundLast: [], boundToAddress: ["direct"] });
  });
});
