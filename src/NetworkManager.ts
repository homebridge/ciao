/* eslint-disable @typescript-eslint/no-unsafe-declaration-merging */
import assert from "assert";
import childProcess from "child_process";
import createDebug from "debug";
import { EventEmitter } from "events";
import net from "net";
import type { NetworkInterfaceInfo } from "os";
import os from "os";
import { isDeepStrictEqual } from "util";
import { canonicalizeIPv6, getNetAddress } from "./util/domain-formatter.ts";
import { errorMessage, errorStack } from "./util/errors.ts";

type Timeout = NodeJS.Timeout;

const debug = createDebug("ciao:NetworkManager");

export type InterfaceName = string;
export type MacAddress = string;

export type IPv4Address = string;
export type IPv6Address = string;
export type IPAddress = IPv4Address | IPv6Address;

export const IPFamily = {
  IPv4: "IPv4",
  IPv6: "IPv6",
} as const;

export type IPFamily = typeof IPFamily[keyof typeof IPFamily];

export interface NetworkInterface {
  name: InterfaceName;
  loopback: boolean;
  mac: MacAddress;

  // one of ipv4 or ipv6 will be present, most of the time even both
  ipv4?: IPv4Address;
  ip4Netmask?: IPv4Address;
  ipv4Netaddress?: IPv4Address;
  ipv6?: IPv6Address; // link-local ipv6 fe80::/10
  ipv6Netmask?: IPv6Address;

  globallyRoutableIpv6?: IPv6Address; // first routable ipv6 address
  globallyRoutableIpv6Netmask?: IPv6Address;

  uniqueLocalIpv6?: IPv6Address; // fc00::/7 (those are the fd ula addresses; fc prefix isn't really used, used for globally assigned ula)
  uniqueLocalIpv6Netmask?: IPv6Address;
}

export interface NetworkUpdate {
  added?: NetworkInterface[];
  removed?: NetworkInterface[];
  changes?: InterfaceChange[];
}

export interface InterfaceChange {
  name: InterfaceName;

  outdatedIpv4?: IPv4Address;
  updatedIpv4?: IPv4Address;

  outdatedIpv6?: IPv6Address;
  updatedIpv6?: IPv6Address;

  outdatedGloballyRoutableIpv6?: IPv6Address;
  updatedGloballyRoutableIpv6?: IPv6Address;

  outdatedUniqueLocalIpv6?: IPv6Address;
  updatedUniqueLocalIpv6?: IPv6Address;
}

export interface NetworkManagerOptions {
  interface?: (InterfaceName | IPAddress) | (InterfaceName | IPAddress)[];
  excludeIpv6?: boolean;
  excludeIpv6Only?: boolean;
}

export const NetworkManagerEvent = {
  NETWORK_UPDATE: "network-update",
} as const;

export type NetworkManagerEvent = typeof NetworkManagerEvent[keyof typeof NetworkManagerEvent];

export declare interface NetworkManager {

  on(event: "network-update", listener: (networkUpdate: NetworkUpdate) => void): this;

  emit(event: "network-update", networkUpdate: NetworkUpdate): boolean;

}

/**
 * The NetworkManager maintains a representation of the network interfaces define on the host system.
 * It periodically checks for updated network information.
 *
 * The NetworkManager makes the following decision when checking for interfaces:
 * * First of all it gathers the default network interface of the system (by checking the routing table of the os)
 * * The following interfaces are going to be tracked:
 *   * The loopback interface
 *   * All interfaces which match the subnet of the default interface
 *   * All interfaces which contain a globally unique (aka globally routable) ipv6 address
 */
export class NetworkManager extends EventEmitter {

  private static readonly SPACE_PATTERN = /\s+/g;
  private static readonly NOTHING_FOUND_MESSAGE = "no interfaces found";

  private static readonly POLLING_TIME = 15 * 1000; // 15 seconds

  private readonly restrictedInterfaces?: InterfaceName[];
  private readonly excludeIpv6: boolean; // if defined, we only pick ipv4 address records from an available network interface
  private readonly excludeIpv6Only: boolean;

  private currentInterfaces: Map<InterfaceName, NetworkInterface> = new Map();
  private initPromise?: Promise<void>;

