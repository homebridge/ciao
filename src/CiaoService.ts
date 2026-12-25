/* eslint-disable @typescript-eslint/no-unsafe-declaration-merging */
import assert from "assert";
import createDebug from "debug";
import { EventEmitter } from "events";
import net from "net";
import { RType } from "./coder/dns-constants.ts";
import { AAAARecord } from "./coder/records/AAAARecord.ts";
import { ARecord } from "./coder/records/ARecord.ts";
import { NSECRecord } from "./coder/records/NSECRecord.ts";
import { PTRRecord } from "./coder/records/PTRRecord.ts";
import { SRVRecord } from "./coder/records/SRVRecord.ts";
import { TXTRecord } from "./coder/records/TXTRecord.ts";
import { ResourceRecord } from "./coder/ResourceRecord.ts";
import { SERVICE_TYPE_ENUMERATION_NAME } from "./dns-sd.ts";
import { Protocol } from "./Protocol.ts";
import type { InterfaceAddress, NetworkChange } from "./MDNSServer.ts";
import type { InterfaceName, IPAddress } from "./NetworkManager.ts";
import { NetworkManager } from "./NetworkManager.ts";
import type { Announcer } from "./responder/Announcer.ts";
import { ServiceState } from "./ServiceState.ts";
import { dnsLowerCase } from "./util/dns-equal.ts";
import { escapeLabel, splitLabels, splitRelativeName, wireLength } from "./util/dns-labels.ts";
import { errorStack } from "./util/errors.ts";
import * as domainFormatter from "./util/domain-formatter.ts";
import { formatReverseAddressPTRName } from "./util/domain-formatter.ts";

// The state is part of the service's model, so it is exported on beside the class that carries it.
export { ServiceState };

const debug = createDebug("ciao:CiaoService");

/* The most octets the data of a TXT record may take, each entry counted with the octet that holds its length. A larger record would reach no Apple host, as
 * Apple's mDNSResponder reads no more than 8192 octets of record data.
 *
 * It also leaves the record room in a packet of its own. RFC 6762 17 holds a packet to 9000 octets with its headers, 48 of them over IPv6, which leaves 8952 for
 * the message. With its name at 255 octets the record takes 277 beside its data, 12 for the message header, 255 for the name and 10 for its other fields, which
 * would allow 8675.
 */
const MAX_TXT_OCTETS = 8192;

// A service name numbered like "My Service (2)", and a hostname's last own label, raw, numbered like "My-Computer-(2)".
const numberedServiceNamePattern = /^(.*) \((\d+)\)$/;
const numberedHostnameLabelPattern = /^(.*)-\((\d+)\)$/;

/* The label a rename numbers: the raw base cut to its longest prefix that leaves room for the suffix within the octets the label may take, and the suffix
 * after it, the base read raw because a label in presentation form would be measured by its escapes too. The cut steps by grapheme cluster, the character
 * a reader sees, so a flag, a letter with its combining accent or an emoji sequence is kept or dropped whole. A runtime without Intl.Segmenter, such as a
 * Node built without Intl, steps by code point instead, as for...of iterates, which never splits a surrogate pair. When the first cluster alone is wider
 * than the room, no part of the base fits and the label is the suffix alone. When the suffix alone passes the octets no prefix fits, and the rename is
 * refused with the sentence naming what it renames.
 */
function numberedLabel(base: string, suffix: string, octets: number, renamed: string): string {
  let room = octets - Buffer.byteLength(suffix);

  if (room < 0) {
    throw new Error(renamed + " has no prefix that fits with the number '" + suffix + "' in the " + octets + " octets its label may take, within the 63 " +
      "a DNS label and the 255 a DNS name may hold.");
  }

  if (Buffer.byteLength(base) <= room) {
    return base + suffix;
  }

  // A segmenter is built on each call, as a cut runs only on a conflict rename, so no module state holds one and the guard reads the runtime as it stands.
  const characters: Iterable<string> = (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function")?
    Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(base), segment => segment.segment): base;
  let prefix = "";

  for (const character of characters) {
    room -= Buffer.byteLength(character);

    if (room < 0) {
      break;
    }

    prefix += character;
  }

  return prefix + suffix;
}

/**
 * This enum defines some commonly used service types.
 * This is also referred to as service name (as of RFC 6763).
 * A service name must not be longer than 15 characters (RFC 6763 7.2).
 *
 * @enum
 */
export const ServiceType = {
  // noinspection JSUnusedGlobalSymbols
  AIRDROP: "airdrop",
  AIRPLAY: "airplay",
  AIRPORT: "airport",
  COMPANION_LINK: "companion-link",
  DACP: "dacp", // digital audio control protocol (iTunes)
  HAP: "hap", // used by HomeKit accessories
  HOMEKIT: "homekit", // used by home hubs
  HTTP: "http",
  HTTP_ALT: "http-alt", // http alternate
  IPP: "ipp", // internet printing protocol
  IPPS: "ipps", // internet printing protocol over https
  RAOP: "raop", // remote audio output protocol
  scanner: "scanner", // bonjour scanning
  TOUCH_ABLE: "touch-able", // iPhone and iPod touch remote controllable
  DNS_SD: "dns-sd",
  PRINTER: "printer",
} as const;

export type ServiceType = typeof ServiceType[keyof typeof ServiceType];

/**
 * Service options supplied when creating a new ciao service.
 */
export interface ServiceOptions {
  /**
   * Instance name of the service
   */
  name: string;
  /**
   * Type of the service.
   */
  type: ServiceType | string;
  /**
   * Optional array of subtypes of the service.
   * Refer to {@link ServiceType} for some known examples.
   */
  subtypes?: (ServiceType | string)[];
  /**
   * Port of the service.
   * If not supplied it must be set later via {@link CiaoService.updatePort} BEFORE advertising the service.
   */
  port?: number;

  /**
   * The protocol the service uses. Default is TCP.
   */
  protocol?: Protocol;
  /**
   * Defines a hostname under which the service can be reached.
   * The specified hostname must not include the TLD. It is a domain name in DNS presentation form, so a dot separates labels and a backslash escapes the
   * character after it, and each space in it becomes a dash.
   * If undefined, the hostname is derived from the service name as one label, in which each space and each dot becomes a dash.
   * Creating the service throws when a label of the hostname, the domain's among them, is empty or takes more than 63 octets, or when the hostname with
   * its domain takes more than 255 octets on the wire.
   */
  hostname?: string;
  /**
   * If defined, a txt record will be published with the given service.
   * Creating the service throws when an entry, written as `key=value`, takes more than 255 octets, or when all entries together, each counted with one octet
   * more, take over 8192. RFC 6763 6.2 advises to stay under 1300, which keeps the record within one Ethernet packet.
   */
  txt?: ServiceTxt;

