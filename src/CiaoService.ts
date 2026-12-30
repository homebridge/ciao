/* eslint-disable @typescript-eslint/no-unsafe-declaration-merging */
import assert from "assert";
import createDebug from "debug";
import { EventEmitter } from "events";
import net from "net";
import { RClass, RType } from "./coder/dns-constants.ts";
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
import { escapeLabel, MAX_LABEL_OCTETS, MAX_NAME_OCTETS, splitLabels, splitRelativeName, wireLength } from "./util/dns-labels.ts";
import { errorStack } from "./util/errors.ts";
import * as domainFormatter from "./util/domain-formatter.ts";

// The state is part of the service's model, so it is exported on beside the class that carries it.
export { ServiceState };

const debug = createDebug("ciao:CiaoService");

/* The most octets the data of a TXT record may take, each entry counted with the octet that holds its length. A larger record would reach no Apple host, as
 * Apple's mDNSResponder reads no more than 8192 octets of record data.
 *
 * It also leaves the record room in a packet of its own. RFC 6762 17 holds a packet to 9000 octets with its headers, 48 of them over IPv6, which leaves 8952 for
 * the message. With its name at 256 octets the record takes 278 beside its data, 12 for the message header, 256 for the name and 10 for its other fields, which
 * would allow 8674.
 */
const MAX_TXT_OCTETS = 8192;

// A service name numbered like "My Service (2)", and a hostname's last own label, raw, numbered like "My-Computer-(2)". What stands ahead of the number may hold a
// line break. A longer run of digits than these read is part of the name and no number, as JavaScript cannot tell each large number from the next, so counting one up
// could give the name it already is.
const numberedServiceNamePattern = /^(.*) \((\d{1,9})\)$/s;
const numberedHostnameLabelPattern = /^(.*)-\((\d{1,9})\)$/s;

// What a label is without the number it ends in, and that number. A label that ends in none counts as the first of its base, and so does one that ends in 0.
function splitNumber(label: string, pattern: RegExp): { base: string; number: number } {
  const [ , base, number ] = label.match(pattern) ?? [ label, label, "1" ];

  return { base, number: Math.max(Number(number), 1) };
}

/* The next label of a name that is taken: the raw base cut to its longest prefix that leaves room for the suffix within the octets the label may take, and the suffix
 * after it, the base read raw because a label in presentation form would be measured by its escapes too. A label holds at most MAX_LABEL_OCTETS, and the octets
 * the rest of its name takes on the wire, which the caller gives, can bound it further, as those, the label and the octet that holds its length come to at most
 * MAX_NAME_OCTETS.
 *
 * The cut steps by grapheme cluster, the character a reader sees, so a flag, a letter with its combining accent or an emoji sequence is kept or dropped whole.
 * A runtime without Intl.Segmenter, such as a Node built without Intl, steps by code point instead, as for...of iterates, which never splits a surrogate pair.
 * When the first cluster alone is wider than the room, no part of the base fits and the label is the suffix alone. A space the cut leaves at the end goes too, as
 * the suffix sets itself off from the base. When the suffix alone passes the octets no prefix fits, and the rename is refused with the sentence naming what it
 * renames.
 */