  private currentTimer?: Timeout;
  /**
   * Set by {@link shutdown}. A read of the interfaces can still be under way then, and finds here that nothing is to follow it: no update and no further check.
   */
  private closed = false;

  constructor(options?: NetworkManagerOptions) {
    super();
    this.setMaxListeners(100); // we got one listener for every Responder, 100 should be fine for now

    if (options && options.interface) {
      let interfaces: (InterfaceName | IPAddress)[];

      if (typeof options.interface === "string") {
        interfaces = [options.interface];
      } else if (Array.isArray(options.interface)) {
        interfaces = options.interface;
      } else {
        throw new Error("Found invalid type for 'interfaces' NetworkManager option!");
      }

      const restrictedInterfaces: InterfaceName[] = [];

      for (const iface of interfaces) {
        if (net.isIP(iface)) {
          // A consumer's address is resolved in the spelling it gives, since resolveInterface reads its zone and compares canonical text, so any spelling
          // selects its interface.
          const interfaceName = NetworkManager.resolveInterface(iface);
          if (interfaceName) {
            restrictedInterfaces.push(interfaceName);
          } else {
            console.log("CIAO: Interface was specified as ip (%s), though couldn't find a matching interface for the given address.", options.interface);
          }
        } else {
          restrictedInterfaces.push(iface);
        }
      }

      if (restrictedInterfaces.length === 0) {
        console.log("CIAO: 'restrictedInterfaces' array was empty. Going to fallback to bind on all available interfaces.");
      } else {
        this.restrictedInterfaces = restrictedInterfaces;
      }
    }
    this.excludeIpv6 = !!(options && options.excludeIpv6);
    this.excludeIpv6Only = this.excludeIpv6 || !!(options && options.excludeIpv6Only);

    if (options) {
      debug("Created NetworkManager with options: %s", JSON.stringify(options));
    }

    this.initPromise = this.readInitialInterfaces();
  }

  /* The first read of the interfaces, which everything that needs them waits for (see waitForInit). It never rejects: a host whose interfaces cannot be read
   * at start-up begins with none, and the polling job reports them as added once a read succeeds, which binds their sockets and has the services probed and
   * announced there. The console is told once, as nothing is advertised until then, while the polls that keep failing go to debug.
   *
   * initPromise is cleared before this settles, because whoever waited on it asks for the interfaces next, and they are refused while it is set.
   */
  private async readInitialInterfaces(): Promise<void> {
    try {
      const interfaces = await this.getCurrentNetworkInterfaces();
      const ignored = Object.keys(os.networkInterfaces()).filter(name => !interfaces.has(name));

      debug("Initial networks [%s] ignoring [%s]", Array.from(interfaces.keys()).join(", "), ignored.join(", "));
      this.currentInterfaces = interfaces;
    } catch (error) {
      console.warn("CIAO: Reading the network interfaces failed, so nothing is advertised until they can be read. "
        + `They are read again every ${NetworkManager.POLLING_TIME / 1000} seconds. Reason: ${errorMessage(error)}`);
    }

    this.initPromise = undefined;

    if (!this.closed) {
      this.scheduleNextJob();
    }
  }

  public async waitForInit(): Promise<void> {
    if (this.initPromise) {
      await this.initPromise;
    }
  }

  public shutdown(): void {
    this.closed = true;

    if (this.currentTimer) {
      clearTimeout(this.currentTimer);
      this.currentTimer = undefined;
    }

    this.removeAllListeners();
  }

  public getInterfaceMap(): Map<InterfaceName, NetworkInterface> {
    if (this.initPromise) {
      assert.fail("Not yet initialized!");
    }
    return this.currentInterfaces;
  }

  public getInterface(name: InterfaceName): NetworkInterface | undefined {
    if (this.initPromise) {
      assert.fail("Not yet initialized!");
    }
    return this.currentInterfaces.get(name);
  }

  /**
   * Whether the IPv4 network address belongs to a loopback interface, read from the loopback flag of the current interfaces, so no second map can drift
   * from them.
   */
  public isLoopbackNetaddressV4(netaddress: IPv4Address): boolean {
    for (const networkInterface of this.currentInterfaces.values()) {
      if (networkInterface.loopback && networkInterface.ipv4Netaddress === netaddress) {
        return true;
      }
    }

    return false;
  }