  /**
   * Adds ability to set custom domain. Will default to "local".
   * The domain will also be automatically appended to the hostname.
   * Creating the service throws when a label of the domain is empty or takes more than 63 octets, with an error naming the hostname it is appended to, or
   * when the domain carries the service's full name past 255 octets on the wire, with an error naming that name.
   */
  domain?: string;

  /**
   * If defined it restricts the service to be advertised on the specified
   * ip addresses or interface names.
   *
   * If an interface name is specified, ANY address on that given interface will be advertised
   * (if an IP address of the given interface is also given in the array, it will be overridden).
   * If an IP address is specified, the service will only be advertised for the given addresses.
   *
   * Interface names and addresses can be mixed in the array.
   * If an ip address is given, the ip address must be valid at the time of service creation.
   *
   * If the service is set to advertise on a given interface, though the MDNSServer is
   * configured to ignore this interface, the service won't be advertised on the interface.
   */
  restrictedAddresses?: (InterfaceName | IPAddress)[];
  /**
   * The service won't advertise ipv6 address records.
   * This can be used to simulate binding on 0.0.0.0.
   * May be combined with {@link restrictedAddresses}.
   */
  disabledIpv6?: boolean;
}

/**
 * A service txt consist of multiple key=value pairs,
 * which get advertised on the network.
 * A Buffer value is advertised byte for byte, and any other value as its text, so `true` is advertised as "true" and `5` as "5".
 * A key whose value is `undefined` or `null` is left out.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ServiceTxt = Record<string, any>;

/**
 * @private
 */
export interface ServiceRecords {
  ptr: PTRRecord; // this is the main type ptr record
  subtypePTRs?: PTRRecord[];
  metaQueryPtr: PTRRecord; // pointer for the "_services._dns-sd._udp.local" meta query

  srv: SRVRecord;
  txt: TXTRecord;
  serviceNSEC: NSECRecord;

  a: Record<InterfaceName, ARecord>;
  aaaa: Record<InterfaceName, AAAARecord>; // link-local
  aaaaR: Record<InterfaceName, AAAARecord>; // routable AAAA
  aaaaULA: Record<InterfaceName, AAAARecord>; // unique local address
  reverseAddressPTRs: Record<IPAddress, PTRRecord>; // indexed by address
}

/**
 * Events thrown by a CiaoService
 *
 * @enum
 */
export const ServiceEvent = {
  /**
   * Event is called when the Prober identifies that the name for the service is already used
   * and thus resolve the name conflict by adjusting the name (e.g. adding ' (2)' to the name).
   * A name the number would carry past the 63 octets of a DNS label, or past the 255 of a DNS name with
   * the rest of the service's name, is shortened first, on a character boundary, so the new name can be shorter than the old one.
   * This change must be persisted and thus a listener must hook up to this event
   * in order for the name to be persisted.
   */
  NAME_CHANGED: "name-change",
  /**
   * Event is called when the Prober identifies that the hostname for the service is already used
   * and thus resolve the name conflict by adjusting the hostname (e.g. adding '-(2)' to its last label, ahead of the domain).
   * That label is shortened first, as the name is, when the number would carry it past the 63 octets of a DNS label or the
   * hostname past the 255 of a DNS name. The event reports the hostname without the domain.
   * The name change must be persisted. As the hostname is an optional parameter, it is derived
   * from the service name if not supplied.
   * If you supply a custom hostname (not automatically derived from the service name) you must
   * hook up a listener to this event in order for the hostname to be persisted.
   */
  HOSTNAME_CHANGED: "hostname-change",
} as const;

export type ServiceEvent = typeof ServiceEvent[keyof typeof ServiceEvent];

/**
 * Events thrown by a CiaoService, internal use only!
 * @private
 */
export const InternalServiceEvent = {
  PUBLISH: "publish",
  UNPUBLISH: "unpublish",
  REPUBLISH: "republish",
  RECORD_UPDATE: "records-update",
} as const;

export type InternalServiceEvent = typeof InternalServiceEvent[keyof typeof InternalServiceEvent];

/**
 * @private
 */
export type PublishCallback = (error?: Error) => void;
/**
 * @private
 */
export type UnpublishCallback = (error?: Error) => void;
/**
 * @private
 */
export type RecordsUpdateCallback = (error?: Error | null) => void;

export declare interface CiaoService {

  on(event: "name-change", listener: (name: string) => void): this;
  on(event: "hostname-change", listener: (hostname: string) => void): this;

  /**
   * @private
   */
  on(event: typeof InternalServiceEvent.PUBLISH, listener: (callback: PublishCallback) => void): this;
  /**
   * @private
   */
  on(event: typeof InternalServiceEvent.UNPUBLISH, listener: (callback: UnpublishCallback) => void): this;
  /**
   * @private
   */
  on(event: typeof InternalServiceEvent.REPUBLISH, listener: (callback: PublishCallback) => void): this;
  /**
   * @private
   */
  on(event: typeof InternalServiceEvent.RECORD_UPDATE, listener: () => void): this;

  /**
   * @private
   */
  emit(event: typeof ServiceEvent.NAME_CHANGED, name: string): boolean;
  /**
   * @private
   */
  emit(event: typeof ServiceEvent.HOSTNAME_CHANGED, hostname: string): boolean;

  /**
   * @private
   */
  emit(event: typeof InternalServiceEvent.PUBLISH, callback: PublishCallback): boolean;
  /**
   * @private
   */
  emit(event: typeof InternalServiceEvent.UNPUBLISH, callback: UnpublishCallback): boolean;
  /**
   * @private
   */
  emit(event: typeof InternalServiceEvent.REPUBLISH, callback?: PublishCallback): boolean;
  /**
   * @private
   */
  emit(event: typeof InternalServiceEvent.RECORD_UPDATE): boolean;

}

/**
 * The CiaoService class represents a service which can be advertised on the network.
 *
 * A service is identified by its fully qualified domain name (FQDN), which consist of
 * the service name, the service type, the protocol and the service domain (.local by default).
 *
 * The service defines a hostname and a port where the advertised service can be reached.
 *
 * Additionally, a TXT record can be published, which can contain information (in form of key-value pairs),
 * which might be useful to a querier.
 *
 * A CiaoService class is always bound to a {@link Responder} and can be created using the
 * {@link Responder.createService} method in the Responder class.
 * Once the instance is created, {@link advertise} can be called to announce the service on the network.
 */
