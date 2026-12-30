import assert from "node:assert/strict";
import type { Mock } from "node:test";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
/* eslint-disable @typescript-eslint/ban-ts-comment */
import type { NetworkInterface, NetworkManagerOptions, NetworkUpdate, InterfaceName } from "./NetworkManager.ts";
import { NetworkManager, NetworkManagerEvent, socketsHearOtherInterfaces } from "./NetworkManager.ts";
import type { ExecException } from "child_process";
import childProcess from "child_process";
import fs from "fs";
import type { NetworkInterfaceInfo } from "os";
import os from "os";
import { FakeClock } from "./fake-clock.helpers.ts";

let clock: FakeClock;

const execMock = mock.method(childProcess, "exec");

// @ts-expect-error
const getLinuxNetworkInterfaces = NetworkManager.getLinuxNetworkInterfaces;
// @ts-expect-error
const getDarwinNetworkInterfaces = NetworkManager.getDarwinNetworkInterfaces;

describe("NetworkManager", () => {
  describe("getDarwinNetworkInterfaces", () => {
    it("should parse interfaces from arp without asking for their Wi-Fi state", async () => {
      execMock.mock.resetCalls();
      // @ts-expect-error
      execMock.mock.mockImplementationOnce((command: string, _options: unknown, callback: (error: ExecException | null, stdout: string, stderr: string) => void) => {
        if (command !== "arp -a -n -l") {
          console.warn("Command for getDarwinNetworkInterfaces differs from the expected input!");
        }

        callback(null,
          "Neighbor                Linklayer Address Expire(O) Expire(I)          Netif Refs Prbs\n" +
          "192.168.1.1             0:0:5e:0:53:1     1m20s     1m15s            en0    1\n" +
          "192.168.1.66            0:0:5e:0:53:2     expired   expired          en0    2\n" +
          "169.254.169.254         (incomplete)      (none)    (none)           en0\n" +
          "192.168.2.1             0:0:5e:0:53:3     expired   expired          en5    1\n", "");
      });

      const names = await getDarwinNetworkInterfaces();
      assert.deepEqual(names, ["en0", "en5"]);
      // Since macOS 15, "networksetup -getairportnetwork" reports a connected Wi-Fi interface as
      // "not associated", so its answer must not decide which interfaces are used.
      assert.equal(execMock.mock.callCount(), 1);
    });

    it("should handle output without neighbors", () => {
      // @ts-expect-error
      execMock.mock.mockImplementationOnce((command: string, _options: unknown, callback: (error: ExecException | null, stdout: string, stderr: string) => void) => {
        callback(null, "Neighbor                Linklayer Address Expire(O) Expire(I)          Netif Refs Prbs\n", "");
      });

      return getDarwinNetworkInterfaces().then(() => {
        assert.fail("Should not parse names when no neighbors are listed!");
      }, reason => {
        assert.equal(reason.message, "no interfaces found");
      });
    });
  });

  describe("getLinuxNetworkInterfaces", () => {
    it("should parse interfaces from ip link show", async () => {
      // @ts-expect-error
      execMock.mock.mockImplementationOnce((command: string, _options: unknown, callback: (error: ExecException | null, stdout: string, stderr: string) => void) => {
        if (command !== "ip -o link show") {
          console.warn("Command for getLinuxNetworkInterfaces differs from the expected input!");
        }

        callback(null,
          "1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN mode DEFAULT group default qlen 1000\\ link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00\n" +
          "2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP mode DEFAULT group default qlen 1000\\ link/ether 00:00:00:00:00:01 brd ff:ff:ff:ff:ff:ff\n" +
          "3: asdf: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP mode DEFAULT group default qlen 1000\\ link/ether 00:00:00:00:00:02 brd ff:ff:ff:ff:ff:ff\n" +
          "4: eth1: <BROADCAST,MULTICAST> mtu 1500 qdisc noop state DOWN mode DEFAULT group default qlen 1000\\ link/ether 00:00:00:00:00:03 brd ff:ff:ff:ff:ff:ff\n" +
          "5: eth3: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP mode DEFAULT group default qlen 1000\\ link/ether 00:00:00:00:00:04 brd ff:ff:ff:ff:ff:ff\n" +
          "6: eth6: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP mode DEFAULT group default qlen 1000\\ link/ether 00:00:00:00:00:05 brd ff:ff:ff:ff:ff:ff\n", "");
      });

      const names = await getLinuxNetworkInterfaces();
      assert.deepEqual(names, ["eth0", "asdf", "eth1", "eth3", "eth6"]);
    });

    it("should drop the link suffix from VLAN, macvlan and veth interface names", async () => {
      // @ts-expect-error
      execMock.mock.mockImplementationOnce((command: string, _options: unknown, callback: (error: ExecException | null, stdout: string, stderr: string) => void) => {
        callback(null,
          "1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN mode DEFAULT group default qlen 1000\\ link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00\n" +
          "2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP mode DEFAULT group default qlen 1000\\ link/ether 00:00:00:00:00:01 brd ff:ff:ff:ff:ff:ff\n" +
          "3: eth0.10@eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT\\ link/ether 00:00:00:00:00:01 brd ff:ff:ff:ff:ff:ff\n" +
          "4: macvlan0@eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT\\ link/ether 00:00:00:00:00:02 brd ff:ff:ff:ff:ff:ff\n" +
          "5: eth1@if7: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT\\ link/ether 02:42:ac:11:00:02 brd ff:ff:ff:ff:ff:ff link-netnsid 0\n", "");
      });

      // os.networkInterfaces() names these "eth0.10", "macvlan0" and "eth1", so a name that kept
      // its "@<link>" part matched nothing and the interface was never advertised on
      const names = await getLinuxNetworkInterfaces();
      assert.deepEqual(names, ["eth0", "eth0.10", "macvlan0", "eth1"]);
    });

    it("should handle error caused by exec", () => {
      // @ts-expect-error
      execMock.mock.mockImplementationOnce((command: string, _options: unknown, callback: (error: ExecException | null, stdout: string, stderr: string) => void) => {
        callback(
          Object.assign(new Error("test"), { cmd: command }),
          "3: asdf: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500\\ link/ether 00:00:00:00:00:02 brd ff:ff:ff:ff:ff:ff\n",
          "");
      });

      return getLinuxNetworkInterfaces().then(() => {
        assert.fail("Should not parse names when error is received!");
      }, reason => {
        assert.equal(reason.message, "test");
      });
    });

    it("should handle double spaces correctly", async () => {
      // @ts-expect-error
      execMock.mock.mockImplementationOnce((command: string, _options: unknown, callback: (error: ExecException | null, stdout: string, stderr: string) => void) => {
        if (command !== "ip -o link show") {
          console.warn("Command for getLinuxNetworkInterfaces differs from the expected input!");
        }

        // ip -o link show output with extra leading/trailing whitespace per line
        callback(null,
          "  1:  lo:  <LOOPBACK,UP,LOWER_UP> mtu 65536\n" +
          "  2:  eth0:  <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500\n" +
          "  3:  asdf:  <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500\n" +
          "  4:  eth1:  <BROADCAST,MULTICAST> mtu 1500\n" +
          "  5:  eth3:  <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500\n" +
          "  6:  eth6:  <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500\n", "");
      });

      const names = await getLinuxNetworkInterfaces();
      assert.deepEqual(names, ["eth0", "asdf", "eth1", "eth3", "eth6"]);
    });

    it("should handle empty output", () => {
      // @ts-expect-error
      execMock.mock.mockImplementationOnce((command: string, _options: unknown, callback: (error: ExecException | null, stdout: string, stderr: string) => void) => {
        callback(null, "", "");
      });

      return getLinuxNetworkInterfaces().then(() => {
        assert.fail("Should not parse names when error is received!");
      }, reason => {
        assert.notEqual(reason, undefined);
      });
    });
  });

  describe("getNetworkInterfaceNames - the loopback interface", () => {
    // None of the platform helpers list the loopback interface, so it is added here. It used to
    // reach the caller only because the list was mutated in place - this keeps it there
    afterEach(() => {
      mock.reset();
    });

    function onLinuxWith(listed: Promise<string[]>) {
      mock.method(os, "platform", () => "linux");
      mock.method(os, "networkInterfaces", () => ({
        lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
        eth0: [{ address: "192.168.1.5", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:01", internal: false, cidr: "192.168.1.5/24" }],
      }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mock.method(NetworkManager as any, "getLinuxNetworkInterfaces", () => listed);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (NetworkManager as any).getNetworkInterfaceNames() as Promise<string[]>;
    }

    it("adds the loopback interface to what the platform lists", async () => {
      assert.deepEqual(await onLinuxWith(Promise.resolve(["eth0"])), ["lo", "eth0"]);
    });

    it("still fails when the platform finds nothing, so the caller falls back to assuming interfaces", async () => {
      await assert.rejects(onLinuxWith(Promise.reject(new Error("no interfaces found"))), /no interfaces found/);
    });
  });

  describe("checkForNewInterfaces - loopback tracking", () => {
    // Build a NetworkManager without invoking the constructor so we don't open
    // sockets or enumerate the host's real interfaces.
    function makeBareManager(): NetworkManager {
      const manager = Object.create(NetworkManager.prototype) as NetworkManager;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).currentInterfaces = new Map<InterfaceName, NetworkInterface>();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).closed = false;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).scheduleNextJob = () => { /* no-op */ };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).emit = () => true; // swallow NETWORK_UPDATE events
      return manager;
    }

    afterEach(() => {
      mock.reset();
    });

    // A source on another interface's network is not eth0's. On Linux that is any other interface, and elsewhere the loopback alone.
    for (const [ platform, loopback ] of [ [ "linux", false ], [ "darwin", true ] ] satisfies [NodeJS.Platform, boolean][]) {
      const eth0: NetworkInterface = {
        name: "eth0", loopback: false, mac: "00:00:5e:00:53:01", ip4Netmask: "255.255.255.0", ipv4: "192.0.2.5", ipv4Netaddress: "192.0.2.0",
      };
      const other: NetworkInterface = {
        name: "other", loopback, mac: "00:00:5e:00:53:02", ip4Netmask: "255.255.255.0", ipv4: "198.51.100.1", ipv4Netaddress: "198.51.100.0",
      };
      const find = async (manager: NetworkManager, ...found: NetworkInterface[]): Promise<void> => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (manager as any).getCurrentNetworkInterfaces = async () => new Map(found.map(networkInterface => [ networkInterface.name, networkInterface ]));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (manager as any).checkForNewInterfaces();
      };

      it(`judges a source by the interfaces a check found, once one appeared, moved, changed its netmask or went (${platform})`, async () => {
        const manager = makeBareManager();

        mock.method(os, "platform", () => platform);
        await find(manager, eth0);
        assert.equal(manager.acceptsSource("eth0", "198.51.100.9"), true);

        await find(manager, eth0, other);
        assert.equal(manager.acceptsSource("eth0", "198.51.100.9"), false);

        await find(manager, eth0, { ...other, ipv4: "203.0.113.1", ipv4Netaddress: "203.0.113.0" });
        assert.deepEqual([ "198.51.100.9", "203.0.113.9" ].map(source => manager.acceptsSource("eth0", source)), [ true, false ]);

        await find(manager, eth0, other);
        await find(manager, eth0, { ...other, ip4Netmask: "255.255.255.128" });
        assert.deepEqual([ "198.51.100.9", "198.51.100.129" ].map(source => manager.acceptsSource("eth0", source)), [ false, true ]);

        await find(manager, eth0);
        assert.equal(manager.acceptsSource("eth0", "198.51.100.9"), true);
      });

      it(`judges a source by the interfaces of an update when it announces the update, as its listeners act on them at once (${platform})`, async () => {
        const manager = makeBareManager();
        const accepted: boolean[] = [];

        mock.method(os, "platform", () => platform);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (manager as any).emit = () => accepted.push(manager.acceptsSource("eth0", "198.51.100.9"));
        await find(manager, eth0);
        await find(manager, eth0, other);
        await find(manager, eth0);
        assert.deepEqual(accepted, [ true, false, true ]);
      });
    }

    // The check runs from a timer, so nothing awaits it. A failed read used to reject, which is an unhandled rejection, and returned before the next
    // check was scheduled, so the interfaces were never read again.
    it("schedules the next check after a check that failed, without rejecting", async () => {
      const manager = makeBareManager();
      const scheduleNextJob = mock.fn();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).scheduleNextJob = scheduleNextJob;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).getCurrentNetworkInterfaces = mock.fn(async () => {
        throw new Error("uv_interface_addresses returned Unknown system error 13");
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      assert.equal(await (manager as any).checkForNewInterfaces(), undefined);
      assert.equal(scheduleNextJob.mock.callCount(), 1);
    });

    it("schedules the next check after a listener of the network update threw, without rejecting", async () => {
      const manager = makeBareManager();
      const scheduleNextJob = mock.fn();
      const lo: NetworkInterface = { name: "lo", loopback: true, mac: "00:00:00:00:00:00", ipv4: "127.0.0.1", ipv4Netaddress: "127.0.0.0" };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).scheduleNextJob = scheduleNextJob;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).getCurrentNetworkInterfaces = mock.fn(async () => new Map([["lo", lo]]));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).emit = () => {
        throw new Error("a listener failed");
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      assert.equal(await (manager as any).checkForNewInterfaces(), undefined);
      assert.equal(scheduleNextJob.mock.callCount(), 1);
    });

    it("schedules no further check once the manager was shut down during a check", async () => {
      const manager = makeBareManager();
      const scheduleNextJob = mock.fn();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).scheduleNextJob = scheduleNextJob;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).getCurrentNetworkInterfaces = mock.fn(async () => {
        manager.shutdown();
        return new Map();
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (manager as any).checkForNewInterfaces();
      assert.equal(scheduleNextJob.mock.callCount(), 0);
    });

    // Regression: getCurrentNetworkInterfaces asserted that every listed
    // interface exposed at least one usable IP — but the newer `ip -o link
    // show` helper enumerates more virtual/down interfaces, and `excludeIpv6`
    // can filter out the only addresses on an IPv6-only link. Both cases
    // crashed the entire enumeration. The fix skips such interfaces.
    it("skips an interface with no usable addresses instead of crashing the scan", async () => {
      const manager = makeBareManager();
      // Configure the bare manager for the production code path of
      // getCurrentNetworkInterfaces.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).restrictedInterfaces = undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).excludeIpv6 = false;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).excludeIpv6Only = false;

      // getNetworkInterfaceNames is private/static; cast via any to spy on it.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const namesSpy = mock.method(NetworkManager as any, "getNetworkInterfaceNames", async () => ["eth0", "veth_dead"]);
      const osSpy = mock.method(os, "networkInterfaces", () => ({
        eth0: [{
          family: "IPv4",
          address: "192.168.1.10",
          netmask: "255.255.255.0",
          mac: "00:00:00:00:00:01",
          internal: false,
          cidr: "192.168.1.10/24",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any],
        // veth_dead has no usable address — the legacy assert blew up here.
        veth_dead: [],
      }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (manager as any).getCurrentNetworkInterfaces();

      assert.equal(result.has("eth0"), true);
      assert.equal(result.has("veth_dead"), false);

      namesSpy.mock.restore();
      osSpy.mock.restore();
    });

    it("skips an IPv6-only interface when excludeIpv6 strips its addresses", async () => {
      const manager = makeBareManager();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).restrictedInterfaces = undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).excludeIpv6 = true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).excludeIpv6Only = false;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const namesSpy = mock.method(NetworkManager as any, "getNetworkInterfaceNames", async () => ["v6only"]);
      const osSpy = mock.method(os, "networkInterfaces", () => ({
        v6only: [{
          family: "IPv6",
          address: "fe80::1",
          netmask: "ffff:ffff:ffff:ffff::",
          mac: "00:00:00:00:00:02",
          internal: false,
          scopeid: 1,
          cidr: "fe80::1/64",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any],
      }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (manager as any).getCurrentNetworkInterfaces();

      // The interface had only an IPv6 address but excludeIpv6 filtered it
      // out — the resulting (no-address) interface must be skipped, not
      // turned into a crash.
      assert.equal(result.size, 0);

      namesSpy.mock.restore();
      osSpy.mock.restore();
    });
  });

  describe("the first read of the interfaces", () => {
    const eth0: NetworkInterface = { name: "eth0", loopback: false, mac: "00:00:5e:00:53:01", ipv4: "192.0.2.1", ipv4Netaddress: "192.0.2.0" };
    let manager: NetworkManager | undefined;
    let readInterfaces: Mock<() => Promise<Map<InterfaceName, NetworkInterface>>>;

    beforeEach(() => {
      clock = new FakeClock();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      readInterfaces = mock.method(NetworkManager.prototype as any, "getCurrentNetworkInterfaces");
    });

    afterEach(() => {
      manager?.shutdown();
      manager = undefined;
      mock.reset();
    });

    it("that fails leaves the manager initialized without interfaces, warns once, and the next check reports what it finds as added", async () => {
      const warn = mock.method(console, "warn", () => { /* swallow */ });
      const updates: NetworkUpdate[] = [];

      const failedRead = async (): Promise<never> => {
        throw new Error("uv_interface_addresses returned Unknown system error 13");
      };

      readInterfaces.mock.mockImplementationOnce(failedRead, 0);
      readInterfaces.mock.mockImplementationOnce(failedRead, 1);
      readInterfaces.mock.mockImplementation(async () => new Map([[ eth0.name, eth0 ]]));

      manager = new NetworkManager();
      manager.on(NetworkManagerEvent.NETWORK_UPDATE, update => updates.push(update));
      await manager.waitForInit();
      assert.equal(manager.getInterfaceMap().size, 0);

      // The first check fails as the first read did, and goes to debug.
      await clock.advanceWithJobs(15000);
      assert.deepEqual(updates, []);

      await clock.advanceWithJobs(15000);
      assert.deepEqual(updates, [{ added: [eth0], changes: undefined, removed: undefined }]);
      assert.equal(manager.getInterface("eth0"), eth0);
      assert.equal(warn.mock.callCount(), 1);
      assert.equal(warn.mock.calls[0].arguments.length, 1);
      assert.match(warn.mock.calls[0].arguments[0], /Reading the network interfaces failed/);
      assert.ok(warn.mock.calls[0].arguments[0].includes("Unknown system error 13"));
    });

    it("leaves no timer when shutdown() came before it finished", async () => {
      let finishRead = (): void => undefined;

      readInterfaces.mock.mockImplementation(() => new Promise(resolve => {
        finishRead = () => resolve(new Map([[ eth0.name, eth0 ]]));
      }));

      manager = new NetworkManager();
      manager.shutdown();
      finishRead();
      await manager.waitForInit();
      await clock.advanceWithJobs(0);

      assert.equal(clock.timerCount, 0);
    });
  });

  describe("a check after the first read of the interfaces", () => {
    const loopback: NetworkInterfaceInfo[] = [
      { address: "127.0.0.1", cidr: "127.0.0.1/8", family: "IPv4", internal: true, mac: "00:00:00:00:00:00", netmask: "255.0.0.0" },
    ];
    const ipv4: NetworkInterfaceInfo = {
      address: "192.0.2.1", cidr: "192.0.2.1/24", family: "IPv4", internal: false, mac: "00:00:5e:00:53:01", netmask: "255.255.255.0",
    };
    const uniqueLocalIpv6: NetworkInterfaceInfo = {
      address: "fd00::1", cidr: "fd00::1/64", family: "IPv6", internal: false, mac: "00:00:5e:00:53:01", netmask: "ffff:ffff:ffff:ffff::", scopeid: 0,
    };
    const linkLocalIpv6: NetworkInterfaceInfo = { ...uniqueLocalIpv6, address: "fe80::1", cidr: "fe80::1/64", scopeid: 2 };
    const secondIpv4: NetworkInterfaceInfo = { ...ipv4, address: "198.51.100.1", cidr: "198.51.100.1/24" };
    // The number of each interface that has a file with it in /sys, as every one has on Linux. None has one unless a row says so, whatever host the row runs on.
    let indexFiles: Record<string, number>;
    // How often the link of each interface came back, which Linux gives in a file as well. None has one either unless a row says so.
    let linkFiles: Record<string, number>;
    let manager: NetworkManager | undefined;

    beforeEach(() => {
      const { readFileSync } = fs;

      clock = new FakeClock();
      indexFiles = {};
      linkFiles = {};
      mock.method(fs, "readFileSync", (path: string, encoding: "utf8"): string => {
        const [ , name, file ] = /^\/sys\/class\/net\/(.+)\/(carrier_up_count|ifindex)$/.exec(path) ?? [];

        if (name === undefined) {
          return readFileSync(path, encoding);
        }

        const held = (file === "ifindex" ? indexFiles : linkFiles)[name];

        if (held === undefined) {
          throw new Error("ENOENT: no such file or directory, open '" + path + "'");
        }
        return held + "\n";
      });
    });

    afterEach(() => {
      manager?.shutdown();
      manager = undefined;
      mock.reset();
    });

    // A manager that has read eth0 as given, restricted to it by name, so no platform command runs, with the updates it sends and the way to change what it reads.
    async function started(first: NetworkInterfaceInfo[], options?: NetworkManagerOptions) {
      const updates: NetworkUpdate[] = [];
      const networkInterfaces = mock.method(os, "networkInterfaces", (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({ eth0: first, lo: loopback }));

      manager = new NetworkManager({ interface: "eth0", ...options });
      manager.on(NetworkManagerEvent.NETWORK_UPDATE, update => updates.push(update));
      await manager.waitForInit();
      assert.deepEqual([...manager.getInterfaceMap().keys()], ["eth0", "lo"]);

      return { manager, networkInterfaces, updates };
    }

    /* The updates sent when the operating system reports eth0 as first at the start and then, at each check, as the next of the others. The manager builds its
     * record of eth0 anew on every read, so two equal answers of the operating system give it two records that are equal and never the same object.
     */
    async function updatesOfChecks(first: NetworkInterfaceInfo[], ...others: NetworkInterfaceInfo[][]): Promise<NetworkUpdate[]> {
      const { networkInterfaces, updates } = await started(first);

      for (const other of others) {
        networkInterfaces.mock.resetCalls();
        networkInterfaces.mock.mockImplementation(() => ({ eth0: other, lo: loopback }));
        await clock.advanceWithJobs(15000);
        assert.ok(networkInterfaces.mock.callCount() > 0);
      }

      return updates;
    }

    for (const platform of [ "linux", "darwin" ] as const) {
      it((platform === "linux" ? "reports" : "sees nothing of") + " an interface whose link went and came back between two checks (" + platform + ")", async () => {
        mock.method(os, "platform", () => platform);
        linkFiles = { eth0: 1 };
        const { updates } = await started([ipv4]);

        await clock.advanceWithJobs(15000);
        assert.deepEqual(updates, []);

        // A check that cannot read the file leaves the count as it was, so the outage still shows at the next one.
        linkFiles = {};
        await clock.advanceWithJobs(15000);
        assert.deepEqual(updates, []);

        linkFiles = { eth0: 2 };
        await clock.advanceWithJobs(30000);
        assert.deepEqual(updates.map(({ changes }) => changes), platform === "linux" ? [[{ madeAgain: true, name: "eth0" }]] : []);

        // The count of the loopback is read for the first time at a check, so there is none before it that it could have moved from.
        updates.length = 0;
        linkFiles = { eth0: 2, lo: 1 };
        await clock.advanceWithJobs(15000);
        assert.deepEqual(updates.flatMap(({ changes = [] }) => changes).filter(({ madeAgain }) => madeAgain), []);
      });
    }

    it("sends no update for an interface that reads as it did before", async () => {
      assert.deepEqual(await updatesOfChecks([ipv4], [{ ...ipv4 }]), []);
    });

    it("names the unique local address an interface gained", async () => {
      assert.deepEqual(await updatesOfChecks([ipv4], [{ ...ipv4 }, uniqueLocalIpv6]), [
        { added: undefined, changes: [{ name: "eth0", updatedUniqueLocalIpv6: "fd00::1" }], removed: undefined },
      ]);
    });

    // An interface that is removed and made again under its name between two checks can come back with every address it had. The host then gives it another index,
    // which shows as the scope id of its link-local address, or another mac address.
    for (const [ what, ...later ] of [
      [ "whose mac address changed", [ { ...ipv4, mac: "00:00:5e:00:53:02" }, linkLocalIpv6 ] ],
      [ "whose index changed", [ ipv4, { ...linkLocalIpv6, scopeid: 3 } ] ],
    ] satisfies [string, ...NetworkInterfaceInfo[][]][]) {
      it("says of an interface " + what + " that it was made again, and nothing else", async () => {
        assert.deepEqual(await updatesOfChecks([ ipv4, linkLocalIpv6 ], ...later), [
          { added: undefined, changes: [{ madeAgain: true, name: "eth0" }], removed: undefined },
        ]);
      });
    }

    it("says it of an interface that comes back with another index after a check that found it without one, and not of one whose index it reads for the first time",
      async () => {
        assert.deepEqual((await updatesOfChecks([ipv4], [ ipv4, linkLocalIpv6 ], [ipv4], [ ipv4, linkLocalIpv6 ], [ipv4], [ ipv4, { ...linkLocalIpv6, scopeid: 3 } ]))
          .map(({ changes }) => changes), [
          [{ name: "eth0", updatedIpv6: "fe80::1" }], [{ name: "eth0", outdatedIpv6: "fe80::1" }], [{ name: "eth0", updatedIpv6: "fe80::1" }],
          [{ name: "eth0", outdatedIpv6: "fe80::1" }], [{ madeAgain: true, name: "eth0", updatedIpv6: "fe80::1" }],
        ]);
      });

    it("reads the index of an interface where IPv6 is excluded", async () => {
      const { manager, networkInterfaces, updates } = await started([ ipv4, linkLocalIpv6 ], { excludeIpv6: true });

      assert.deepEqual([ manager.getInterface("eth0")!.index, manager.getInterface("eth0")!.ipv6 ], [ 2, undefined ]);
      networkInterfaces.mock.mockImplementation(() => ({ eth0: [ ipv4, { ...linkLocalIpv6, scopeid: 3 } ], lo: loopback }));
      await clock.advanceWithJobs(15000);
      assert.deepEqual(updates.map(({ changes }) => changes), [[{ madeAgain: true, name: "eth0" }]]);
    });

    it("says it of an interface that comes back with all it had, its mac address among it, on a Linux host without IPv6", async () => {
      mock.method(os, "platform", () => "linux");
      indexFiles = { eth0: 2 };

      const { manager, networkInterfaces, updates } = await started([ipv4]);

      await clock.advanceWithJobs(15000);
      assert.deepEqual([ manager.getInterface("eth0")!.index, updates ], [ 2, [] ]);

      indexFiles.eth0 = 3;
      await clock.advanceWithJobs(15000);
      assert.deepEqual(updates.map(({ changes }) => changes), [[{ madeAgain: true, name: "eth0" }]]);

      // Where the host has no such file, a link-local address still tells the index.
      indexFiles = {};
      networkInterfaces.mock.mockImplementation(() => ({ eth0: [ ipv4, { ...linkLocalIpv6, scopeid: 4 } ], lo: loopback }));
      await clock.advanceWithJobs(15000);
      assert.deepEqual(updates.slice(1).map(({ changes }) => changes), [[{ madeAgain: true, name: "eth0", updatedIpv6: "fe80::1" }]]);
    });

    for (const [ what, platform, ...addresses ] of [
      [ "keeps the IPv4 addresses of an interface beyond the first, and names the interface alone when only they change", "linux", "198.51.100.1", "198.51.100.77" ],
      [ "leaves out the IPv4 addresses of an interface beyond the first", "darwin" ],
    ] satisfies [string, NodeJS.Platform, ...string[]][]) {
      it(what + " (" + platform + ")", async () => {
        mock.method(os, "platform", () => platform);

        const { manager, networkInterfaces, updates } = await started([ ipv4, uniqueLocalIpv6, linkLocalIpv6, secondIpv4 ]);
        const others = (): string[] => (manager.getInterface("eth0")!.otherIpv4 ?? []).map(other => other.ipv4);

        assert.deepEqual([ manager.getInterface("eth0")!.ipv4, others() ], [ "192.0.2.1", addresses.slice(0, 1) ]);

        networkInterfaces.mock.mockImplementation(() => ({
          eth0: [ ipv4, uniqueLocalIpv6, linkLocalIpv6, secondIpv4, { ...secondIpv4, address: "198.51.100.77" } ], lo: loopback,
        }));
        await clock.advanceWithJobs(15000);
        assert.deepEqual(updates.map(({ changes }) => changes), addresses.length > 0 ? [[{ name: "eth0" }]] : []);
        assert.deepEqual(others(), addresses);
      });
    }

    // A check that runs late by more than the time between two of them says that the host slept, or that the process stood still, for as long (RFC 6762 8).
    const everyInterface = [[ { madeAgain: true, name: "eth0" }, { madeAgain: true, name: "lo" } ]];

    it("says of every interface that it was made again once a check runs more than 15 seconds late, and not at the next", async () => {
      const { updates } = await started([ipv4]);

      clock.standStill(30000);
      await clock.advanceWithJobs(0);
      assert.deepEqual(updates, []);

      clock.standStill(30001);
      await clock.advanceWithJobs(0);
      assert.deepEqual(updates.map(({ changes }) => changes), everyInterface);

      await clock.advanceWithJobs(60000);
      assert.equal(updates.length, 1);
    });

    it("says of an interface that has another address after a sleep both that it was made again and which address it has", async () => {
      const { networkInterfaces, updates } = await started([ipv4]);

      networkInterfaces.mock.mockImplementation(() => ({ eth0: [{ ...ipv4, address: "192.0.2.7" }], lo: loopback }));
      clock.standStill(3600000);
      await clock.advanceWithJobs(0);
      assert.deepEqual(updates.map(({ changes }) => changes), [
        [ { madeAgain: true, name: "eth0", outdatedIpv4: "192.0.2.1", updatedIpv4: "192.0.2.7" }, { madeAgain: true, name: "lo" } ],
      ]);
    });

    it("says nothing when the time of day is set ahead, as on a host without a battery for its clock once it has fetched the time", async () => {
      const { updates } = await started([ipv4]);

      clock.setTimeOfDayAhead(3600000);
      await clock.advanceWithJobs(60000);
      assert.deepEqual(updates, []);
    });

    it("says it at the next check that reads the interfaces, when the late one could not", async () => {
      const { networkInterfaces, updates } = await started([ipv4]);

      networkInterfaces.mock.mockImplementation(() => {
        throw new Error("uv_interface_addresses returned Unknown system error 13");
      });
      clock.standStill(3600000);
      await clock.advanceWithJobs(0);
      assert.deepEqual(updates, []);

      networkInterfaces.mock.mockImplementation(() => ({ eth0: [ipv4], lo: loopback }));
      await clock.advanceWithJobs(15000);
      assert.deepEqual(updates.map(({ changes }) => changes), everyInterface);
    });

    it("takes no check for late whose own read is slow, as the time to the next one counts from its end", async () => {
      const { manager, updates } = await started([ipv4]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const read = (manager as any).getCurrentNetworkInterfaces.bind(manager);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).getCurrentNetworkInterfaces = async () => {
        await new Promise(resolve => setTimeout(resolve, 40000));
        return read();
      };
      await clock.advanceWithJobs(300000);
      assert.deepEqual(updates, []);
    });
  });

  describe("acceptsSource", () => {
    let manager: NetworkManager | undefined;

    afterEach(() => {
      manager?.shutdown();
      manager = undefined;
      mock.reset();
    });

    const NETWORK = [ "eth0", "wlan0", "docker0" ];
    const ALL = [ ...NETWORK, "lo" ];

    // The interfaces that accept a packet from each source, on Linux and on macOS, of a host whose eth0 and wlan0 are on one network.
    for (const [ from, source, onLinux, onMacOS ] of [
      [ "the network of two interfaces", "192.0.2.9", [ "eth0", "wlan0" ], NETWORK ],
      [ "the network of one", "198.51.100.9", ["docker0"], NETWORK ],
      [ "the host itself", "198.51.100.1", ["docker0"], NETWORK ],
      [ "the loopback", "127.0.0.1", ["lo"], ["lo"] ],
      [ "no network of the host", "203.0.113.9", NETWORK, NETWORK ],
      [ "the interface its zone names", "fe80::9%docker0", ["docker0"], ALL ],
      [ "the loopback by its zone", "fe80::1%lo", ["lo"], ALL ],
      [ "an interface whose name begins as the loopback's does", "fe80::9%lowpan0", [], ALL ],
      [ "an IPv6 address without a zone", "2001:db8::9", NETWORK, ALL ],
    ] satisfies [string, string, string[], string[]][]) {
      for (const [ platform, accepting ] of [ [ "linux", onLinux ], [ "darwin", onMacOS ], [ "win32", onMacOS ] ] satisfies [NodeJS.Platform, string[]][]) {
        it(`gives a packet from ${from} to ${accepting.join(", ") || "none that is known"} (${platform})`, async () => {
          const reported = (address: string, prefix: number, netmask: string, internal = false): NetworkInterfaceInfo[] => [
            { address, cidr: address + "/" + prefix, family: "IPv4", internal, mac: "00:00:5e:00:53:01", netmask },
          ];

          mock.method(os, "platform", () => platform);
          mock.method(os, "networkInterfaces", () => ({
            docker0: reported("198.51.100.1", 24, "255.255.255.0"), eth0: reported("192.0.2.5", 24, "255.255.255.0"), lo: reported("127.0.0.1", 8, "255.0.0.0", true),
            wlan0: reported("192.0.2.6", 24, "255.255.255.0"),
          }));

          // Restricted by name, so no platform command runs, while the loopback joins the startup enumeration as it always does.
          manager = new NetworkManager({ interface: [ "eth0", "wlan0", "docker0" ] });
          await manager.waitForInit();

          assert.deepEqual([...manager.getInterfaceMap().keys()].filter(name => manager!.acceptsSource(name, source)), accepting);
        });
      }
    }

    it("takes every platform but Linux to hand a socket the packets of its own interface alone, as macOS does", () => {
      const platform = mock.method(os, "platform");
      const platforms: NodeJS.Platform[] = [ "aix", "android", "cygwin", "darwin", "freebsd", "haiku", "linux", "netbsd", "openbsd", "sunos", "win32" ];

      assert.deepEqual(platforms.filter(name => {
        platform.mock.mockImplementation(() => name);
        return socketsHearOtherInterfaces();
      }), ["linux"]);
    });
  });

  describe("an interface with more than one IPv4 address, on Linux", () => {
    let manager: NetworkManager | undefined;

    async function start(...names: InterfaceName[]): Promise<void> {
      const reported = (address: string, netmask: string, internal = false): NetworkInterfaceInfo => (
        { address, cidr: address + "/24", family: "IPv4", internal, mac: "00:00:5e:00:53:01", netmask }
      );

      mock.method(os, "platform", () => "linux");
      mock.method(os, "networkInterfaces", () => ({
        docker0: [reported("198.51.100.1", "255.255.255.0")], "eth0:home": [reported("198.18.0.5", "255.255.255.0")],
        eth0: [ reported("192.0.2.5", "255.255.255.0"), reported("203.0.113.5", "255.255.255.0"), reported("192.0.2.77", "255.255.255.255") ],
        lo: [reported("127.0.0.1", "255.0.0.0", true)], wlan0: [reported("192.0.2.6", "255.255.255.0")],
      }));
      manager = new NetworkManager({ interface: names });
      await manager.waitForInit();
    }

    const accepting = (source: string): string[] => [...manager!.getInterfaceMap().keys()].filter(name => manager!.acceptsSource(name, source));

    afterEach(() => {
      manager?.shutdown();
      mock.reset();
    });

    it("has a packet from the network of any of them", async () => {
      await start("docker0", "eth0", "wlan0");
      assert.deepEqual(accepting("203.0.113.9"), ["eth0"]);
      assert.deepEqual(accepting("192.0.2.9"), [ "eth0", "wlan0" ]);
      assert.deepEqual(accepting("198.51.100.9"), ["docker0"]);
    });

    // An address that was added under a label is reported by the label, as though it were an interface, and wherever the host lists it.
    it("has an address with a label of its own after those without one, unless the label itself is asked for", async () => {
      const addresses = (name: string): string[] => {
        const { ipv4, otherIpv4 = [] } = manager!.getInterface(name)!;

        return [ ipv4!, ...otherIpv4.map(other => other.ipv4) ];
      };

      await start("docker0", "eth0", "wlan0");
      assert.deepEqual([...manager!.getInterfaceMap().keys()], [ "docker0", "eth0", "wlan0", "lo" ]);
      assert.deepEqual([ addresses("eth0"), accepting("198.18.0.9") ], [ [ "192.0.2.5", "203.0.113.5", "192.0.2.77", "198.18.0.5" ], ["eth0"] ]);
      manager!.shutdown();
      mock.reset();

      await start("eth0", "eth0:home");
      assert.deepEqual([ addresses("eth0"), addresses("eth0:home") ], [ [ "192.0.2.5", "203.0.113.5", "192.0.2.77" ], ["198.18.0.5"] ]);
      assert.deepEqual(accepting("198.18.0.9"), ["eth0:home"]);
    });

    it("is among those that hold a source, which come in the order the interfaces are known", async () => {
      await start("docker0", "eth0", "wlan0");
      assert.deepEqual([ "203.0.113.9", "192.0.2.9", "10.0.0.9" ].map(source => manager!.interfacesHolding(source)), [ ["eth0"], [ "eth0", "wlan0" ], [] ]);
      // An IPv6 source names its one interface itself, or none.
      assert.deepEqual([ "fe80::9%eth0", "2001:db8::9" ].map(source => manager!.interfacesHolding(source)), [ ["eth0"], [] ]);
    });
  });

  describe("interface option", () => {
    let manager: NetworkManager | undefined;

    afterEach(() => {
      manager?.shutdown();
      manager = undefined;
      mock.reset();
    });

    // The operating system reports the address in Node's own spelling, and in a spelling Node does not produce, which stands in for any operating system
    // spelling that differs from ciao's; the consumer gives it uppercase with every hextet padded.
    for (const reported of [
      "2001:db8:1234:0:abcd:ef01:2345:6789",
      "2001:db8:1234::abcd:ef01:2345:6789",
    ]) {
      it(`resolves an IPv6 address given in another spelling to the interface reporting it as ${reported}`, async () => {
        mock.method(os, "networkInterfaces", () => ({
          eth0: [
            { address: "192.0.2.1", cidr: "192.0.2.1/24", family: "IPv4", internal: false, mac: "00:00:5e:00:53:01", netmask: "255.255.255.0" },
            { address: reported, cidr: reported + "/64", family: "IPv6", internal: false, mac: "00:00:5e:00:53:01", netmask: "ffff:ffff:ffff:ffff::", scopeid: 0 },
          ],
          eth1: [
            { address: "198.51.100.1", cidr: "198.51.100.1/24", family: "IPv4", internal: false, mac: "00:00:5e:00:53:02", netmask: "255.255.255.0" },
          ],
          lo: [
            { address: "127.0.0.1", cidr: "127.0.0.1/8", family: "IPv4", internal: true, mac: "00:00:00:00:00:00", netmask: "255.0.0.0" },
          ],
        }));
        // An address that resolves to no interface falls back to every interface, and this keeps that fallback off the platform's own commands.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mock.method(NetworkManager as any, "getNetworkInterfaceNames", async () => ["eth0", "eth1", "lo"]);

        manager = new NetworkManager({ interface: "2001:0DB8:1234:0000:ABCD:EF01:2345:6789" });
        await manager.waitForInit();

        assert.deepEqual([...manager.getInterfaceMap().keys()], ["eth0", "lo"]);
      });
    }

    /* An operating system reporting en0's link-local address after the loopback lo0 carrying the same one, so a resolution that ignores the zone selects lo0,
     * and utun0 carrying a link-local address of its own. An address that resolves to no interface falls back to every interface, and the mock of the
     * platform helper keeps that fallback off the platform's own commands. The console spy keeps the manager's log lines out of the test output.
     */
    function reportZonedInterfaces(): Mock<typeof console.log> {
      mock.method(os, "networkInterfaces", () => ({
        lo0: [
          { address: "fe80::1", cidr: "fe80::1/64", family: "IPv6", internal: true, mac: "00:00:00:00:00:00", netmask: "ffff:ffff:ffff:ffff::", scopeid: 1 },
        ],
        utun0: [
          { address: "fe80::2", cidr: "fe80::2/64", family: "IPv6", internal: false, mac: "00:00:5e:00:53:02", netmask: "ffff:ffff:ffff:ffff::", scopeid: 9 },
        ],
        en0: [
          { address: "fe80::1", cidr: "fe80::1/64", family: "IPv6", internal: false, mac: "00:00:5e:00:53:01", netmask: "ffff:ffff:ffff:ffff::", scopeid: 4 },
        ],
      }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mock.method(NetworkManager as any, "getNetworkInterfaceNames", async () => ["lo0", "utun0", "en0"]);

      return mock.method(console, "log", () => { /* swallow */ });
    }

    it("resolves an address to the interface its zone names", async () => {
      reportZonedInterfaces();

      manager = new NetworkManager({ interface: "FE80::1%en0" });
      await manager.waitForInit();

      assert.deepEqual([...manager.getInterfaceMap().keys()], ["en0", "lo0"]);
    });

    it("leaves an address whose zone names an interface not carrying it unresolved, with the log line for an unresolved address", async () => {
      const logSpy = reportZonedInterfaces();

      manager = new NetworkManager({ interface: "fe80::1%utun0" });
      await manager.waitForInit();

      assert.equal(logSpy.mock.calls[0].arguments.length, 2);
      assert.match(logSpy.mock.calls[0].arguments[0], /though couldn't find a matching interface for the given address\./);
      assert.equal(logSpy.mock.calls[0].arguments[1], "fe80::1%utun0");
      assert.deepEqual([...manager.getInterfaceMap().keys()], ["lo0", "utun0", "en0"]);
    });
  });

});
