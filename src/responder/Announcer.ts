import assert from "assert";
import createDebug from "debug";
import type { CiaoService } from "../CiaoService.ts";
import type { DNSResponseDefinition } from "../coder/DNSPacket.ts";
import { DNSPacket } from "../coder/DNSPacket.ts";
import type { ResourceRecord } from "../coder/ResourceRecord.ts";
import type {
  MDNSServer,
  TimedSendResult,
} from "../MDNSServer.ts";
import {
  SendResultFailedRatio,
  SendResultFormatError,
  withSendTimeout,
} from "../MDNSServer.ts";
import type { InterfaceName } from "../NetworkManager.ts";
import { ServiceState } from "../ServiceState.ts";
import { toError } from "../util/errors.ts";

type Timeout = NodeJS.Timeout;

const debug = createDebug("ciao:Announcer");

export interface AnnouncerOptions {
  /**
   * Defines how often the announcement should be sent.
   */
  repetitions?: number;
  /**
   * If set to true, goodbye packets will be sent (ttl will be set to zero on all records)
   */
  goodbye?: boolean;
  /**
   * If set to true, a goodbye leaves the address records of the service's hostname alone,
   * as another service of the same responder still publishes them (#20).
   */
  keepAddressRecords?: boolean;
  /**
   * The records of an update (RFC 6762 8.4), asked for at every packet, so each carries them as they are by then. Without it every record of the service is
   * announced.
   */
  changedRecords?: () => DNSResponseDefinition;
  /**
   * If set to true, the service is announced already and stays so whatever comes of this announcement.
   */
  staysAnnounced?: boolean;
}

/**
 * This class is used to execute the 'announce' process for a given service as define in RFC 6762 8.3.
 *
 * The Multicast DNS responder MUST send at least two unsolicited
 * responses, one second apart.  To provide increased robustness against
 * packet loss, a responder MAY send up to eight unsolicited responses,
 * provided that the interval between unsolicited responses increases by
 * at least a factor of two with every response sent.
 *
 */
export class Announcer {

  public static readonly CANCEL_REASON = "CIAO ANNOUNCEMENT CANCELLED";
  /**
   * How many responses an announcing step sends, for a service's first announcement and for an update alike, as RFC 6762 8.4 has an update repeat the step.
   */
  public static readonly STEP_REPETITIONS = 3;

  private readonly server: MDNSServer;
  private readonly service: CiaoService;

  private readonly repetitions: number = 1;
  private readonly announceIntervalIncreaseFactor = 2; // RFC states a factor of AT LEAST two (could be higher as it seems)
  private readonly goodbye: boolean = false;
  private readonly keepAddressRecords: boolean = false;
  private readonly changedRecords?: () => DNSResponseDefinition;
  private readonly staysAnnounced: boolean = false;

  private timer?: Timeout;
  private promise?: Promise<void>;
  private promiseResolve?: (value?: void | PromiseLike<void>) => void;
  private promiseReject?: (reason?: unknown) => void;

  /**
   * Set by {@link cancel}. A send still in flight when the announcer is cancelled resolves later, and by then the service can be ANNOUNCING again under the
   * announcer that took over, the goodbye of an {@link CiaoService.end} above all, so the service state alone cannot tell the send that it is stale.
   */
  private cancelled = false;
  private sentAnnouncements = 0;
  private sentLastAnnouncement = false;
  private nextInterval = 1000;
  public nextAnnouncementTime = 0;

  constructor(server: MDNSServer, service: CiaoService, options: AnnouncerOptions) {
    assert(server, "server must be defined");
    assert(service, "service must be defined");
    this.server = server;
    this.service = service;

    if (options) {
      if (options.repetitions !== undefined) {
        this.repetitions = options.repetitions;
      }
      if (options.goodbye) {
        this.goodbye = true;
      }
      if (options.keepAddressRecords) {
        this.keepAddressRecords = true;
      }
      if (options.staysAnnounced) {
        this.staysAnnounced = true;
      }
      this.changedRecords = options.changedRecords;
    }

    assert(this.repetitions > 0 && this.repetitions <= 8, "repetitions must in [1;8]");
  }

  public announce(): Promise<void> {
    debug("[%s] Sending %s for service", this.service.getFQDN(), this.goodbye? "goodbye": "announcement");

    if (!this.goodbye) {
      // could happen that the txt record was updated while probing.
      // just to be sure to announce all the latest data, we will rebuild the services.
      this.service.rebuildServiceRecords();
    }

    return (this.promise = new Promise((resolve, reject) => {
      this.promiseResolve = resolve;
      this.promiseReject = reject;

      this.timer = setTimeout(this.sendAnnouncement.bind(this), 0);
      this.timer.unref();

      this.nextAnnouncementTime = Date.now();
    }));
  }