export class CiaoService extends EventEmitter {

  private readonly networkManager: NetworkManager;

  private name: string;
  private readonly type: ServiceType | string;
  private readonly subTypes?: string[];
  private readonly protocol: Protocol;
  private readonly serviceDomain: string; // remember: can't be named "domain" => conflicts with EventEmitter

  private fqdn: string; // fully qualified domain name
  private loweredFqdn: string;
  private readonly typePTR: string;
  private readonly loweredTypePTR: string;
  private readonly subTypePTRs?: string[];

  private hostname: string; // formatted hostname
  private loweredHostname: string;
  private port?: number;

  private readonly restrictedAddresses?: Map<InterfaceName, IPAddress[]>;
  private readonly disableIpv6?: boolean;

  private txt: Buffer[];
  /**
   * Whether the TXT set is still owed an announcing step (RFC 6762 8.4). A change of the set raises it, a silent one included. The {@link Announcer} lowers it with
   * each packet of a step that carries the set, until one of them has reached a network, and the {@link Responder} raises it again when the step of an update fails.
   * @private
   */
  txtUnannounced = true;
  /**
   * Whether an address the service published went since every record was last announced, so other hosts may still hold it (RFC 6762 8.4). The service raises it at
   * the change that takes the address. The {@link Announcer} lowers it with each packet of a step that carries every record, until one of them has reached a network,
   * and the {@link Responder} raises it again when such a step fails.
   * @private
   */
  addressesUnannounced = false;
  /**
   * When the {@link Announcer} last sent a packet that announced records of the service, an update's among them, so that it can keep the second between two such packets
   * (RFC 6762 6) where the {@link Responder} asks for it. A goodbye does not count. Other hosts keep a withdrawn record for one more second (RFC 6762 10.1), and an
   * announcement that waited as long after the goodbye would come as they let go of it.
   * @private
   */
  lastAnnouncedAt = -Infinity;

  /**
   * this field is entirely controlled by the Responder class
   * @private use by the Responder to set the current service state
   */
  serviceState: ServiceState = ServiceState.UNANNOUNCED;
  /**
   * If service is in state {@link ServiceState.ANNOUNCING} the {@link Announcer} responsible for the
   * service will be linked here. This is need to cancel announcing when for example the service
   * should be terminated, and we still aren't fully announced yet.
   * @private is controlled by the {@link Responder} instance
   */
  currentAnnouncer?: Announcer;
  private serviceRecords?: ServiceRecords;
  /**
   * Counts how often {@link serviceRecords} was built, so equal readings mean the records are the same ones.
   */
  private recordsGeneration = 0;

  private destroyed = false;
  private destroyPromise?: Promise<void>;
  /**
   * Whether the service is meant to be on the network: set by {@link advertise}, and cleared only by {@link end} and {@link destroy}. A queued
   * advertisement reads it at its turn and is dropped once it is cleared, while the retry after a failed probe and every republish, which re-enter the
   * Responder without passing through {@link advertise}, find it still set.
   */
  private advertisementIntent = false;
  /**
   * Whether the listeners are still to be told of a rename after a conflict. {@link incrementName} raises it and {@link informAboutNameUpdates} lowers it. It is kept
   * here and not by the Prober that renamed the service, as a probe that fails after the rename is tried again by another one.
   */
  private renameUntold = false;

  /**
   * Constructs a new service. Please use {@link Responder.createService} to create new service.
   * When calling the constructor a callee must listen to certain events in order to provide
   * correct functionality.
   * @private used by the Responder instance to create a new service
   */
  constructor(networkManager: NetworkManager, options: ServiceOptions) {
    super();
    assert(networkManager, "networkManager is required");
    assert(options, "parameters options is required");
    assert(options.name, "service options parameter 'name' is required");
    assert(options.type, "service options parameter 'type' is required");
    assert(options.type.length <= domainFormatter.MAX_SERVICE_TYPE_LENGTH,
      "service options parameter 'type' must not be longer than " + domainFormatter.MAX_SERVICE_TYPE_LENGTH + " characters");

    this.networkManager = networkManager;

    this.name = options.name;
    this.type = options.type;
    this.subTypes = options.subtypes;
    this.protocol = options.protocol || Protocol.TCP;
    /* The domain is held in the spelling the label coder decodes, each label split and escaped again, so the FQDN, the type PTR and the hostname built from
     * it are the names a received packet carries. It splits as a name without its root label, so a backslash ending it quotes nothing and is dropped, and a
     * last label ending in an escaped dot stays one label.
     */
    const domainLabels = splitRelativeName(options.domain || "local");

    // A domain written absolute, "local." for "local", ends with the root label every name built from it appends anyway, so that one label is dropped. It is
    // dropped only when the label before it is not empty, so "." keeps its empty label and every refusal names each label written, as the refusal of "local.."
    // does. A domain empty once its trailing backslash is dropped, "\" alone, is the empty name, and the service is refused for that empty label.
    if (domainLabels[domainLabels.length - 1] === "" && domainLabels[domainLabels.length - 2] !== "") {
      domainLabels.pop();
    }

    this.serviceDomain = domainLabels.map(escapeLabel).join(".");

    this.fqdn = this.formatFQDN();
    this.loweredFqdn = dnsLowerCase(this.fqdn);

    this.typePTR = domainFormatter.stringify({ // something like '_hap._tcp.local'
      type: this.type,
      protocol: this.protocol,
      domain: this.serviceDomain,
    });
    this.loweredTypePTR = dnsLowerCase(this.typePTR);

    if (this.subTypes) {
      this.subTypePTRs = this.subTypes.map(subtype => domainFormatter.stringify({
        subtype: subtype,
        type: this.type,
        protocol: this.protocol,
        domain: this.serviceDomain,
      })).map(dnsLowerCase);
    }

    /* A derived hostname is one DNS label, so a dot in the service name becomes a dash one for one, as a space does, and the label escape keeps a backslash
     * literal through the escape-aware split. A space becomes a dash in the hostname's own part alone, explicit or derived, split from the domain as
     * removeTLD splits it, so a domain holding a space is spelled as the FQDN spells it.
     */
    const hostname = domainFormatter.formatHostname(options.hostname || escapeLabel(this.name.replace(/\./g, "-")), this.serviceDomain);
    const ownPart = domainFormatter.removeTLD(hostname, this.serviceDomain);

    this.hostname = ownPart.replace(/ /g, "-") + hostname.slice(ownPart.length);
    this.loweredHostname = dnsLowerCase(this.hostname);

    this.port = options.port;

    if (options.restrictedAddresses) {
      assert(options.restrictedAddresses.length, "The service property 'restrictedAddresses' cannot be an empty array!");
      this.restrictedAddresses = new Map();

      for (const entry of options.restrictedAddresses) {
        if (net.isIP(entry)) {
          // An IPv6 entry is canonicalized, which cuts its zone, and that text is what the unspecified-address check and the stored list use, so it matches
          // the interface map's canonical text. The interface resolution takes the consumer's spelling, whose zone names the interface it selects, and an
          // error message keeps that spelling too.
          const address = net.isIPv6(entry)? domainFormatter.canonicalizeIPv6(entry): entry;

          if (address === "0.0.0.0" || address === "::") {
            throw new Error(`[${this.fqdn}] Unspecified ip address (${entry}) cannot be used to restrict on to!`);
          }

          const interfaceName = NetworkManager.resolveInterface(entry);
          if (!interfaceName) {
            throw new Error(`[${this.fqdn}] Could not restrict service to address ${entry} as we could not resolve it to an interface name!`);
          }

          const current = this.restrictedAddresses.get(interfaceName);
          if (current) {
            // empty interface signals "catch all" was already configured for this
            if (current.length && !current.includes(address)) {
              current.push(address);
            }
          } else {
            this.restrictedAddresses.set(interfaceName, [address]);
          }
        } else {
          this.restrictedAddresses.set(entry, []); // empty array signals "use all addresses for interface"
        }
      }
    }
    this.disableIpv6 = options.disabledIpv6;

    this.txt = options.txt? CiaoService.txtBuffersFromRecord(options.txt): [];

    /* The call aligns the numbers a persisted name and hostname carry, and it rebuilds the hostname's own labels, each split and escaped again. The hostname
     * reaches it already spelled from its labels the way the label coder decodes it, as formatHostname builds it, so the rebuild keeps that spelling and the
     * hostname the service holds is the one a received packet carries.
     */
    this.incrementName(true);
  }