  private scheduleNextJob(): void {
    this.currentTimer = setTimeout(this.checkForNewInterfaces.bind(this), NetworkManager.POLLING_TIME);
    this.currentTimer.unref(); // this timer won't prevent shutdown
  }

  /* One check of the polling job. It runs from a timer, so nothing awaits it: a rejection would go unhandled, which ends the host process, and would leave
   * without scheduling the next check, so the interfaces were never read again. A check that fails is therefore logged and the next one scheduled as after
   * any other.
   */
  private async checkForNewInterfaces(): Promise<void> {
    try {
      await this.detectInterfaceChanges();
    } catch (error) {
      // debug, not console: a read that keeps failing would otherwise print every 15 seconds (homebridge/ciao#72)
      debug("Checking the network interfaces failed, trying again in %d seconds: %s", NetworkManager.POLLING_TIME / 1000, errorStack(error));
    }

    if (!this.closed) {
      this.scheduleNextJob();
    }
  }

  private async detectInterfaceChanges(): Promise<void> {
    const latestInterfaces = await this.getCurrentNetworkInterfaces();
    if (this.closed) {
      return;
    }

    let added: NetworkInterface[] | undefined = undefined;
    let removed: NetworkInterface[] | undefined = undefined;
    let changes: InterfaceChange[] | undefined = undefined;

    for (const [name, networkInterface] of latestInterfaces) {
      const currentInterface = this.currentInterfaces.get(name);

      if (currentInterface) { // the interface could potentially have changed
        if (!isDeepStrictEqual(currentInterface, networkInterface)) {
          // indeed the interface changed
          const change: InterfaceChange = {
            name: name,
          };

          if (currentInterface.ipv4 !== networkInterface.ipv4) { // check for changed ipv4
            if (currentInterface.ipv4) {
              change.outdatedIpv4 = currentInterface.ipv4;
            }
            if (networkInterface.ipv4) {
              change.updatedIpv4 = networkInterface.ipv4;
            }
          }

          if (currentInterface.ipv6 !== networkInterface.ipv6) { // check for changed link-local ipv6
            if (currentInterface.ipv6) {
              change.outdatedIpv6 = currentInterface.ipv6;
            }
            if (networkInterface.ipv6) {
              change.updatedIpv6 = networkInterface.ipv6;
            }
          }

          if (currentInterface.globallyRoutableIpv6 !== networkInterface.globallyRoutableIpv6) { // check for changed routable ipv6
            if (currentInterface.globallyRoutableIpv6) {
              change.outdatedGloballyRoutableIpv6 = currentInterface.globallyRoutableIpv6;
            }
            if (networkInterface.globallyRoutableIpv6) {
              change.updatedGloballyRoutableIpv6 = networkInterface.globallyRoutableIpv6;
            }
          }

          if (currentInterface.uniqueLocalIpv6 !== networkInterface.uniqueLocalIpv6) { // check for changed ula
            if (currentInterface.uniqueLocalIpv6) {
              change.outdatedUniqueLocalIpv6 = currentInterface.uniqueLocalIpv6;
            }
            if (networkInterface.uniqueLocalIpv6) {
              change.updatedUniqueLocalIpv6 = networkInterface.uniqueLocalIpv6;
            }
          }

          this.currentInterfaces.set(name, networkInterface);

          (changes ??= []).push(change);
        }
      } else { // new interface was added/started
        this.currentInterfaces.set(name, networkInterface);

        (added ??= []).push(networkInterface);
      }
    }

    // at this point we updated any existing interfaces and added all new interfaces
    // thus if the length of below is not the same interface must have been removed
    // this check ensures that we do not unnecessarily loop twice through our interfaces
    if (this.currentInterfaces.size !== latestInterfaces.size) {
      for (const [name, networkInterface] of this.currentInterfaces) {
        if (!latestInterfaces.has(name)) { // interface was removed
          this.currentInterfaces.delete(name);

          (removed ??= []).push(networkInterface);

        }
      }
    }

    if (added || removed || changes) { // emit an event only if anything changed
      const addedString = added? added.map(iface => iface.name).join(","): "";
      const removedString = removed? removed.map(iface => iface.name).join(","): "";
      const changesString = changes? changes.map(iface => {
        let string = `{ name: ${iface.name} `;
        if (iface.outdatedIpv4 || iface.updatedIpv4) {
          string += `, ${iface.outdatedIpv4} -> ${iface.updatedIpv4} `;
        }
        if (iface.outdatedIpv6 || iface.updatedIpv6) {
          string += `, ${iface.outdatedIpv6} -> ${iface.updatedIpv6} `;
        }
        if (iface.outdatedGloballyRoutableIpv6 || iface.updatedGloballyRoutableIpv6) {
          string += `, ${iface.outdatedGloballyRoutableIpv6} -> ${iface.updatedGloballyRoutableIpv6} `;
        }
        if (iface.outdatedUniqueLocalIpv6 || iface.updatedUniqueLocalIpv6) {
          string += `, ${iface.outdatedUniqueLocalIpv6} -> ${iface.updatedUniqueLocalIpv6} `;
        }
        return string + "}";
      }).join(","): "";

      debug("Detected network changes: added: [%s], removed: [%s], changes: [%s]!", addedString, removedString, changesString);

      this.emit(NetworkManagerEvent.NETWORK_UPDATE, {
        added: added,
        removed: removed,
        changes: changes,
      });
    }
  }