function nextLabel(base: string, suffix: string, otherOctets: number, renamed: string): string {
  const octets = Math.min(MAX_LABEL_OCTETS, MAX_NAME_OCTETS - 1 - otherOctets);
  let room = octets - Buffer.byteLength(suffix);

  if (room < 0) {
    throw new Error(renamed + " has no prefix that fits with the number '" + suffix + "' in the " + octets + " octets its label may take, within the " +
      MAX_LABEL_OCTETS + " a DNS label may hold and the " + MAX_NAME_OCTETS + " a DNS name may take.");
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

  return prefix.trimEnd() + suffix;
}

/* Holds the hostname a service is created with to the limits in octets on the wire: every label, the domain's among them, takes 1 to MAX_LABEL_OCTETS and the whole
 * hostname at most MAX_NAME_OCTETS. The domain's labels are asked about here alone, which is why formatFQDN asks about the instance label and the whole name. A
 * rename keeps to the limits by its cut (see nextLabel).
 */
function checkHostname(hostname: string): void {
  const labels = splitLabels(hostname);

  for (const label of labels.slice(0, -1)) {
    const labelOctets = Buffer.byteLength(label);

    assert(labelOctets >= 1 && labelOctets <= MAX_LABEL_OCTETS, "The hostname '" + hostname + "' holds a label of " + labelOctets + " octets, where a DNS label " +
      "takes 1 to " + MAX_LABEL_OCTETS + ".");
  }

  const octets = wireLength(labels);

  assert(octets <= MAX_NAME_OCTETS, "The hostname '" + hostname + "' takes " + octets + " octets on the wire, more than the " + MAX_NAME_OCTETS +
    " a DNS name may take.");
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
   * Instance name of the service, which is advertised as it is given. When another service on the network has the name already, a number is put on its end, as in
   * "My Service (2)", or the number that is there is counted up, whoever wrote it.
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
   * its domain takes more than 256 octets on the wire, the root label's among them.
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
   * when the domain carries the service's full name past 256 octets on the wire, the root label's among them, with an error naming that name.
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
}

/**
 * What the records of another host's response are to a service.
 */
interface Judgment {
  /**
   * The names of the service that the other host claims, in lower case.
   */
  readonly claimed: ReadonlySet<string>;
  /**
   * The records heard for which other hosts are owed the service's own once more.
   */
  readonly toRestore: readonly ResourceRecord[];
}

// What a response that says nothing of a service is to it. Every service judges every response this host hears, and most say nothing of it, so they share this answer.
const NOTHING_OF_OURS: Judgment = { claimed: new Set(), toRestore: [] };

/**
 * Events thrown by a CiaoService
 *
 * @enum
 */
export const ServiceEvent = {
  /**
   * Event is called when the name of the service was in use already, once the Prober has found the name free that the service took in its place
   * (e.g. with ' (2)' added to it). It says nothing of the hostname, which changes only when it is in use itself.
   * A name the number would carry past the 63 octets of a DNS label, or past the 256 of a DNS name with
   * the rest of the service's name, is shortened first, on a character boundary, so the new name can be shorter than the old one.
   * This change must be persisted and thus a listener must hook up to this event
   * in order for the name to be persisted. A service created under the persisted name with no hostname supplied takes the hostname
   * derived from that name, which need not be the one this service has (see {@link ServiceEvent.HOSTNAME_CHANGED}).
   */
  NAME_CHANGED: "name-change",
  /**
   * Event is called when the hostname of the service was in use already, once the Prober has found the hostname free that the service took in its place
   * (e.g. with '-(2)' added to its last label, ahead of the domain). It says nothing of the name, which changes only when it is in use itself.
   * That label is shortened first, as the name is, when the number would carry it past the 63 octets of a DNS label or the
   * hostname past the 256 of a DNS name. The event reports the hostname without the domain.
   * As the hostname is an optional parameter, it is derived from the service name if not supplied, each time a service is created. So a
   * service keeps a hostname from one start to the next only when that hostname is supplied: hook up a listener to this event and persist
   * what it reports, or what {@link CiaoService.getHostname} returns less its domain, and supply it as the hostname from then on. That holds
   * for a service whose name alone was changed as well, as the hostname derived from its new name is another than the one it has.
   * A hostname that changes with nobody listening is told of in the debug output alone.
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
   * Whether other hosts are owed the records of the service once more, as a response of another host has one of them leave their caches too soon (RFC 6762 6.6 and 10).
   * The {@link Responder} raises it. The {@link Announcer} lowers it as it sets out to build a packet of every record, so what is heard from then on is owed another
   * one. A packet that does not get through is not made up for, as what goes on being sent is heard again.
   *
   * An announcement that got through is followed by a packet when this was raised while its last one was on its way. Nothing follows one that failed: what is owed by
   * then stays owed, and the next packet of every record or the next update pays it.
   * @private
   */
  restoreOwed = false;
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
   * The records of {@link serviceRecords} by their names in lower case: the SRV and the TXT record under the instance name, every address under the hostname, and the
   * pointers to the service under its type and its subtypes. A response of another host is weighed against them (see {@link judge}), and a probe states the SRV record
   * and the addresses (see {@link probedRecords}). The pointer from the service type enumeration to its type is left out, as every host with a service of the type
   * sends it. The very records are kept by name here as they are built, since every service weighs every response.
   */
  private recordsByName: ReadonlyMap<string, readonly ResourceRecord[]> = new Map();
  /**
   * Counts how often {@link serviceRecords} was built, so equal readings mean the records are the same ones.
   */
  private recordsGeneration = 0;

  private destroyed = false;
  private destroyPromise?: Promise<void>;
  /**
   * The name and the hostname the listeners know the service by: those it was created with, until {@link informAboutNameUpdates} tells of others. They are kept here and
   * not by the Prober that renamed the service, as a probe that fails after the rename is tried again by another one.
   */
  private toldName: string;
  private toldHostname: string;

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
    checkHostname(this.hostname);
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

    this.toldName = this.name;
    this.toldHostname = this.hostname;
  }

  /**
   * This method start the advertising process of the service:
   *  - The service name (and hostname) will be probed unique on all interfaces (as defined in RFC 6762 8.1).
   *  - Once probed unique the service will be announced (as defined in RFC 6762 8.3).
   *
   *  The returned promise resolves once the service was probed unique and its announcement has started. A probe that left this host on no interface is tried
   *  again every two seconds, and the promise stays pending until one gets through, for as long as that takes when the interfaces the service is restricted to
   *  are not there. The loopback counts where there is no other interface to send on. The promise also resolves, without announcing, when the advertisement is
   *  withdrawn first, in the call that withdraws it: by {@link end}, by {@link destroy} or by the shutdown of the Responder. A second call before the first has
   *  settled joins it, and both settle together. The promise rejects when the service is already announced.
   */
  public advertise(): Promise<void> {
    assert(!this.destroyed, "Cannot publish destroyed service!");
    assert(this.port, "Service port must be defined before advertising the service on the network!");

    if (this.listeners(ServiceEvent.NAME_CHANGED).length === 0) {
      debug("[%s] WARN: No listeners found for a potential name change on the 'name-change' event!", this.name);
    }

    return new Promise((resolve, reject) => {
      this.emit(InternalServiceEvent.PUBLISH, error => error? reject(error): resolve());
    });
  }

  /**
   * This method will remove the advertisement for the service on all connected network interfaces.
   * If the service is still in the Probing state, probing will simply be cancelled. An advertisement still waiting to be probed, for the first time
   * or again, is dropped, and its {@link advertise} promise resolves without announcing.
   * A goodbye is sent when records of the service can still stand in other hosts' caches, even while the service is being probed or advertised again, and names them as
   * the service holds them by then. It says nothing of what stands under a name that another host has claimed since those went out, so after a claim on one of the two
   * names it withdraws what is out under the other, and nothing of the addresses while another service of the Responder needs them. A call made while the goodbye is
   * being sent waits for that one.
   *
   * @returns Promise will resolve once the last goodbye packet was sent out, or failed to send, and at once when there is no goodbye to send
   */
  public end(): Promise<void> {
    assert(!this.destroyed, "Cannot end destroyed service!");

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
   * It advises the service to change each of its names that is taken, like incrementing a number appended to the name. The other one stays, as whoever holds one of
   * them need not hold both.
   * So "My Service" will become "My Service (2)", and "My Service (2)" would become "My Service (3)", while the hostname's last label
   * ahead of the domain takes "-(2)", so "My-Service.local." becomes "My-Service-(2).local.". A name or hostname label the number would
   * carry past the 63 octets of a DNS label, or a name past the 256 octets of a DNS name, is cut first, on a character boundary, so a rename
   * can shorten the name. When no prefix fits, the call throws with the service unchanged.
   *
   * @param taken - The names that are taken, in lower case. One the service does not carry changes nothing.
   * @private must only be called by the {@link Prober}
   */
  incrementName(taken: ReadonlySet<string>): void {
    if (this.serviceState !== ServiceState.UNANNOUNCED) {
      throw new Error("Service name can only be incremented when in state UNANNOUNCED!");
    }

    // Both names are built and checked before either is assigned, so a rename that throws leaves the service as it was.
    const name = taken.has(this.loweredFqdn) ? this.nextName() : this.name;
    const hostname = taken.has(this.loweredHostname) ? this.nextHostname() : this.hostname;
    const fqdn = this.formatFQDN(name);

    debug("[%s] Service changed name '%s' -> '%s', '%s' -> '%s'", name, this.name, name, this.hostname, hostname);

    this.name = name;
    this.hostname = hostname;
    this.loweredHostname = dnsLowerCase(this.hostname);

    this.fqdn = fqdn;
    this.loweredFqdn = dnsLowerCase(this.fqdn);

    // we must inform the user that the names changed, so the new names can be persisted
    // This is done after the Probing finish, as multiple name changes could happen in one probing session
    // It is the responsibility of the Prober to call the informAboutNameUpdates function

    this.rebuildServiceRecords(); // rebuild all services
  }

  // The name with the number after its own. The type, protocol and domain labels are the rest of the name it stands in.
  private nextName(): string {
    const { base, number } = splitNumber(this.name, numberedServiceNamePattern);

    return nextLabel(base, " (" + (number + 1) + ")", wireLength(splitLabels(this.typePTR)), "The service name '" + this.name + "'");
  }

  // The hostname with the number after its own. The number goes on its last own label, ahead of the service domain however many labels that holds, read raw so its
  // octets are its own. The own part splits as a name without its root label, so a last own label ending in an escaped dot stays one label.
  private nextHostname(): string {
    const ownPart = domainFormatter.removeTLD(this.hostname, this.serviceDomain);
    const ownLabels = splitRelativeName(ownPart);
    const lastLabel = ownLabels[ownLabels.length - 1];
    const otherOctets = wireLength(splitLabels(this.hostname)) - (1 + Buffer.byteLength(lastLabel));

    const { base, number } = splitNumber(lastLabel, numberedHostnameLabelPattern);
    const next = nextLabel(base, "-(" + (number + 1) + ")", otherOctets, "The hostname '" + this.hostname + "'");

    return [ ...ownLabels.slice(0, -1), next ].map(escapeLabel).join(".") + this.hostname.slice(ownPart.length);
  }

  /**
   * @private called by the Prober whenever a probe has succeeded, to tell the listeners of each name that is another than the one they know {@see incrementName}.
   */
  informAboutNameUpdates(): void {
    if (this.name !== this.toldName) {
      this.toldName = this.name;

      // A person looks for the service by its name, so the console tells of a new one that nobody listens for. A listener for the hostname hears nothing of it.
      if (!this.emitNameUpdate(ServiceEvent.NAME_CHANGED, this.name)) {
        console.warn(`CIAO: [${this.name}] Service changed name but nobody was listening on the 'name-change' event!`);
      }
    }

    if (this.hostname !== this.toldHostname) {
      this.toldHostname = this.hostname;

      // The records of the service lead to it whatever its hostname is, so a new one that nobody listens for is no matter for the console.
      if (!this.emitNameUpdate(ServiceEvent.HOSTNAME_CHANGED, domainFormatter.removeTLD(this.hostname, this.serviceDomain))) {
        debug("[%s] Service changed hostname to '%s' but nobody was listening on the 'hostname-change' event", this.name, this.hostname);
      }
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

    assert(instanceOctets <= MAX_LABEL_OCTETS, "The service name '" + name + "' takes " + instanceOctets + " octets as an instance label, more than the " +
      MAX_LABEL_OCTETS + " a DNS label may hold.");
    assert(fqdnOctets <= MAX_NAME_OCTETS, "The name '" + fqdn + "' takes " + fqdnOctets + " octets on the wire, more than the " + MAX_NAME_OCTETS +
      " a DNS name may take.");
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
    let subtypePTRs: PTRRecord[] | undefined = undefined;

    for (const [name, networkInterface] of this.networkManager.getInterfaceMap()) {
      if (networkInterface.ipv4 && this.publishes(name, networkInterface.ipv4)) {
        aRecordMap[name] = new ARecord(this.hostname, networkInterface.ipv4, true);
      }

      if (networkInterface.ipv6 && this.publishes(name, networkInterface.ipv6)) {
        aaaaRecordMap[name] = new AAAARecord(this.hostname, networkInterface.ipv6, true);
      }

      if (networkInterface.globallyRoutableIpv6 && this.publishes(name, networkInterface.globallyRoutableIpv6)) {
        aaaaRoutableRecordMap[name] = new AAAARecord(this.hostname, networkInterface.globallyRoutableIpv6, true);
      }

      if (networkInterface.uniqueLocalIpv6 && this.publishes(name, networkInterface.uniqueLocalIpv6)) {
        aaaaUniqueLocalRecordMap[name] = new AAAARecord(this.hostname, networkInterface.uniqueLocalIpv6, true);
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
    };

    const { ptr, srv, txt } = this.serviceRecords;
    const addresses = [ aRecordMap, aaaaRecordMap, aaaaRoutableRecordMap, aaaaUniqueLocalRecordMap ]
      .flatMap((records): ResourceRecord[] => Object.values(records));

    // The hostname has an entry without an address as well, as another host can claim it all the same.
    this.recordsByName = new Map<string, readonly ResourceRecord[]>([
      [ this.loweredHostname, [] ],
      ...Map.groupBy<string, ResourceRecord>([ srv, txt, ptr, ...subtypePTRs ?? [], ...addresses ], record => record.getLowerCasedName()),
    ]);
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
   * What a probe states for a name of the service, and what a tiebreak over that name compares (RFC 6762 8.2): every record the service holds under it but the TXT
   * record. Another host that uses the instance name answers for it with an SRV record, which decides who holds the name (see {@link judge}), so the TXT record is not
   * probed for. The pointers to the service stand under names it shares with others, so a probe states none of them either.
   *
   * @param name - The instance name or the hostname, in lower case.
   * @private used to get a copy of the records, by the {@link Prober} of the service
   */
  probedRecords(name: string): ResourceRecord[] {
    return ResourceRecord.clone(this.recordsByName.get(name)!.filter(({ type }) => type !== RType.TXT));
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
   * What the records of another host's response are to the service, weighed against those it holds. This is the one place that says so, whatever state the service is in,
   * and what comes of it is up to the {@link Responder}.
   *
   * A record that equals one of the service's is no conflict, whoever sends it (RFC 6762 9). Its ttl alone counts: with less than half of ours, a goodbye's zero among
   * them, it leaves the caches before ours would, so ours is owed to them once more (RFC 6762 6.6 and 10.1).
   *
   * Any other live record under the instance name or the hostname, which are the service's alone, claims that name, whatever its type, as RFC 6762 8.1 has it for an
   * answer to a probe. An NSEC record claims none, as it only tells which records of a name there are. A TXT record claims no instance name: the service holds one under
   * it, and a host that uses the name answers for it with an SRV record of its own, which decides who holds it. The set of a service changes with every update, and a
   * packet of ours with the set before the change reads as another host's when it comes back once the server has forgotten it. Under the hostname a TXT record is a
   * record like any other.
   *
   * A record that claims nothing can take ours of its name and type out of the caches all the same, as its cache-flush bit tells them to drop every other one (RFC 6762
   * 10.2). A goodbye with other data than ours and another TXT set do, so ours is owed to them once more then too.
   *
   * @param heard - The records of the response, in whichever section they stand, by their names in lower case.
   * @param interfaceName - The name of the socket that heard it.
   * @private asked by the {@link Responder} of a service whose records are built
   */
  judge(heard: ReadonlyMap<string, readonly ResourceRecord[]>, interfaceName: InterfaceName): Judgment {
    if (!this.advertisesOnInterface(interfaceName)) {
      return NOTHING_OF_OURS;
    }

    // Each is made for the first record that belongs in it, so a response that says nothing of the service costs it nothing but the look.
    let claimed: Set<string> | undefined;
    let toRestore: ResourceRecord[] | undefined;

    for (const [ name, held ] of this.recordsByName) {
      const records = heard.get(name);

      if (!records) {
        continue;
      }

      for (const record of records) {
        const own = held.find(own => own.aboutEqual(record));

        if (own) {
          if (record.ttl < own.ttl / 2) {
            (toRestore ??= []).push(record);
          }
        } else if (name !== this.loweredFqdn && name !== this.loweredHostname || record.class !== RClass.IN || record.type === RType.NSEC) {
          // A pointer to another service, a record of another class and an NSEC record say nothing of ours.
          continue;
        } else if (record.ttl > 0 && !(record.type === RType.TXT && name === this.loweredFqdn)) {
          debug("[%s] Another host claims %s: %s", this.fqdn, name, record.asString());
          (claimed ??= new Set()).add(name);
        } else if (record.flushFlag && held.some(own => own.representsSameData(record))) {
          (toRestore ??= []).push(record);
        }
      }
    }

    return claimed || toRestore ? { claimed: claimed ?? new Set(), toRestore: toRestore ?? [] } : NOTHING_OF_OURS;
  }

}