  /**
   * This method start the advertising process of the service:
   *  - The service name (and hostname) will be probed unique on all interfaces (as defined in RFC 6762 8.1).
   *  - Once probed unique the service will be announced (as defined in RFC 6762 8.3).
   *
   *  The returned promise resolves once the service was probed unique and its announcement has started. A probe that left this host on no interface is tried
   *  again every two seconds, and the promise of a single call stays pending until one gets through, for as long as that takes when the interfaces the service is
   *  restricted to are not there. The loopback counts where there is no other interface to send on. The promise also resolves, without announcing, when the
   *  advertisement is withdrawn first: by {@link end}, by {@link destroy} or by the shutdown of the Responder. A second call while the service is still probing
   *  resolves once that probing, and any advertisement queued behind it, has settled. The promise rejects when the service is already announced.
   */
  public advertise(): Promise<void> {
    assert(!this.destroyed, "Cannot publish destroyed service!");
    assert(this.port, "Service port must be defined before advertising the service on the network!");

    if (this.listeners(ServiceEvent.NAME_CHANGED).length === 0) {
      debug("[%s] WARN: No listeners found for a potential name change on the 'name-change' event!", this.name);
    }

    this.advertisementIntent = true;
    return new Promise((resolve, reject) => {
      this.emit(InternalServiceEvent.PUBLISH, error => error? reject(error): resolve());
    });
  }

  /**
   * This method will remove the advertisement for the service on all connected network interfaces.
   * If the service is still in the Probing state, probing will simply be cancelled. An advertisement still waiting for its turn to probe,
   * or for a retry, is dropped, and its {@link advertise} promise resolves without announcing.
   * A goodbye is sent when records of the service are out on the network under the name it carries, even while the service is being probed or advertised again.
   * No goodbye is sent for a name the service has lost to another holder, or has changed since its records went out. A call made while the goodbye is being
   * sent waits for that one.
   *
   * @returns Promise will resolve once the last goodbye packet was sent out, or failed to send, and at once when there is no goodbye to send
   */
  public end(): Promise<void> {
    assert(!this.destroyed, "Cannot end destroyed service!");
    this.advertisementIntent = false;

    // The Responder is asked in every state, as it alone knows whether records of the service are out: a service waiting to be advertised again is
    // UNANNOUNCED, and other hosts still hold the records of its last announcement.
    return new Promise((resolve, reject) => {
      this.emit(InternalServiceEvent.UNPUBLISH, error => error? reject(error): resolve());
    });
  }

  /**
   * This method must be called if you want to free the memory used by this service.
   * The service instance is not usable anymore after this call.
   *
   * If the service is still announced, the service will first be removed
   * from the network by calling {@link end}.
   *
   * A call on a service that is destroyed, or is being destroyed, changes nothing and returns the Promise of the call that destroyed it.
   *
   * @returns Promise will resolve once the service was removed from the network and freed. It rejects, with the service still usable, when {@link end} does.
   */
  public destroy(): Promise<void> {
    return this.destroyPromise ??= this.endAndFree();
  }

  private async endAndFree(): Promise<void> {
    const endPromise = this.end();
    this.destroyed = true;

    try {
      await endPromise;
    } catch (error) {
      this.destroyed = false;
      this.destroyPromise = undefined;
      throw error;
    }

    this.removeAllListeners();
  }

  /**
   * Whether {@link destroy} freed the service, or is freeing it. A service whose destroy() failed is usable again and reads as not destroyed.
   * @private
   */
  public isDestroyed(): boolean {
    return this.destroyed;
  }

  /**
   * Internal lifecycle query used by {@link Responder} to drop an advertisement that was withdrawn while it waited for its turn to probe.
   * @private
   */
  public hasAdvertisementIntent(): boolean {
    return this.advertisementIntent;
  }

  /**
   * Whether the service is announced, one whose records are just being announced again included. An advertise() of such a service has nothing to start.
   * @private
   */
  public isAnnounced(): boolean {
    return this.serviceState === ServiceState.ANNOUNCED || !!this.currentAnnouncer?.leavesServiceAnnounced();
  }

  /**
   * How often the records of the service were built, which {@link Responder} compares to tell whether an answer it holds back may have gone stale. It only
   * ever grows, and it stands above zero for a service whose records exist.
   * @private
   */
  public getRecordsGeneration(): number {
    return this.recordsGeneration;
  }

  /**
   * @returns The fully qualified domain name of the service, used to identify the service. It is in DNS presentation form: a dot or a backslash inside the
   *   service name is escaped with a backslash, so the service named "Mr. Coffee" is "Mr\. Coffee._hap._tcp.local.".
   */
  public getFQDN(): string {
    return this.fqdn;
  }