  private async getCurrentNetworkInterfaces(): Promise<Map<InterfaceName, NetworkInterface>> {
    let names: InterfaceName[];
    if (this.restrictedInterfaces) {
      names = this.restrictedInterfaces;

      const loopback = NetworkManager.getLoopbackInterface();
      if (!names.includes(loopback)) {
        names.push(loopback);
      }
    } else {
      try {
        names = await NetworkManager.getNetworkInterfaceNames();
      } catch (error) {
        debug(`WARNING Detecting network interfaces for platform '${os.platform()}' failed. Trying to assume network interfaces! (${errorMessage(error)})`);
        // fallback way of gathering network interfaces (remember, there are docker images where the arp command is not installed)
        names = NetworkManager.assumeNetworkInterfaceNames();
      }
    }


    const interfaces: Map<InterfaceName, NetworkInterface> = new Map();
    const networkInterfaces = os.networkInterfaces();

    for (const name of names) {
      const infos = networkInterfaces[name];
      if (!infos) {
        continue;
      }

      let ipv4Info: NetworkInterfaceInfo | undefined = undefined;
      let ipv6Info: NetworkInterfaceInfo | undefined = undefined;
      let routableIpv6Info: NetworkInterfaceInfo | undefined = undefined;
      let uniqueLocalIpv6Info: NetworkInterfaceInfo | undefined = undefined;
      let internal = false;

      for (const info of infos) {
        if (info.internal) {
          internal = true;
        }

        if (info.family === "IPv4" && !ipv4Info) {
          ipv4Info = info;
        } else if (info.family === "IPv6") {
          if (this.excludeIpv6) {
            continue;
          }

          // The operating system's text is canonicalized once, here, so the unique-local test below and the interface map's fields read the RFC 5952 text
          // every AAAA record carries, and the service's own records, the reverse-address map keyed by them and a received record compare as strings.
          const canonicalInfo = { ...info, address: canonicalizeIPv6(info.address) };

          if (canonicalInfo.scopeid && !ipv6Info) { // we only care about non zero scope (aka link-local ipv6)
            ipv6Info = canonicalInfo;
          } else if (canonicalInfo.scopeid === 0) { // global routable ipv6
            if (canonicalInfo.address.startsWith("fc") || canonicalInfo.address.startsWith("fd")) {
              if (!uniqueLocalIpv6Info) {
                uniqueLocalIpv6Info = canonicalInfo;
              }
            } else if (!routableIpv6Info) {
              routableIpv6Info = canonicalInfo;
            }
          }
        }

        if (ipv4Info && ipv6Info && routableIpv6Info && uniqueLocalIpv6Info) {
          break;
        }
      }

      // An interface listed by the platform helper can legitimately have no
      // usable IPv4/IPv6 address — for instance a down virtual interface, or
      // one whose only address was filtered out by `excludeIpv6`. Asserting
      // here aborted the whole enumeration; skipping is the correct response.
      if (!ipv4Info && !ipv6Info) {
        debug("Skipping interface '%s': no usable IPv4 or IPv6 address", name);
        continue;
      }

      if (this.excludeIpv6Only && !ipv4Info) {
        continue;
      }

      const networkInterface: NetworkInterface = {
        name: name,
        loopback: internal,
        mac: (ipv4Info?.mac || ipv6Info?.mac)!,
      };

      if (ipv4Info) {
        networkInterface.ipv4 = ipv4Info.address;
        networkInterface.ip4Netmask = ipv4Info.netmask;
        networkInterface.ipv4Netaddress = getNetAddress(ipv4Info.address, ipv4Info.netmask);
      }

      if (ipv6Info) {
        networkInterface.ipv6 = ipv6Info.address;
        networkInterface.ipv6Netmask = ipv6Info.netmask;
      }

      if (routableIpv6Info) {
        networkInterface.globallyRoutableIpv6 = routableIpv6Info.address;
        networkInterface.globallyRoutableIpv6Netmask = routableIpv6Info.netmask;
      }

      if (uniqueLocalIpv6Info) {
        networkInterface.uniqueLocalIpv6 = uniqueLocalIpv6Info.address;
        networkInterface.uniqueLocalIpv6Netmask = uniqueLocalIpv6Info.netmask;
      }

      interfaces.set(name, networkInterface);
    }

    return interfaces;
  }

