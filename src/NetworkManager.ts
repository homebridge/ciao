/* eslint-disable @typescript-eslint/no-unsafe-declaration-merging */
import assert from "assert";
import childProcess from "child_process";
import createDebug from "debug";
import { EventEmitter } from "events";
import fs from "fs";
import net from "net";
import type { NetworkInterfaceInfo } from "os";
import os from "os";
import { isDeepStrictEqual } from "util";
import { canonicalizeIPv6, getNetAddress, ipv4ToNumber } from "./util/domain-formatter.ts";
import { errorMessage, errorStack } from "./util/errors.ts";

type Timeout = NodeJS.Timeout;

const debug = createDebug("ciao:NetworkManager");

export type InterfaceName = string;
type MacAddress = string;

export type IPv4Address = string;
export type IPv6Address = string;
export type IPAddress = IPv4Address | IPv6Address;

export const IPFamily = {
  IPv4: "IPv4",
  IPv6: "IPv6",
} as const;

export type IPFamily = typeof IPFamily[keyof typeof IPFamily];

/** An IPv4 address of an interface, with the network it is on. */
interface IPv4Assignment {
  ipv4: IPv4Address;
  ip4Netmask: IPv4Address;
  ipv4Netaddress: IPv4Address;
}

export interface NetworkInterface {
  name: InterfaceName;
  loopback: boolean;
  mac: MacAddress;
  // The number the host knows the interface by, which an interface made again under the same name does not keep. Not every host tells it for every interface.
  index?: number;
  // How often the link of the interface came back so far, as Linux counts it. No other platform tells.
  linkReturns?: number;

  // one of ipv4 or ipv6 will be present, most of the time even both
  ipv4?: IPv4Address;
  ip4Netmask?: IPv4Address;
  ipv4Netaddress?: IPv4Address;
  // The IPv4 addresses beyond the first, when there are any. No record carries them. They are read on Linux alone, where the server hears what is sent directly to
  // each and their networks place a source (see acceptsSource).
  otherIpv4?: IPv4Assignment[];
  ipv6?: IPv6Address; // link-local ipv6 fe80::/10
  globallyRoutableIpv6?: IPv6Address; // first routable ipv6 address
  uniqueLocalIpv6?: IPv6Address; // fc00::/7 (those are the fd ula addresses; fc prefix isn't really used, used for globally assigned ula)
}

/* What of an interface is compared to tell whether it changed: everything but its number and the count of its link's returns. A check has judged by those already whether
 * the interface was made again, and one that is read for the first time is no change. The record itself keeps both, as the next check judges by them. They are set to
 * undefined and not left out, since isDeepStrictEqual tells a record without a number from one whose number is undefined.
 */
function comparable(networkInterface: NetworkInterface): NetworkInterface {
  return { ...networkInterface, index: undefined, linkReturns: undefined };
}

/** An IPv4 network an interface is on, in the numbers a packet's source is compared by. */
interface IPv4Network {
  interfaceName: InterfaceName;
  loopback: boolean;
  netaddress: number;
  netmask: number;
}

function isOnNetwork(address: number, { netaddress, netmask }: IPv4Network): boolean {
  return (address & netmask) === netaddress;
}

/** The interface a link-local IPv6 source names as its zone (RFC 4007 section 11), which on Linux is by the interface's name. Any other address has none. */
function zoneOf(source: IPv6Address): InterfaceName | undefined {
  return source.split("%")[1];
}

/** Whether an entry of the interface option is the unspecified address, which no interface holds. Its canonical text tells, whatever its spelling and its zone. */
function isUnspecified(entry: InterfaceName | IPAddress): boolean {
  return [ "0.0.0.0", "::" ].includes(net.isIPv6(entry) ? canonicalizeIPv6(entry) : entry);
}

export interface NetworkUpdate {
  added?: NetworkInterface[];
  removed?: NetworkInterface[];
  changes?: InterfaceChange[];
}

export interface InterfaceChange {
  name: InterfaceName;