  /**
   * @returns The service type pointer.
   */
  public getTypePTR(): string {
    return this.typePTR;
  }

  /**
   * @returns Array of subtype pointers (undefined if no subtypes are specified).
   */
  public getLowerCasedSubtypePTRs(): string[] | undefined {
    return this.subTypePTRs;
  }

  /**
   * @returns The current hostname of the service.
   */
  public getHostname(): string {
    return this.hostname;
  }

  /**
   * @returns The port the service is advertising for.
   * {@code -1} is returned when the port is not yet set.
   */
  public getPort(): number {
    return this.port || -1;
  }

  /**
   * @returns The current TXT of the service represented as Buffer array.
   * @private There is not need for this to be public API
   */
  public getTXT(): Buffer[] {
    return this.txt;
  }

  /**
   * @private used for internal comparison {@link dnsLowerCase}
   */
  public getLowerCasedFQDN(): string {
    return this.loweredFqdn;
  }

  /**
   * @private used for internal comparison {@link dnsLowerCase}
   */
  public getLowerCasedTypePTR(): string {
    return this.loweredTypePTR;
  }

  /**
   * @private used for internal comparison {@link dnsLowerCase}
   */
  public getLowerCasedHostname(): string {
    return this.loweredHostname;
  }

  /**
   * Sets or updates the txt of the service.
   * The service answers with the updated record from this call on. On an announced service the record is also announced, as RFC 6762 8.4 directs, as many times
   * as a first announcement. Calls made in quick succession are announced once, with the last of their records. A call that changes nothing announces nothing,
   * unless an earlier change is still unannounced.
   * The call throws, with the service unchanged, when an entry, written as `key=value`, takes more than 255 octets, or when all entries together, each counted
   * with one octet more, take over 8192. RFC 6763 6.2 advises to stay under 1300, which keeps the record within one Ethernet packet.
   *
   * @param {ServiceTxt} txt - The updated txt record.
   * @param {boolean} silent - If set to true no announcement is sent for the updated record, though one that is due or under way for an earlier call carries it
   * too. The next call without it announces the record it leaves.
   */
  public updateTxt(txt: ServiceTxt, silent: boolean = false): void {
    assert(!this.destroyed, "Cannot update destroyed service!");
    assert(txt, "txt cannot be undefined");

    const updated = CiaoService.txtBuffersFromRecord(txt);
    const recordsInUse = this.recordsInUse();

    if (!new TXTRecord(this.fqdn, updated).dataEquals(new TXTRecord(this.fqdn, this.txt))) {
      debug("[%s] Updating txt record%s...", this.name, silent? " silently": "");
      this.txt = updated;
      this.txtUnannounced = true;

      if (recordsInUse) {
        this.rebuildServiceRecords();
      }
    }

    // The Responder decides when the set is announced. A set held back by an earlier silent call is announced here too, though this call changed nothing.
    if (recordsInUse && this.txtUnannounced && !silent) {
      this.emit(InternalServiceEvent.RECORD_UPDATE);
    }
  }

  /**
   * Sets or updates the port of the service.
   * A new port number can only be set when the service is still UNANNOUNCED.
   * Otherwise, an assertion error will be thrown.
   *
   * @param {number} port - The new port number.
   */
  public updatePort(port: number): void {
    assert(this.serviceState === ServiceState.UNANNOUNCED, "Port number cannot be changed when service is already advertised!");
    this.port = port;
  }

  /**
   * This method updates the name of the service.
   * @param name - The new service name.
   * @private Currently not public API and only used for bonjour conformance testing.
   */
  public updateName(name: string): Promise<void> {
    if (this.serviceState === ServiceState.UNANNOUNCED) {
      this.name = name;
      this.fqdn = this.formatFQDN();
      this.loweredFqdn = dnsLowerCase(this.fqdn);
      return Promise.resolve();
    } else {
      return this.end() // send goodbye packets for the current name
        .then(() => {
          this.name = name;
          this.fqdn = this.formatFQDN();
          this.loweredFqdn = dnsLowerCase(this.fqdn);

          // service records are going to be rebuilt on the 'advertise' step
          return this.advertise();
        });
    }
  }

  private static txtBuffersFromRecord(txt: ServiceTxt): Buffer[] {
    const result: Buffer[] = [];

    Object.entries(txt).forEach(([key, value]) => {
      // A key without a value is left out, where the text "undefined" or "null" would be advertised as its value.
      if (value === undefined || value === null) {
        return;
      }

      // A TXT value is opaque binary data (RFC 6763 6.5), so a Buffer goes out byte for byte, where turning it into text would rewrite every byte
      // sequence that is not UTF-8. Any other value goes out as its text.
      const entry = Buffer.isBuffer(value)? Buffer.concat([ Buffer.from(key + "="), value ]): Buffer.from(key + "=" + value);

      // The length of a TXT entry is written in one octet (RFC 6763 6.1), and an entry past it could not be encoded: the packet build would throw later, out
      // of a timer, so it is refused here, where the caller can catch it.
      assert(entry.length <= 255, "The txt entry '" + key + "' takes " + entry.length + " octets as 'key=value', more than the 255 a TXT entry may hold.");
      result.push(entry);
    });

    const octets = result.reduce((sum, entry) => sum + 1 + entry.length, 0);

    // Refused here too, where the caller can catch it: a larger set could go out and reach no Apple host, and nothing would tell the caller.
    assert(octets <= MAX_TXT_OCTETS, "The txt takes " + octets + " octets, more than the " + MAX_TXT_OCTETS + " a TXT record may take to reach every host.");

    return result;
  }

  /**
   * Builds the records anew for the interfaces as they are now, and asks for no more than the change calls for.
   *
   * An interface the service is advertised on, or an address it publishes, that is new has it published again. Whether its name is still its own there is not
   * known, so it is probed (RFC 6762 8), and on every interface, which keeps it the same name on all of them. An address it published that went is told of by
   * announcing the records without it, with no probe, as the name was its own all along (RFC 6762 8.4). Anything else is no concern of other hosts, an interface
   * that went among it, as nothing can be sent there.
   *
   * @param change - What the sockets of the server stand for now that they did not before.
   * @private called by the {@link Responder} for a service that is announced, announcing or being probed
   */
  handleNetworkInterfaceUpdate(change: NetworkChange): void {
    assert(!this.destroyed, "Cannot update network of destroyed service!");

    this.rebuildServiceRecords();

    const { appeared, gained, lost } = change;
    const publishes = ({ address, interfaceName }: InterfaceAddress): boolean => this.publishes(interfaceName, address);

    if (appeared.some(name => this.advertisesOnInterface(name)) || gained.some(publishes)) {
      this.emit(InternalServiceEvent.REPUBLISH, error => {
        if (error) {
          // The Responder retries a failed advertisement itself and hands a republish no error. Should one ever arrive it is reported here, and what
          // to do about it is left to the application: a library does not end the process it runs in.
          console.warn(`CIAO: [${this.fqdn}] Failed to re-announce the service after a network change: ${error.stack ?? error}`);
        }
      });
    } else if (this.recordsInUse() && lost.some(address => publishes(address) && this.advertisesOnInterface(address.interfaceName))) {
      // On an interface where the service holds no address any more it is no longer advertised, so there nothing is left to announce.
      this.addressesUnannounced = true;
      this.emit(InternalServiceEvent.RECORD_UPDATE);
    }
  }

