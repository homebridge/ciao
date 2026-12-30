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
  broadcastFailure,
  isFaultToReport,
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
   * The names a goodbye withdraws the records of (RFC 6762 10.1), in lower case: the instance name of the service, with the pointers that lead to it, its hostname, or
   * both. Without it the records are announced.
   */
  goodbye?: ReadonlySet<string>;
  /**
   * The records of an update (RFC 6762 8.4), asked for at every packet, so each carries them as they are by then. Without it every record of the service is
   * announced. With it, a packet that leaves while every record is owed once more carries them all (see {@link CiaoService.restoreOwed}).
   */
  changedRecords?: () => DNSResponseDefinition;
  /**
   * Whether an announcement of every record carries the pointer to the service's type (RFC 6763 9) on an interface, asked for at every packet. Without it each does.
   */
  carriesType?: (interfaceName: InterfaceName) => boolean;
  /**
   * If set to true, the service is announced already and stays so whatever comes of this announcement.
   */
  staysAnnounced?: boolean;
  /**
   * If set to true, the first packet leaves no sooner than a second after the last one that announced the service.
   */
  waitOutSecond?: boolean;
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
  /**
   * The milliseconds between two multicasts of a record on an interface, as RFC 6762 6 has one no more than once a second.
   */
  public static readonly RECORD_INTERVAL = 1000;

  private readonly server: MDNSServer;
  private readonly service: CiaoService;

  private readonly repetitions: number = 1;
  private readonly announceIntervalIncreaseFactor = 2; // RFC states a factor of AT LEAST two (could be higher as it seems)
  private readonly goodbye?: ReadonlySet<string>;
  private readonly changedRecords?: () => DNSResponseDefinition;
  private readonly carriesType?: (interfaceName: InterfaceName) => boolean;
  private readonly staysAnnounced: boolean = false;
  private readonly waitOutSecond: boolean = false;

  private timer?: Timeout;
  private promise?: Promise<void>;
  private promiseResolve?: (value?: void | PromiseLike<void>) => void;
  private promiseReject?: (reason?: unknown) => void;

  /**
   * Set by {@link cancel}. A send still in flight when the announcer is cancelled resolves later, and by then the service can be ANNOUNCING again under the
   * announcer that took over, the goodbye of an {@link CiaoService.end} above all, so the service state alone cannot tell the send that it is stale.
   */
  private cancelled = false;
  // Whether a packet of this announcement reached a network.
  private reachedNetwork = false;
  private sentAnnouncements = 0;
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
      if (options.staysAnnounced) {
        this.staysAnnounced = true;
      }
      if (options.waitOutSecond) {
        this.waitOutSecond = true;
      }
      this.goodbye = options.goodbye;
      this.changedRecords = options.changedRecords;
      this.carriesType = options.carriesType;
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

      // A goodbye leaves in this same call. Were it to wait for a timer, a claim heard meanwhile would come too late for the names it was given, and its packets would
      // take the records of the host that made the claim out of every cache (RFC 6762 10.2).
      if (this.goodbye) {
        this.sendAnnouncement();
        return;
      }

      // A system clock that was set back shows the last packet as still to come, and the wait is then a second, and not as long as the clock went back.
      const wait = this.waitOutSecond
        ? Math.min(Math.max(this.service.lastAnnouncedAt + Announcer.RECORD_INTERVAL - Date.now(), 0), Announcer.RECORD_INTERVAL)
        : 0;

      this.timer = setTimeout(this.sendAnnouncement.bind(this), wait);
      this.timer.unref();

      this.nextAnnouncementTime = Date.now() + wait;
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

  public async awaitAnnouncement(): Promise<void> {
    await this.promise;
  }

  public isSendingGoodbye(): boolean {
    return this.goodbye !== undefined;
  }

  /**
   * Whether a packet of this announcement has reached a network, as the server counts one: off the loopback, or on it where the loopback was all there was to send on.
   */
  public hasReachedNetwork(): boolean {
    return this.reachedNetwork;
  }

  /**
   * Whether this announcement is the step of an update that has changed records of its own to tell. One of its packets can carry every record of the service all the
   * same, as it does while those are owed once more.
   */
  public isAnnouncingUpdate(): boolean {
    return this.changedRecords !== undefined;
  }

  /**
   * Whether this announcement is the one packet that tells the records of an announced service once more, and not a step, each packet of which other hosts are owed.
   */
  public isRestoringRecords(): boolean {
    return this.staysAnnounced && this.repetitions === 1;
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

    // A packet of an update carries every record while those are owed once more. The first packet of a step that did not wait out the second leaves them to the next one,
    // a second later, as the last packet of every record can have left a moment ago (RFC 6762 6).
    const restoresRecords = this.service.restoreOwed && (this.waitOutSecond || this.sentAnnouncements > 0);
    const changedRecords = restoresRecords ? undefined : this.changedRecords;

    // This debt is lowered ahead of the build. What is heard while the packet is on its way is owed another one then, and a packet that cannot be built is reported and
    // leaves nothing owed.
    if (!changedRecords) {
      this.service.restoreOwed = false;
    }

    /* Building the packets throws synchronously when the records cannot be encoded. Those of an announcement are built in a setTimeout callback, where an escaping throw
     * is an uncaught exception that ends the host process, and those of a goodbye in the call that withdraws the service. So the throw rejects the promise of either
     * instead, which ends the step where it stands. It goes to debug alone, as the rejection tells the Responder, which retries an announcement that follows a probe and
     * reports any other.
     */
    let sending: Promise<TimedSendResult[]>;
    try {
      sending = Announcer.sendOnEachInterface(this.server, this.service, changedRecords ?? (name => this.recordsFor(name)));
    } catch (error) {
      debug(`[${this.service.getFQDN()}] Failed to build the ${this.goodbye? "goodbye": "announcement"}: ${error instanceof Error? error.message: String(error)}`);
      this.promiseReject!(toError(error));
      return;
    }

    if (!this.goodbye) {
      this.service.lastAnnouncedAt = Date.now();
    }

    /* The packets have just taken the TXT set as it stands, and those of a step for every record the addresses as well. The first of a step to reach a network pays what
     * is owed for them. The debt is lowered ahead of the send, as a change made from here on is owed a step of its own, and when no packet reached one the Responder
     * raises it again or announces the service anew. A step is at least two responses (RFC 6762 8.3), so the single packet that tells the records once more settles
     * nothing, and neither does a packet of every record in the step of a TXT set for an address that went meanwhile, which has a step of its own coming.
     */
    if (!this.reachedNetwork && this.repetitions > 1) {
      this.service.txtUnannounced = false;
      if (!this.changedRecords) {
        this.service.addressesUnannounced = false;
      }
    }

    sending.then(results => {
      this.sentAnnouncements++;
      this.reachedNetwork ||= this.server.reachedNetwork(results);

      const complete = this.sentAnnouncements >= this.repetitions;

      // A step goes on past a packet that reached no network, as one of those after it may, and fails with its last when none did. A goodbye that found no network
      // settles as one that was sent, as there is nobody to withdraw the records from. One that met a fault did not get through.
      if (complete && !this.reachedNetwork && (!this.goodbye || results.some(isFaultToReport))) {
        // The console hears nothing of it here, as the Responder retries or reports the failure (homebridge/ciao#72).
        this.promiseReject!(broadcastFailure(this.goodbye? "The goodbye": "The announcement", results));
        return;
      }

      if (results.some(({ status }) => status !== "fulfilled")) {
        // A packet that failed on one interface or on all of them ends nothing by itself, so it is logged and no more. Removing a stale interface is not up to us.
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

      if (complete) {
        this.promiseResolve!();
      } else {
        this.timer = setTimeout(this.sendAnnouncement.bind(this), this.nextInterval);
        this.timer.unref();

        this.nextAnnouncementTime = Date.now() + this.nextInterval;
        this.nextInterval *= this.announceIntervalIncreaseFactor;
      }
    });
  }

  /* The records of the service for an interface, read at every packet. An announcement states them all, with the pointer to the service's type where it carries that, and
   * a goodbye those under the names it withdraws, each with a ttl of zero.
   */
  private recordsFor(interfaceName: InterfaceName): DNSResponseDefinition {
    const { goodbye, service } = this;
    const statesInstance = goodbye?.has(service.getLowerCasedFQDN()) ?? true;
    const statesHostname = goodbye?.has(service.getLowerCasedHostname()) ?? true;
    const answers: ResourceRecord[] = [];
    const additionals: ResourceRecord[] = [];

    if (statesInstance) {
      answers.push(service.ptrRecord(), ...service.subtypePtrRecords(), service.srvRecord(), service.txtRecord());
    }

    if (!goodbye && (this.carriesType?.(interfaceName) ?? true)) {
      answers.push(service.metaQueryPtrRecord());
    }

    if (statesHostname) {
      const addresses = [
        service.aRecord(interfaceName), service.aaaaRecord(interfaceName), service.aaaaRoutableRecord(interfaceName), service.aaaaUniqueLocalRecord(interfaceName),
      ];
      const addressNSEC = service.addressNSECRecord(interfaceName);

      answers.push(...addresses.filter(record => record !== undefined));

      // The address NSEC lists the address types this interface carries, and none exists where it carries neither.
      if (addressNSEC) {
        additionals.push(addressNSEC);
      }
    }

    if (statesInstance) {
      additionals.push(service.serviceNSECRecord());
    }

    if (goodbye) {
      for (const record of [ ...answers, ...additionals ]) {
        record.ttl = 0;
      }
    }

    return { answers, additionals };
  }

  // Sends the records on every socket called for where the service is advertised, asking for them with the interface's own name, which the address records
  // are keyed by, and not its IPv6 socket's ("<name>/6").
  private static sendOnEachInterface(server: MDNSServer, service: CiaoService, recordsFor: (interfaceName: InterfaceName) => DNSResponseDefinition):
  Promise<TimedSendResult[]> {
    const promises: Promise<TimedSendResult>[] = [];

    for (const name of server.socketNamesFor(service)) {
      const records = recordsFor(name.endsWith("/6") ? name.slice(0, -2) : name);

      // A goodbye for the hostname alone has nothing to say on an interface the service has no address on.
      if (records.answers.length === 0) {
        continue;
      }

      // The packets of one socket go out back to back, as the parts of a unique record set must (RFC 6762 10.2), and each answers for itself with a result.
      for (const packet of DNSPacket.createDNSResponsePacketsFromRRSet(records)) {
        // server.send throws InterfaceNotFoundError for a socket that is called for and not open. The throw becomes a rejected SendResult here, as any other send that
        // fails has one, so the packets for the sockets after it leave all the same.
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