  /**
   * Set when the interface may not be the one that was there before, whatever its addresses say: the host made it again under its name, its link went and came
   * back, or the host slept and its link may have changed meanwhile. What was joined on it before is not to be relied on.
   */
  madeAgain?: true;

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
 * Whether a socket hears packets that are not its interface's, which is so on Linux: a multicast packet goes to every socket on the port, whichever interface
 * each joined the group on, and a direct one to the socket bound last. On macOS a socket hears the multicast packets of the interface it joined on and no other.
 * Which sockets the other platforms hand a packet to is not known here, so they are taken to do as macOS does.
 */
export function socketsHearOtherInterfaces(): boolean {
  return os.platform() === "linux";
}

/**
 * The zone that names an interface beside a link-local IPv6 address, as Node's calls on a socket take it: the interface's number on Windows, and its name on every
 * other platform. Windows takes a name for no interface at all, and the default one is then used.
 */
export function zoneNaming({ index, name }: NetworkInterface): string {
  return os.platform() === "win32" && index !== undefined ? String(index) : name;
}

/**
 * The NetworkManager maintains a representation of the network interfaces of the host system.
 * It periodically checks for updated network information.
 *
 * Which interfaces are tracked is decided at each check:
 * * On Linux every interface that `ip` lists, and elsewhere every interface that the table of neighbors names, which `arp` prints. Where the command fails, or
 *   none is known for the platform, they are assumed from the addresses the host reports.
 * * The loopback interface beside them.
 * * Where the interface option names interfaces, those take the place of that list, and the loopback stands beside them as well.
 * * An interface without an address ciao can use is left out, however it came to be listed.
 */
export class NetworkManager extends EventEmitter {

  private static readonly SPACE_PATTERN = /\s+/g;
  private static readonly NOTHING_FOUND_MESSAGE = "no interfaces found";

  private static readonly POLLING_TIME = 15 * 1000; // 15 seconds

  /* What the interface option restricts the manager to, in the order it was given: names, and each address for as long as no interface was found to hold it. It is a list
   * of the manager's own, as the names found are written into it and the consumer goes on using its array. Without a restriction there is no list.
   */
  private readonly restrictedInterfaces?: (InterfaceName | IPAddress)[];
  // The addresses the console was told of as held by no interface, which it is told of each once, however many reads find none.
  private readonly reportedAddresses: Set<IPAddress> = new Set();
  // Whether the IPv6 addresses of an interface are left out as it is read. Its number is read from them all the same.
  private readonly excludeIpv6: boolean;
  private readonly excludeIpv6Only: boolean;

  private currentInterfaces: Map<InterfaceName, NetworkInterface> = new Map();
  // Worked out from currentInterfaces whenever they change, and never for a packet, as acceptsSource reads them for every one the host hears.
  private ipv4Networks: IPv4Network[] = [];
  private initPromise?: Promise<void>;

  private currentTimer?: Timeout;
  // Raised when a check ran so late that this host or the process must have stood still, and lowered by the update that reports it. A check that fails leaves it up.
  private stoodStill = false;
  /**
   * Set by {@link shutdown}. A read of the interfaces can still be under way then, and finds here that nothing is to follow it: no update and no further check.
   */
  private closed = false;