  /**
   * This method is called by the Prober when encountering a conflict on the network.
   * It advises the service to change its name, like incrementing a number appended to the name.
   * So "My Service" will become "My Service (2)", and "My Service (2)" would become "My Service (3)", while the hostname's last label
   * ahead of the domain takes "-(2)", so "My-Service.local." becomes "My-Service-(2).local.". A name or hostname label the number would
   * carry past the 63 octets of a DNS label, or a name past the 255 octets of a DNS name, is cut first, on a character boundary, so a rename
   * can shorten the name. When no prefix fits, the call throws with the service unchanged.
   * The constructor calls it with `nameCheckOnly`, which only aligns the numbers a persisted name and hostname carry and never shortens,
   * so an oversized name or hostname is refused there as any other is.
   * @private must only be called by the {@link Prober}
   */
  incrementName(nameCheckOnly?: boolean): void {
    if (this.serviceState !== ServiceState.UNANNOUNCED) {
      throw new Error("Service name can only be incremented when in state UNANNOUNCED!");
    }

    const oldName = this.name;
    const oldHostname = this.hostname;

    let nameBase;
    let nameNumber;

    let hostnameBase;
    let hostnameNumber;

    const nameMatcher = this.name.match(numberedServiceNamePattern);
    if (nameMatcher) { // if it matched. Extract the current nameNumber
      nameBase = nameMatcher[1];
      nameNumber = parseInt(nameMatcher[2]);

      assert(nameNumber, `Failed to extract name number from ${this.name}. Resulted in ${nameNumber}`);
    } else {
      nameBase = this.name;
      nameNumber = 1;
    }

    // The number goes on the hostname's last own label, ahead of the service domain however many labels that holds, read raw so its octets are its own. The
    // own part splits as a name without its root label, so a last own label ending in an escaped dot stays one label.
    const ownPart = domainFormatter.removeTLD(this.hostname, this.serviceDomain);
    const ownLabels = splitRelativeName(ownPart);
    const lastLabel = ownLabels[ownLabels.length - 1];

    const hostnameMatcher = lastLabel.match(numberedHostnameLabelPattern);
    if (hostnameMatcher) { // if it matched. Extract the current nameNumber
      hostnameBase = hostnameMatcher[1];
      hostnameNumber = parseInt(hostnameMatcher[2]);

      assert(hostnameNumber, `Failed to extract hostname number from ${this.hostname}. Resulted in ${hostnameNumber}`);
    } else {
      hostnameBase = lastLabel;
      hostnameNumber = 1;
    }

    if (!nameCheckOnly) {
      // increment the numbers
      nameNumber++;
      hostnameNumber++;
    }

    const newNumber = Math.max(nameNumber, hostnameNumber);
    const nameSuffix = newNumber === 1? "": " (" + newNumber + ")";
    const hostnameSuffix = newNumber === 1? "": "-(" + newNumber + ")";

    /* Only a conflict rename shortens. A label takes at most 63 octets, and the octets the rest of its name takes on the wire, the type, protocol and domain
     * labels after the instance and the hostname's other labels with its domain, bound it further to keep the whole name within 255.
     */
    let name = nameBase + nameSuffix;
    let hostnameLabel = hostnameBase + hostnameSuffix;

    if (!nameCheckOnly) {
      const otherHostnameOctets = wireLength(splitLabels(this.hostname)) - (1 + Buffer.byteLength(lastLabel));

      name = numberedLabel(nameBase, nameSuffix, Math.min(63, 254 - wireLength(splitLabels(this.typePTR))), "The service name '" + this.name + "'");
      hostnameLabel = numberedLabel(hostnameBase, hostnameSuffix, Math.min(63, 254 - otherHostnameOctets), "The hostname '" + this.hostname + "'");
    }

    // Every field is built and checked before any is assigned, so a rename that throws leaves the service as it was.
    const hostname = [ ...ownLabels.slice(0, -1), hostnameLabel ].map(escapeLabel).join(".") + this.hostname.slice(ownPart.length);

    /* The hostname is held to the limits in octets on the wire, as formatFQDN holds the FQDN: every label, the domain's among them, takes 1 to 63 octets and
     * the whole hostname at most 255. The construction's number alignment runs here and can grow an explicit hostname's last label, so construction and
     * every rename read this one check.
     */
    const hostnameLabels = splitLabels(hostname);

    for (const label of hostnameLabels.slice(0, -1)) {
      const labelOctets = Buffer.byteLength(label);

      assert(labelOctets >= 1 && labelOctets <= 63, "The hostname '" + hostname + "' holds a label of " + labelOctets + " octets, where a DNS label " +
        "takes 1 to 63.");
    }

    const hostnameOctets = wireLength(hostnameLabels);

    assert(hostnameOctets <= 255, "The hostname '" + hostname + "' takes " + hostnameOctets + " octets on the wire, more than the 255 a DNS name may hold.");

    const fqdn = this.formatFQDN(name);

    this.name = name;
    this.hostname = hostname;
    this.loweredHostname = dnsLowerCase(this.hostname);

    this.fqdn = fqdn;
    this.loweredFqdn = dnsLowerCase(this.fqdn);

    // we must inform the user that the names changed, so the new names can be persisted
    // This is done after the Probing finish, as multiple name changes could happen in one probing session
    // It is the responsibility of the Prober to call the informAboutNameUpdates function

    if (this.name !== oldName || this.hostname !== oldHostname) {
      debug("[%s] Service changed name '%s' -> '%s', '%s' -> '%s'", this.name, oldName, this.name, oldHostname, this.hostname);
    }

    if (!nameCheckOnly) {
      this.renameUntold = true;
      this.rebuildServiceRecords(); // rebuild all services
    }
  }