  public async cancel(): Promise<void> {
    debug("[%s] Canceling %s", this.service.getFQDN(), this.goodbye? "goodbye": "announcement");
    this.cancelled = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }

    this.promiseReject!(Announcer.CANCEL_REASON);

    // the promise handlers are not called instantly, thus we give the opportunity to wait for the
    // program originally doing the announcement to clean up
    return this.awaitAnnouncement().catch(reason => {
      if (reason !== Announcer.CANCEL_REASON) {
        return Promise.reject(reason);
      }
    });
  }

  public hasSentLastAnnouncement(): boolean {
    return this.sentLastAnnouncement;
  }

  public async awaitAnnouncement(): Promise<void> {
    await this.promise;
  }

  public isSendingGoodbye(): boolean {
    return this.goodbye;
  }

  /**
   * Whether this announcement carries the changed records of an update, and not every record of the service.
   */
  public isAnnouncingUpdate(): boolean {
    return this.changedRecords !== undefined;
  }

  /**
   * Whether the service was announced before this announcement and stays so once it settles, cancelled or not.
   */
  public leavesServiceAnnounced(): boolean {
    return this.staysAnnounced;
  }

  private sendAnnouncement() {
    // minimum required is to send two unsolicited responses, one second apart
    // we could announce up to 8 times in total (time between messages must increase by two every message)

    debug("[%s] Sending %s number %d", this.service.getFQDN(), this.goodbye? "goodbye": "announcement", this.sentAnnouncements + 1);

    if (this.sentAnnouncements + 1 >= this.repetitions) {
      this.sentLastAnnouncement = true;
    }

    /* Building the packets throws synchronously when the records cannot be encoded. This runs from a setTimeout callback, where an escaping throw is an
     * uncaught exception that ends the host process, so the throw rejects the announcement instead, as a failed send does. It goes to debug alone, as the
     * rejection tells the Responder, which retries an announcement that follows a probe and reports any other.
     */
    let sending: Promise<TimedSendResult[]>;
    try {
      sending = this.changedRecords
        ? Announcer.sendOnEachInterface(this.server, this.service, this.changedRecords)
        : Announcer.sendResponseAddingAddressRecords(this.server, this.service, this.serviceRecords(), this.goodbye, this.keepAddressRecords);
    } catch (error) {
      debug(`[${this.service.getFQDN()}] Failed to build the ${this.goodbye? "goodbye": "announcement"}: ${error instanceof Error? error.message: String(error)}`);
      this.promiseReject!(toError(error));
      return;
    }

    /* The packets have just taken the TXT set as it stands, so with the first of a step nothing is owed for that set any more, and a change made from here on is
     * owed a step of its own. A step is at least two responses (RFC 6762 8.3), so the single packet that corrects a ttl settles nothing.
     */
    if (this.sentAnnouncements === 0 && this.repetitions > 1) {
      this.service.txtUnannounced = false;
    }

    sending.then(results => {
      const failRatio = SendResultFailedRatio(results);
      if (failRatio === 1) {
        // debug: rejected below, and the Responder retries or reports it (homebridge/ciao#72)
        debug(SendResultFormatError(results, `[${this.service.getFQDN()}] Failed to send ${this.goodbye? "goodbye": "announcement"} requests`));
        this.promiseReject!(new Error(`${this.goodbye? "Goodbye": "Announcement"} failed as of socket errors!`, { cause: results }));
        return; // all failed => thus announcement failed
      }

      if (failRatio > 0) {
        // some queries on some interfaces failed, but not all. We log that but consider that to be a success
        // at this point we are not responsible for removing stale network interfaces or something
        debug(SendResultFormatError(results, `Some of the ${this.goodbye? "goodbye": "announcement"} requests for '${this.service.getFQDN()}' encountered an error`));
        // SEE no return here
      }

      // A cancelled announcer must not arm its timer again: the next repetition would announce the service after whatever cancelled it, a goodbye included.
      if (this.cancelled) {
        debug("[%s] The %s was cancelled while a packet was being sent. Stopping.", this.service.getFQDN(), this.goodbye? "goodbye": "announcement");
        return;
      }

      // A service that left ANNOUNCING without cancelling its announcer has moved on all the same, so the announcement settles as a cancelled one does. Every
      // way out of a send settles the promise, as an end() or a shutdown() may be waiting on it.
      if (this.service.serviceState !== ServiceState.ANNOUNCING) {
        debug("[%s] Service is no longer in announcing state. Stopping. (Received %s)", this.service.getFQDN(), this.service.serviceState);
        this.promiseReject!(Announcer.CANCEL_REASON);
        return;
      }

      this.sentAnnouncements++;
      if (this.sentAnnouncements >= this.repetitions) {
        this.promiseResolve!();
      } else {
        this.timer = setTimeout(this.sendAnnouncement.bind(this), this.nextInterval);
        this.timer.unref();

        this.nextAnnouncementTime = Date.now() + this.nextInterval;
        this.nextInterval *= this.announceIntervalIncreaseFactor;
      }
    });
  }

  // The service's own records, read at every packet. The A and AAAA records are added when sending, as which ones depends on the interface sent on.
  private serviceRecords(): ResourceRecord[] {
    const records = [
      this.service.ptrRecord(), ...this.service.subtypePtrRecords(),
      this.service.srvRecord(), this.service.txtRecord(),
    ];

    if (this.goodbye) {
      for (const record of records) {
        record.ttl = 0; // setting ttl to zero to indicate "goodbye"
      }
    } else {
      records.push(this.service.metaQueryPtrRecord());
    }

    return records;
  }

  private static sendResponseAddingAddressRecords(server: MDNSServer, service: CiaoService, records: ResourceRecord[], goodbye: boolean,
    keepAddressRecords = false): Promise<TimedSendResult[]> {
    return Announcer.sendOnEachInterface(server, service, interfaceName => {
      const answer: ResourceRecord[] = records.concat([]);

      // a goodbye for the address records would make every querier forget the hostname,
      // while another service of this responder is still reachable under it
      const aRecord = keepAddressRecords? undefined: service.aRecord(interfaceName);
      const aaaaRecord = keepAddressRecords? undefined: service.aaaaRecord(interfaceName);
      const aaaaRoutableRecord = keepAddressRecords? undefined: service.aaaaRoutableRecord(interfaceName);
      const aaaaUniqueLocalRecord = keepAddressRecords? undefined: service.aaaaUniqueLocalRecord(interfaceName);
      // The address NSEC lists the address types this interface carries, and none exists where it carries neither.
      const nsecRecord = keepAddressRecords? undefined: service.addressNSECRecord(interfaceName);
      const serviceNsecRecord = service.serviceNSECRecord();

      if (aRecord) {
        if (goodbye) {
          aRecord.ttl = 0;
        }
        answer.push(aRecord);
      }

      if (aaaaRecord) {
        if (goodbye) {
          aaaaRecord.ttl = 0;
        }
        answer.push(aaaaRecord);
      }
      if (aaaaRoutableRecord) {
        if (goodbye) {
          aaaaRoutableRecord.ttl = 0;
        }
        answer.push(aaaaRoutableRecord);
      }
      if (aaaaUniqueLocalRecord) {
        if (goodbye) {
          aaaaUniqueLocalRecord.ttl = 0;
        }
        answer.push(aaaaUniqueLocalRecord);
      }

      if (goodbye) {
        if (nsecRecord) {
          nsecRecord.ttl = 0;
        }
        serviceNsecRecord.ttl = 0;
      }

      const additionals: ResourceRecord[] = [];
      if (nsecRecord) {
        additionals.push(nsecRecord);
      }
      additionals.push(serviceNsecRecord);

      return { answers: answer, additionals: additionals };
    });
  }

  // Sends the records on every socket whose interface the service is advertised on, asking for them with the interface's own name, which the address records
  // are keyed by, and not its IPv6 socket's ("<name>/6").
  private static sendOnEachInterface(server: MDNSServer, service: CiaoService, recordsFor: (interfaceName: InterfaceName) => DNSResponseDefinition):
  Promise<TimedSendResult[]> {
    const promises: Promise<TimedSendResult>[] = [];

    for (const name of server.getBoundInterfaceNames()) {
      if (!service.advertisesOnInterface(name)) {
        continue;
      }

      // The packets of one socket go out back to back, as the parts of a unique record set must (RFC 6762 10.2), and each answers for itself with a result.
      for (const packet of DNSPacket.createDNSResponsePacketsFromRRSet(recordsFor(name.endsWith("/6") ? name.slice(0, -2) : name))) {
        // server.send synchronously throws InterfaceNotFoundError when the socket
        // for `name` is removed between the getBoundInterfaceNames snapshot and
        // here (network change races). Wrap in try/catch so the throw becomes a
        // rejected SendResult instead of propagating out of the setTimeout
        // callback in sendAnnouncement and crashing the process.
        let sendPromise: Promise<TimedSendResult>;
        try {
          sendPromise = server.send(packet, name);
        } catch (error) {
          sendPromise = Promise.resolve<TimedSendResult>({
            status: "rejected",
            interface: name,
            reason: toError(error),
          });
        }

        promises.push(withSendTimeout(sendPromise, name));
      }
    }

    return Promise.all(promises);
  }

}