  constructor(options?: NetworkManagerOptions) {
    super();

    if (options && options.interface) {
      let interfaces: (InterfaceName | IPAddress)[];

      if (typeof options.interface === "string") {
        interfaces = [options.interface];
      } else if (Array.isArray(options.interface)) {
        interfaces = options.interface;
      } else {
        throw new Error("Found invalid type for 'interfaces' NetworkManager option!");
      }

      // The unspecified address asks for every interface where nothing else is given, as an empty array does. Beside any other entry it is passed over, so a consumer
      // that names an interface is not served on every network for having named the unspecified address as well.
      const restrictedInterfaces = interfaces.filter(entry => {
        if (!isUnspecified(entry)) {
          return true;
        }

        console.log("CIAO: Interface was specified as ip (%s), though couldn't find a matching interface for the given address.", options.interface);
        return false;
      });

      if (restrictedInterfaces.length === 0) {
        console.log("CIAO: 'restrictedInterfaces' array was empty. Going to fallback to bind on all available interfaces.");
      } else {
        this.restrictedInterfaces = restrictedInterfaces;
      }
    }
    this.excludeIpv6 = !!(options && options.excludeIpv6);
    this.excludeIpv6Only = !!(options && options.excludeIpv6Only);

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
      this.readIPv4Networks();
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
   * Whether a packet that a socket of the interface heard belongs to that interface. Node tells neither the interface a packet arrived on nor the address it was
   * sent to, so on Linux, where a socket hears the packets of every interface (see {@link socketsHearOtherInterfaces}), the source decides.
   *
   * An IPv4 packet belongs to each interface with an address on a network that holds its source. A link-local IPv6 source names its interface as its zone. Nothing
   * places any other source: an IPv4 one that no network we know holds, or an IPv6 one without a zone. The socket that heard such a packet decides, as a link can
   * carry a network its interface is not on (RFC 6762 11), and only the loopback's never keeps one, because nothing but this host is on that link.
   *
   * Elsewhere the socket is taken to be right, as it is on macOS, and a device numbered in the network of another of our interfaces is still a neighbor on the link
   * it was heard on. There nothing places an IPv6 source, and only the loopback's network places an IPv4 one, which keeps the loopback and the links off this host
   * apart.
   *
   * @param name - The name of the interface.
   * @param source - The address the packet came from, as Node reports it.
   */
  public acceptsSource(name: InterfaceName, source: IPAddress): boolean {
    const hearsOthers = socketsHearOtherInterfaces();
    let placed = false;

    if (source.includes(":")) {
      if (!hearsOthers) {
        return true;
      }

      const zone = zoneOf(source);

      if (zone === name) {
        return true;
      }

      placed = zone !== undefined;
    } else {
      const address = ipv4ToNumber(source);

      for (const network of this.ipv4Networks) {
        if (isOnNetwork(address, network)) {
          if (network.interfaceName === name) {
            return true;
          }

          placed ||= hearsOthers || network.loopback;
        }
      }
    }

    return !placed && !this.currentInterfaces.get(name)?.loopback;
  }

  /** The interfaces a source is on: those with an address on a network that holds an IPv4 one, in the order the interfaces are known, or the one an IPv6 one names. */
  public interfacesHolding(source: IPAddress): InterfaceName[] {
    if (source.includes(":")) {
      const zone = zoneOf(source);

      return zone === undefined ? [] : [zone];
    }

    const address = ipv4ToNumber(source);

    return this.ipv4Networks.filter(network => isOnNetwork(address, network)).map(({ interfaceName }) => interfaceName);
  }

  private readIPv4Networks(): void {
    this.ipv4Networks = [];

    for (const networkInterface of this.currentInterfaces.values()) {
      const { loopback, name, otherIpv4 = [] } = networkInterface;

      for (const { ip4Netmask, ipv4Netaddress } of [ networkInterface, ...otherIpv4 ]) {
        if (ip4Netmask && ipv4Netaddress) {
          this.ipv4Networks.push({ interfaceName: name, loopback, netaddress: ipv4ToNumber(ipv4Netaddress), netmask: ipv4ToNumber(ip4Netmask) });
        }
      }
    }
  }

  private scheduleNextJob(): void {
    // The host counts its uptime in seconds.
    const due = os.uptime() + NetworkManager.POLLING_TIME / 1000;

    this.currentTimer = setTimeout(() => void this.checkForNewInterfaces(due), NetworkManager.POLLING_TIME);
    this.currentTimer.unref(); // this timer won't prevent shutdown
  }

  /* One check of the polling job. It runs from a timer, so nothing awaits it: a rejection would go unhandled, which ends the host process, and would leave
   * without scheduling the next check, so the interfaces were never read again. A check that fails is therefore logged and the next one scheduled as after
   * any other.
   *
   * A check that runs more than a whole interval after it was due says that this host slept, or that the process was held up as long. Either may have cost it its
   * place on the network, and RFC 6762 8 has a host that wakes probe and announce again, so the next update reports every interface as made again. The host's
   * uptime decides. It counts the time asleep, which on Linux the clock that timers run by does not, and it does not follow the time of day, which a host without a
   * battery for its clock sets ahead by hours once it has fetched the time. That says nothing of the network, and is no reason to announce again (RFC 6762 8.3).
   */
  private async checkForNewInterfaces(due: number): Promise<void> {
    this.stoodStill ||= os.uptime() - due > NetworkManager.POLLING_TIME / 1000;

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

    const { stoodStill } = this;
    this.stoodStill = false;

    for (const [name, networkInterface] of latestInterfaces) {
      const currentInterface = this.currentInterfaces.get(name);

      if (currentInterface) { // the interface could potentially have changed
        // A read can find no index for a while, as when the interface has no link-local address. The one known stays, so one made again meanwhile still shows by it.
        if (currentInterface.index !== undefined) {
          networkInterface.index ??= currentInterface.index;
        }
        if (currentInterface.linkReturns !== undefined) {
          networkInterface.linkReturns ??= currentInterface.linkReturns;
        }

        const madeAgain = stoodStill || currentInterface.mac !== networkInterface.mac
          || (currentInterface.index !== undefined && currentInterface.index !== networkInterface.index)
          // A count that moved tells of a link that went and came back since the last check. The interface may be on another network since, or another host may have
          // taken a name of ours, so it counts as a link change of RFC 6762 8. It is the count of the returns alone, as Linux can list an interface for up to a
          // second after its link went, and a probe sent there in that second would be dropped and read as sent.
          || (currentInterface.linkReturns !== undefined && currentInterface.linkReturns !== networkInterface.linkReturns);

        // The record is kept whether or not an update goes out, or the next check would have no number and no count to judge by.
        this.currentInterfaces.set(name, networkInterface);

        if (madeAgain || !isDeepStrictEqual(comparable(currentInterface), comparable(networkInterface))) {
          // A change of the other IPv4 addresses or of the IPv4 netmask has no field in the update, which then names the interface alone. Both are followed all the same.
          const change: InterfaceChange = {
            name: name,
          };

          if (madeAgain) {
            change.madeAgain = true;
          }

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
      this.readIPv4Networks();

      const addedString = added? added.map(iface => iface.name).join(","): "";
      const removedString = removed? removed.map(iface => iface.name).join(","): "";
      const changesString = changes? changes.map(iface => {
        let string = `{ name: ${iface.name} ${iface.madeAgain ? "(made again) " : ""}`;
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
      names = this.readRestrictedNames(this.restrictedInterfaces);
    } else {
      try {
        names = await NetworkManager.getNetworkInterfaceNames();
      } catch (error) {
        debug(`WARNING Detecting network interfaces for platform '${os.platform()}' failed. Trying to assume network interfaces! (${errorMessage(error)})`);
        // The platform's command can be missing, as `ip` or `arp` is in some containers.
        names = NetworkManager.assumeNetworkInterfaceNames();
      }
    }


    const interfaces: Map<InterfaceName, NetworkInterface> = new Map();
    const networkInterfaces = os.networkInterfaces();

    for (const name of names) {
      const infos = NetworkManager.addressesOf(name, names, networkInterfaces);
      if (infos.length === 0) {
        continue;
      }

      const index = NetworkManager.indexOf(name, infos);
      const otherIpv4: IPv4Assignment[] = [];
      let ipv4Info: NetworkInterfaceInfo | undefined = undefined;
      let ipv6Info: NetworkInterfaceInfo | undefined = undefined;
      let routableIpv6Info: NetworkInterfaceInfo | undefined = undefined;
      let uniqueLocalIpv6Info: NetworkInterfaceInfo | undefined = undefined;
      let internal = false;

      for (const info of infos) {
        if (info.internal) {
          internal = true;
        }

        if (info.family === "IPv4") {
          if (!ipv4Info) {
            ipv4Info = info;
          } else if (socketsHearOtherInterfaces()) {
            otherIpv4.push({ ipv4: info.address, ip4Netmask: info.netmask, ipv4Netaddress: getNetAddress(info.address, info.netmask) });
          }
        } else if (info.family === "IPv6") {
          if (this.excludeIpv6) {
            continue;
          }

          // The operating system's text is canonicalized once, here, so the unique-local test below and the interface map's fields read the RFC 5952 text
          // every AAAA record carries, and the service's own records and a received record compare as strings.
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
      }

      // An interface can be listed without an address ciao can use, as a virtual one that is down, or one whose only addresses `excludeIpv6` leaves out. It is no fault
      // of the read, which goes on with the others.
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

      if (index !== undefined) {
        networkInterface.index = index;
      }

      const linkReturns = NetworkManager.numberOf(name, "carrier_up_count");

      if (linkReturns !== undefined) {
        networkInterface.linkReturns = linkReturns;
      }

      if (ipv4Info) {
        networkInterface.ipv4 = ipv4Info.address;
        networkInterface.ip4Netmask = ipv4Info.netmask;
        networkInterface.ipv4Netaddress = getNetAddress(ipv4Info.address, ipv4Info.netmask);
      }

      if (otherIpv4.length > 0) {
        networkInterface.otherIpv4 = otherIpv4;
      }

      if (ipv6Info) {
        networkInterface.ipv6 = ipv6Info.address;
      }

      if (routableIpv6Info) {
        networkInterface.globallyRoutableIpv6 = routableIpv6Info.address;
      }

      if (uniqueLocalIpv6Info) {
        networkInterface.uniqueLocalIpv6 = uniqueLocalIpv6Info.address;
      }

      interfaces.set(name, networkInterface);
    }

    return interfaces;
  }

  /* The names a restriction allows, each once: those given and those found to hold an address that was given, in the order of the option, and the loopback, which is
   * served beside whatever is given.
   *
   * An address is looked up at each read until an interface holds it, in the spelling the consumer gives, as resolveInterface reads its zone and compares canonical
   * text. The name found takes its place in the list for good, so an address that moves later does not take the server with it. While every entry is an address that no
   * interface holds, the loopback stands alone. That is still a restriction, and never a reason to list every interface.
   */
  private readRestrictedNames(restricted: (InterfaceName | IPAddress)[]): InterfaceName[] {
    // A host whose loopback cannot be told fails the read here, before anything is said of an address.
    const loopback = NetworkManager.getLoopbackInterface();
    const names: Set<InterfaceName> = new Set();

    for (const [ index, entry ] of restricted.entries()) {
      const name = net.isIP(entry) ? NetworkManager.resolveInterface(entry) : entry;

      if (name === undefined) {
        this.reportUnheld(entry);
        continue;
      }

      restricted[index] = name;
      names.add(name);
    }

    names.add(loopback);
    return [...names];
  }

  private reportUnheld(address: IPAddress): void {
    if (this.reportedAddresses.has(address)) {
      return;
    }

    this.reportedAddresses.add(address);
    console.log(`CIAO: No network interface has the address ${address} yet. Nothing is advertised there until one does, and it is looked up again every `
      + `${NetworkManager.POLLING_TIME / 1000} seconds.`);
  }

  /* The addresses reported for an interface. On Linux an address can carry a label of its own, the interface's name with a colon and a word after it, and Node lists
   * it by the label. It is an address of the interface like any other, and comes after those listed by the interface's name. A label that is itself among the
   * names, because a consumer gave it or no command could list the interfaces, stays an interface of its own, so its address is not read twice.
   */
  private static addressesOf(name: InterfaceName, names: InterfaceName[], networkInterfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): NetworkInterfaceInfo[] {
    const labels = os.platform() === "linux" ? Object.keys(networkInterfaces).filter(label => label.startsWith(name + ":") && !names.includes(label)) : [];

    return [ name, ...labels ].flatMap(listed => networkInterfaces[listed] ?? []);
  }

  // A number that Linux gives of an interface in a file of its own. There is none elsewhere, nor where the file cannot be read: the interface can have gone since
  // its addresses were read, and a container can be without the file.
  private static numberOf(name: InterfaceName, file: "carrier_up_count" | "ifindex"): number | undefined {
    if (os.platform() !== "linux") {
      return undefined;
    }

    try {
      return Number(fs.readFileSync("/sys/class/net/" + name + "/" + file, "utf8"));
    } catch (error) {
      return undefined;
    }
  }

  /* The number the host knows an interface by. Linux gives it for every interface, in a file. Elsewhere, and where that file cannot be read, it is the scope id of a
   * link-local IPv6 address, the one kind of address that has any. It says which interface this is and not what is published, so it is read where IPv6 is excluded too.
   */
  private static indexOf(name: InterfaceName, infos: NetworkInterfaceInfo[]): number | undefined {
    const index = NetworkManager.numberOf(name, "ifindex");

    if (index !== undefined) {
      return index;
    }

    for (const info of infos) {
      if (info.family === "IPv6" && info.scopeid) {
        return info.scopeid;
      }
    }

    return undefined;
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

    // The loopback goes ahead of the others, and no platform's command is relied on to list it.
    if (!names.includes(loopback)) {
      names.unshift(loopback);
    }

    return names;
  }

  private static assumeNetworkInterfaceNames(): InterfaceName[] {
    // The interfaces of a host whose platform does not tell them: the loopback, and every interface with an IPv4 address or an IPv6 one beyond the link. An interface
    // with a link-local IPv6 address alone stays out, as a host gives itself one wherever a link is up, so it says nothing of a network there.
    const names: InterfaceName[] = [];
    Object.entries(os.networkInterfaces()).forEach(([name, infos]) => {
      for (const info of infos ?? []) {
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
    // The interfaces are read from the table of neighbors and not from the routes: a network without a way to the internet has no default route to find its interface by.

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

          // parts[1] is "<name>:", so the trailing colon goes. A VLAN, macvlan or veth interface is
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
        // The interfaces the host has. A line that names none of them is no entry: the table of SunOS opens with headings, whose words stand where an entry has its
        // interface, and taken for names they would keep a table without an entry from reading as one that lists nothing.
        const held = os.networkInterfaces();
        const names: InterfaceName[] = [];

        for (let i = 1; i < lines.length - 1; i++) {
          const interfaceName = lines[i].trim().split(NetworkManager.SPACE_PATTERN)[interfaceArrayOffset];
          if (!interfaceName || !held[interfaceName]) {
            debug(`${os.platform()}: Line ${i} names no interface of the host: '${lines[i]}'`);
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