  /**
   * @private called by the Prober whenever a probe has succeeded, to signal that a (or more)
   *   name change(s) happened since the listeners were last told {@see incrementName}.
   */
  informAboutNameUpdates(): void {
    if (!this.renameUntold) {
      return;
    }

    this.renameUntold = false;

    const nameCalled = this.emitNameUpdate(ServiceEvent.NAME_CHANGED, this.name);
    const hostnameCalled = this.emitNameUpdate(ServiceEvent.HOSTNAME_CHANGED, domainFormatter.removeTLD(this.hostname, this.serviceDomain));

    // at least one event should be listened to. We can figure out the number from one or another
    if (!nameCalled && !hostnameCalled) {
      console.warn(`CIAO: [${this.name}] Service changed name but nobody was listening on the 'name-change' event!`);
    }
  }

  /* Emits one of the two name events, and reports whether anyone listened. A listener is the app's code, and it is called from the Prober's timer, where
   * an error it throws would be an uncaught exception that ends the process half way through advertising. So the error is logged here instead, and the
   * service goes on to be announced under its new name.
   */
  private emitNameUpdate(event: ServiceEvent, value: string): boolean {
    try {
      return super.emit(event, value);
    } catch (error) {
      console.warn(`CIAO: [${this.name}] A listener of the '${event}' event threw an error: ${errorStack(error)}`);
      return true;
    }
  }

  private formatFQDN(name = this.name): string {
    if (this.serviceState !== ServiceState.UNANNOUNCED) {
      throw new Error("Name can't be changed after service was already announced!");
    }

    const fqdn = domainFormatter.stringify({
      name: name,
      type: this.type,
      protocol: this.protocol,
      domain: this.serviceDomain,
    });

    /* The limits are in octets on the wire, so an escape counts nothing and a multi-byte character counts each of its bytes. The hostname derived from the
     * name swaps a dot or a space, each one octet, for a dash, also one octet, one for one, so the instance check bounds the derived hostname label too.
     */
    const labels = splitLabels(fqdn);
    const instanceOctets = Buffer.byteLength(labels[0]);
    const fqdnOctets = wireLength(labels);

    assert(instanceOctets <= 63, "The service name '" + name + "' takes " + instanceOctets + " octets as an instance label, more than the 63 a DNS label " +
      "may hold.");
    assert(fqdnOctets <= 255, "The name '" + fqdn + "' takes " + fqdnOctets + " octets on the wire, more than the 255 a DNS name may hold.");
    return fqdn;
  }

  /**
   * @private called once the service data/state is updated and the records should be updated with the new data
   */
  rebuildServiceRecords(): void {
    assert(this.port, "port must be set before building records");
    debug("[%s] Rebuilding service records...", this.name);

    const aRecordMap: Record<InterfaceName, ARecord> = {};
    const aaaaRecordMap: Record<InterfaceName, AAAARecord> = {};
    const aaaaRoutableRecordMap: Record<InterfaceName, AAAARecord> = {};
    const aaaaUniqueLocalRecordMap: Record<InterfaceName, AAAARecord> = {};
    const reverseAddressMap: Record<IPAddress, PTRRecord> = {};
    let subtypePTRs: PTRRecord[] | undefined = undefined;

    for (const [name, networkInterface] of this.networkManager.getInterfaceMap()) {
      if (networkInterface.ipv4 && this.publishes(name, networkInterface.ipv4)) {
        aRecordMap[name] = new ARecord(this.hostname, networkInterface.ipv4, true);
        reverseAddressMap[networkInterface.ipv4] = new PTRRecord(formatReverseAddressPTRName(networkInterface.ipv4), this.hostname);
      }

      if (networkInterface.ipv6 && this.publishes(name, networkInterface.ipv6)) {
        aaaaRecordMap[name] = new AAAARecord(this.hostname, networkInterface.ipv6, true);
        reverseAddressMap[networkInterface.ipv6] = new PTRRecord(formatReverseAddressPTRName(networkInterface.ipv6), this.hostname);
      }

      if (networkInterface.globallyRoutableIpv6 && this.publishes(name, networkInterface.globallyRoutableIpv6)) {
        aaaaRoutableRecordMap[name] = new AAAARecord(this.hostname, networkInterface.globallyRoutableIpv6, true);
        reverseAddressMap[networkInterface.globallyRoutableIpv6] = new PTRRecord(formatReverseAddressPTRName(networkInterface.globallyRoutableIpv6), this.hostname);
      }

      if (networkInterface.uniqueLocalIpv6 && this.publishes(name, networkInterface.uniqueLocalIpv6)) {
        aaaaUniqueLocalRecordMap[name] = new AAAARecord(this.hostname, networkInterface.uniqueLocalIpv6, true);
        reverseAddressMap[networkInterface.uniqueLocalIpv6] = new PTRRecord(formatReverseAddressPTRName(networkInterface.uniqueLocalIpv6), this.hostname);
      }
    }

    if (this.subTypePTRs) {
      subtypePTRs = [];
      for (const ptr of this.subTypePTRs) {
        subtypePTRs.push(new PTRRecord(ptr, this.fqdn));
      }
    }

    this.serviceRecords = {
      ptr: new PTRRecord(this.typePTR, this.fqdn),
      subtypePTRs: subtypePTRs, // possibly undefined
      metaQueryPtr: new PTRRecord(SERVICE_TYPE_ENUMERATION_NAME, this.typePTR),

      srv: new SRVRecord(this.fqdn, this.hostname, this.port!, true),
      txt: new TXTRecord(this.fqdn, this.txt, true),
      serviceNSEC: new NSECRecord(this.fqdn, this.fqdn, [RType.TXT, RType.SRV], 4500, true), // 4500 ttl of src and txt

      a: aRecordMap,
      aaaa: aaaaRecordMap,
      aaaaR: aaaaRoutableRecordMap,
      aaaaULA: aaaaUniqueLocalRecordMap,
      reverseAddressPTRs: reverseAddressMap,
    };
    this.recordsGeneration++;
  }