  /**
   * The name of the interface the operating system reports an address on, for an address in the spelling a consumer gives. An IPv6 address is compared
   * by its canonical text against the canonical text of each IPv6 address reported, so neither spelling decides the match; an IPv4 address is compared as
   * given. A zone (RFC 4007 section 11) names the interface the address must be on: the interface of that name when one exists, and otherwise, for a
   * decimal zone, the interface whose link-local address reports that scope id. The zone 0, RFC 4007's default zone, leaves the address unconstrained as
   * no zone does, on whichever interface reports it first, and a zone naming no interface resolves the address to none. The zone is read here alone, so
   * every intake that resolves an address shares the one parse.
   */
  public static resolveInterface(address: IPAddress): InterfaceName | undefined {
    const networkInterfaces = os.networkInterfaces();
    const ipv6 = net.isIPv6(address);
    const zoneStart = ipv6? address.indexOf("%"): -1;
    const wanted = ipv6? canonicalizeIPv6(address): address;
    const names = zoneStart === -1? Object.keys(networkInterfaces): NetworkManager.zoneInterfaces(address.slice(zoneStart + 1), networkInterfaces);

    for (const name of names) {
      for (const info of networkInterfaces[name] ?? []) {
        const reported = (ipv6 && net.isIPv6(info.address))? canonicalizeIPv6(info.address): info.address;

        if (reported === wanted) {
          return name;
        }
      }
    }

    return undefined;
  }

  /* The interfaces an address with the given zone may resolve to: the one the zone names, every interface for the default zone 0, and none for a zone that
   * names no interface. Node reports a nonzero scope id only on a link-local address, so a decimal zone is matched against the scope ids reported.
   */
  private static zoneInterfaces(zone: string, networkInterfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): InterfaceName[] {
    if (networkInterfaces[zone]) {
      return [zone];
    }

    if (!/^\d+$/.test(zone)) {
      return [];
    }

    const scopeId = Number(zone);
    if (scopeId === 0) {
      return Object.keys(networkInterfaces);
    }

    const scoped = Object.entries(networkInterfaces).find(([, infos]) => (infos ?? []).some(info => info.scopeid === scopeId));
    return scoped? [scoped[0]]: [];
  }

  private static async getNetworkInterfaceNames(): Promise<InterfaceName[]> {
    // this function will always include the loopback interface

    let promise: Promise<InterfaceName[]>;
    switch (os.platform()) {
      case "win32":
        promise = NetworkManager.getWindowsNetworkInterfaces();
        break;
      case "linux": {
        promise = NetworkManager.getLinuxNetworkInterfaces();
        break;
      }
      case "darwin":
        promise = NetworkManager.getDarwinNetworkInterfaces();
        break;
      case "freebsd": {
        promise = NetworkManager.getFreeBSDNetworkInterfaces();
        break;
      }
      case "openbsd":
      case "sunos": {
        promise = NetworkManager.getOpenBSD_SUNOS_NetworkInterfaces();
        break;
      }
      default:
        debug("Found unsupported platform %s", os.platform());
        return Promise.reject(new Error("unsupported platform!"));
    }

    // A failure here - "nothing found" included, as on a host whose arp cache is still empty -
    // falls back to assumeNetworkInterfaceNames() in the caller
    const names = await promise;
    const loopback = NetworkManager.getLoopbackInterface();

    if (!names.includes(loopback)) {
      names.unshift(loopback);
    }

    // Return the list itself. This used to return the platform helper's promise, which only included the
    // loopback because unshift() above mutated the very array it resolved to - and the "nothing found"
    // handling above it was dead code, as the promise rejected regardless
    return names;
  }