  /**
   * Returns if the given service is advertising on the provided network interface.
   *
   * @param name - The desired interface name. The name of an interface's IPv6 socket ("en0/6") is accepted as well.
   * @param skipAddressCheck - If true it is not checked if the service actually has
   *   an address record for the given interface.
   * @private returns if the service should be advertised on the given service
   */
  advertisesOnInterface(name: InterfaceName, skipAddressCheck?: boolean): boolean {
    // the MDNSServer names an interface's IPv6 socket "<name>/6", while restrictedAddresses and the
    // address records are keyed by the interface's own name
    const interfaceName = name.endsWith("/6") ? name.slice(0, -2) : name;
    return !this.restrictedAddresses || this.restrictedAddresses.has(interfaceName) && (
      skipAddressCheck ||
      // must have at least one address record on the given interface
      !!this.serviceRecords?.a[interfaceName] || !!this.serviceRecords?.aaaa[interfaceName]
      || !!this.serviceRecords?.aaaaR[interfaceName] || !!this.serviceRecords?.aaaaULA[interfaceName]
    );
  }

  // Whether the records are the ones other hosts are told. In any other state they are not in use, and the probe or the announcement ahead builds them anew.
  private recordsInUse(): boolean {
    return this.serviceState === ServiceState.ANNOUNCED || this.serviceState === ServiceState.ANNOUNCING;
  }

  /**
   * Whether the service publishes an address of an interface while the host holds it there: one the service is not restricted away from, and none over IPv6 when its
   * IPv6 records are off. It is asked of an address that came or went as well as of one that is there, so it goes by the options of the service and not by its records.
   */
  private publishes(name: InterfaceName, address: IPAddress): boolean {
    const restrictedTo = this.restrictedAddresses?.get(name) ?? [];

    return this.advertisesOnInterface(name, true) && (restrictedTo.length === 0 || restrictedTo.includes(address)) && !(this.disableIpv6 && net.isIPv6(address));
  }

  /**
   * @private used to get a copy of the main PTR record
   */
  ptrRecord(): PTRRecord {
    return this.serviceRecords!.ptr.clone();
  }

  /**
   * @private used to get a copy of the array of subtype PTR records
   */
  subtypePtrRecords(): PTRRecord[] {
    return this.serviceRecords!.subtypePTRs? ResourceRecord.clone(this.serviceRecords!.subtypePTRs): [];
  }

  /**
   * @private used to get a copy of the meta-query PTR record
   */
  metaQueryPtrRecord(): PTRRecord {
    return this.serviceRecords!.metaQueryPtr.clone();
  }

  /**
   * @private used to get a copy of the SRV record
   */
  srvRecord(): SRVRecord {
    return this.serviceRecords!.srv.clone();
  }

  /**
   * @private used to get a copy of the TXT record
   */
  txtRecord(): TXTRecord {
    return this.serviceRecords!.txt.clone();
  }

  /**
   * @private used to get a copy of the A record
   */
  aRecord(name: InterfaceName): ARecord | undefined {
    const record = this.serviceRecords!.a[name];
    return record? record.clone(): undefined;
  }

  /**
   * @private used to get a copy of the AAAA record for the link-local ipv6 address
   */
  aaaaRecord(name: InterfaceName): AAAARecord | undefined {
    const record = this.serviceRecords!.aaaa[name];
    return record? record.clone(): undefined;
  }

  /**
   * @private used to get a copy of the AAAA record for the routable ipv6 address
   */
  aaaaRoutableRecord(name: InterfaceName): AAAARecord | undefined {
    const record = this.serviceRecords!.aaaaR[name];
    return record? record.clone(): undefined;
  }

  /**
   * @private used to get a copy of the AAAA for the unique local ipv6 address
   */
  aaaaUniqueLocalRecord(name: InterfaceName): AAAARecord | undefined {
    const record = this.serviceRecords!.aaaaULA[name];
    return record? record.clone(): undefined;
  }

  /**
   * @private used to get a copy of the A and AAAA records
   */
  allAddressRecords(): (ARecord | AAAARecord)[] {
    const records: (ARecord | AAAARecord)[] = [];

    Object.values(this.serviceRecords!.a).forEach(record => {
      records.push(record.clone());
    });
    Object.values(this.serviceRecords!.aaaa).forEach(record => {
      records.push(record.clone());
    });
    Object.values(this.serviceRecords!.aaaaR).forEach(record => {
      records.push(record.clone());
    });
    Object.values(this.serviceRecords!.aaaaULA).forEach(record => {
      records.push(record.clone());
    });

    return records;
  }

  /**
   * @param other - Another service of the same responder.
   * @private returns if both services publish exactly the same address records, which is what lets
   *   them share a hostname. Two services restricted to different addresses would each keep
   *   overwriting the other's address records for it.
   */
  sharesAddressRecordsWith(other: CiaoService): boolean {
    if (!!this.disableIpv6 !== !!other.disableIpv6) {
      return false;
    }

    if (!this.restrictedAddresses || !other.restrictedAddresses) {
      return !this.restrictedAddresses && !other.restrictedAddresses;
    }

    if (this.restrictedAddresses.size !== other.restrictedAddresses.size) {
      return false;
    }

    for (const [name, addresses] of this.restrictedAddresses) {
      const otherAddresses = other.restrictedAddresses.get(name);
      if (!otherAddresses || otherAddresses.length !== addresses.length
        || !addresses.every(address => otherAddresses.includes(address))) {
        return false;
      }
    }

    return true;
  }

  /**
   * @param name - The interface's own name, which the address records are keyed by.
   * @private used to get the address NSEC record of an interface, or undefined for an interface on which the service holds no address record. Its bitmap
   *   lists exactly the address types the service holds records of there: A for its A record, and AAAA for any of its link-local, routable and unique
   *   local AAAA records. A type listed without a record keeps a querier waiting for one that never comes (RFC 6762 6.1), so the bitmap is built from the
   *   interface's records each time it is asked for, and no stored bitmap can outlive a network change.
   */
  addressNSECRecord(name: InterfaceName): NSECRecord | undefined {
    const records = this.serviceRecords!;
    const types: RType[] = [];

    if (records.a[name]) {
      types.push(RType.A);
    }

    if (records.aaaa[name] || records.aaaaR[name] || records.aaaaULA[name]) {
      types.push(RType.AAAA);
    }

    // The NSEC takes the TTL of the address records whose existence it asserts (RFC 6762 6.1).
    return types.length? new NSECRecord(this.hostname, this.hostname, types, ARecord.DEFAULT_TTL, true): undefined;
  }

  /**
   * @private user to get a copy of the service NSEC record
   */
  serviceNSECRecord(shortenTTL = false): NSECRecord {
    const record = this.serviceRecords!.serviceNSEC.clone();
    if (shortenTTL) {
      record.ttl = 120;
    }
    return record;
  }

  /**
   * @param address - The IP address to check.
   * @private used to check if given address is exposed by this service
   */
  hasAddress(address: IPAddress): boolean {
    return !!this.serviceRecords!.reverseAddressPTRs[address];
  }

}