  private static assumeNetworkInterfaceNames(): InterfaceName[] {
    // this method is a fallback trying to calculate network related interfaces in an platform independent way

    const names: InterfaceName[] = [];
    Object.entries(os.networkInterfaces()).forEach(([name, infos]) => {
      for (const info of infos ?? []) {
        // we add the loopback interface or interfaces which got a unique (global or local) ipv6 address
        // we currently don't just add all interfaces with ipv4 addresses as are often interfaces like VPNs, container/vms related

        // unique global or unique local ipv6 addresses give an indication that we are truly connected to "the Internet"
        // as something like SLAAC must be going on
        // in the end
        if (info.internal || info.family === "IPv4" || info.family === "IPv6" && info.scopeid === 0) {
          if (!names.includes(name)) {
            names.push(name);
          }
          break;
        }
      }
    });

    return names;
  }

  private static getLoopbackInterface(): InterfaceName {
    for (const [name, infos] of Object.entries(os.networkInterfaces())) {
      for (const info of infos ?? []) {
        if (info.internal) {
          return name;
        }
      }
    }

    throw new Error("Could not detect loopback interface!");
  }

  private static getWindowsNetworkInterfaces(): Promise<InterfaceName[]> {
    // does not return loopback interface
    return new Promise((resolve, reject) => {
      childProcess.exec("arp -a | findstr /C:\"---\"", { windowsHide: true }, (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }

        const lines = stdout.split(os.EOL);

        const addresses: IPv4Address[] = [];
        for (let i = 0; i < lines.length - 1; i++) {
          const line = lines[i].trim().split(" ");

          if (line[line.length - 3]) {
            addresses.push(line[line.length - 3]);
          } else {
            debug(`WINDOWS: Failed to read interface name from line ${i}: '${lines[i]}'`);
          }
        }

        const names: InterfaceName[] = [];
        for (const address of addresses) {
          const name = NetworkManager.resolveInterface(address);
          if (name) {
            if (!names.includes(name)) {
              names.push(name);
            }
          } else {
            debug(`WINDOWS: Couldn't resolve to an interface name from '${address}'`);
          }
        }

        if (names.length) {
          resolve(names);
        } else {
          reject(new Error(NetworkManager.NOTHING_FOUND_MESSAGE));
        }
      });
    });
  }

  private static getDarwinNetworkInterfaces(): Promise<InterfaceName[]> {
    /*
     * Previous efforts used the routing table to get all relevant network interfaces.
     * Particularly using "netstat -r -f inet -n".
     * First attempt was to use the "default" interface to the 0.0.0.0 catch all route using "route get 0.0.0.0".
     * Though this fails when the router isn't connected to the internet, thus no "internet route" exists.
     */

    // does not return loopback interface
    return new Promise((resolve, reject) => {
      // for ipv6 "ndp -a -n |grep -v permanent" with filtering for "expired"
      childProcess.exec("arp -a -n -l", { windowsHide: true }, (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }

        const lines = stdout.split(os.EOL);
        const names: InterfaceName[] = [];

        for (let i = 1; i < lines.length - 1; i++) {
          const interfaceName = lines[i].trim().split(NetworkManager.SPACE_PATTERN)[4];
          if (!interfaceName) {
            debug(`DARWIN: Failed to read interface name from line ${i}: '${lines[i]}'`);
            continue;
          }

          if (!names.includes(interfaceName)) {
            names.push(interfaceName);
          }
        }

        // A Wi-Fi interface that isn't connected to a network needs no special handling here:
        // it has no address, so getCurrentNetworkInterfaces() leaves it out.
        if (names.length) {
          resolve(names);
        } else {
          reject(new Error(NetworkManager.NOTHING_FOUND_MESSAGE));
        }
      });
    });
  }

  private static getLinuxNetworkInterfaces(): Promise<InterfaceName[]> {
    // does not return loopback interface
    return new Promise((resolve, reject) => {
      // "ip -o link show" lists all network interfaces (one per line) without exposing
      // neighbor/ARP table data about other machines on the network.
      // The -o flag ensures one-line-per-interface output for reliable parsing.
      childProcess.exec("ip -o link show", { windowsHide: true }, (error, stdout) => {
        if (error) {
          if (error.message.includes("ip: not found")) {
            debug("LINUX: ip was not found on the system. Falling back to assuming network interfaces!");
            resolve(NetworkManager.assumeNetworkInterfaceNames());
            return;
          }

          reject(error);
          return;
        }

        const lines = stdout.split(os.EOL);
        const names: InterfaceName[] = [];

        for (let i = 0; i < lines.length - 1; i++) {
          const parts = lines[i].trim().split(NetworkManager.SPACE_PATTERN);

          // ip -o link show output format: "<index>: <name>: <flags> ..."
          // need at least 3 parts: index, name, flags
          if (parts.length < 3 || !parts[1] || !parts[2]) {
            debug(`LINUX: Failed to parse interface from line ${i}: '${lines[i]}'`);
            continue;
          }

          // parts[1] is "<name>:" — strip the trailing colon. A VLAN, macvlan or veth interface is
          // listed as "<name>@<link>:" (e.g. "eth0.10@eth0:"), while os.networkInterfaces() knows
          // it only as "<name>", so the "@<link>" part has to go as well
          const interfaceName = parts[1].replace(/:$/, "").replace(/@.*$/, "");
          if (!interfaceName) {
            debug(`LINUX: Failed to read interface name from line ${i}: '${lines[i]}'`);
            continue;
          }

          // parts[2] contains the interface flags e.g. "<BROADCAST,MULTICAST,UP,LOWER_UP>"
          // skip loopback interfaces
          if (parts[2].includes("LOOPBACK")) {
            continue;
          }

          if (!names.includes(interfaceName)) {
            names.push(interfaceName);
          }
        }

        if (names.length) {
          resolve(names);
        } else {
          reject(new Error(NetworkManager.NOTHING_FOUND_MESSAGE));
        }
      });
    });
  }

  private static getFreeBSDNetworkInterfaces(): Promise<InterfaceName[]> {
    // does not return loopback interface
    return new Promise((resolve, reject) => {
      childProcess.exec("arp -a -n", { windowsHide: true }, (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }

        const lines = stdout.split(os.EOL);
        const names: InterfaceName[] = [];


        for (let i = 0; i < lines.length - 1; i++) {
          const interfaceName = lines[i].trim().split(NetworkManager.SPACE_PATTERN)[5];
          if (!interfaceName) {
            debug(`FreeBSD: Failed to read interface name from line ${i}: '${lines[i]}'`);
            continue;
          }

          if (!names.includes(interfaceName)) {
            names.push(interfaceName);
          }
        }

        if (names.length) {
          resolve(names);
        } else {
          reject(new Error(NetworkManager.NOTHING_FOUND_MESSAGE));
        }
      });
    });
  }

  private static getOpenBSD_SUNOS_NetworkInterfaces(): Promise<InterfaceName[]> {
    // does not return loopback interface
    return new Promise((resolve, reject) => {
      // for ipv6 something like "ndp -a -n | grep R" (grep for reachable; maybe exclude permanent?)
      childProcess.exec("arp -a -n", { windowsHide: true }, (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }

        const interfaceArrayOffset = os.platform() === "sunos" ? 0 : 2;
        const lines = stdout.split(os.EOL);
        const names: InterfaceName[] = [];

        for (let i = 1; i < lines.length - 1; i++) {
          const interfaceName = lines[i].trim().split(NetworkManager.SPACE_PATTERN)[interfaceArrayOffset];
          if (!interfaceName) {
            debug(`${os.platform()}: Failed to read interface name from line ${i}: '${lines[i]}'`);
            continue;
          }

          if (!names.includes(interfaceName)) {
            names.push(interfaceName);
          }
        }

        if (names.length) {
          resolve(names);
        } else {
          reject(new Error(NetworkManager.NOTHING_FOUND_MESSAGE));
        }
      });
    });
  }

}
