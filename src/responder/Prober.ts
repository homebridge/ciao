import assert from "assert";
import createDebug from "debug";
import type { CiaoService } from "../CiaoService.ts";
import type { DNSPacket } from "../coder/DNSPacket.ts";
import { QType } from "../coder/dns-constants.ts";
import { Question } from "../coder/Question.ts";
import type { ResourceRecord } from "../coder/ResourceRecord.ts";
import type { EndpointInfo, MDNSServer, TimedSendResult } from "../MDNSServer.ts";
import { broadcastFailure, SendResultFormatError } from "../MDNSServer.ts";
import type { Responder } from "../Responder.ts";
import { ServiceState } from "../ServiceState.ts";
import { toError } from "../util/errors.ts";
import * as tiebreaking from "../util/tiebreaking.ts";
import { rrComparator, TiebreakingResult } from "../util/tiebreaking.ts";

type Timeout = NodeJS.Timeout;

const PROBE_INTERVAL = 250; // 250ms as defined in RFC 6762 8.1.
const LIMITED_PROBE_INTERVAL = 1000;
const debug = createDebug("ciao:Prober");

/**
 * This class is used to execute the probing process for a given service as defined
 * in RFC 6762 8.1.
 * This ensures that we advertise the service under a unique name.
 * It also provides a conflict resolution algorithm if multiple clients probing
 * for the same name are detected.
 */
export class Prober {

  public static readonly CANCEL_REASON = "CIAO PROBING CANCELLED";

  private readonly responder: Responder;
  private readonly server: MDNSServer;
  private readonly service: CiaoService;

  private records: ResourceRecord[] = [];

  private timer?: Timeout;
  private currentInterval: number = PROBE_INTERVAL;
  private promiseResolve?: (value?: void | PromiseLike<void>) => void;
  private promiseReject?: (reason?: unknown) => void;

  private sentFirstProbeQuery = false; // we MUST ignore responses received BEFORE the first probe is sent
  private sentQueriesForCurrentTry = 0;
  private sentQueries = 0;
  /**
   * Numbers the current probing attempt. An attempt ends when it succeeds or fails, and early by a cancel, a lost tiebreak, a rename or {@link startOver}, and
   * every ending goes through {@link clear}, which moves the number on. Each probe query captures the number before it is sent, and a query whose send resolves
   * after its attempt has ended must not re-arm the timer: whatever ended the attempt owns the Prober by then, and the service state alone cannot tell, as
   * the service is still probing after all but the cancel, and can be probing again under a new Prober after that.
   */
  private attempt = 0;

  constructor(responder: Responder, server: MDNSServer, service: CiaoService) {
    assert(responder, "responder must be defined");
    assert(server, "server must be defined");
    assert(service, "service must be defined");
    this.responder = responder;
    this.server = server;
    this.service = service;
  }

  public getService(): CiaoService {
    return this.service;
  }

  /**
   * This method is called to start the actual probing process.
   * Once the service is considered unique on the network and can be announced the promise returns.
   * While probing multiple name changes can happen
   *
   * @returns a promise which returns when the service is considered unique on the network
   */
  public probe(): Promise<void> {
    /*
     * Probing is basically the following process: We send three "probe" queries to check
     * if the desired service name is already on the network.
     * The request are sent with a delay of 250ms between them and the first
     * request starting with a random delay.
     * If we don't receive any response to our requests we consider the probing to be successful
     * and continue with announcing our service.
     */

    debug("Starting to probe for '%s'...", this.service.getFQDN());

    return new Promise((resolve, reject) => {
      this.promiseResolve = resolve;
      this.promiseReject = reject;

      this.awaitFirstQuery();
    });
  }

  // RFC 6762 8.1. The first query waits a random time, so that hosts that one event set off, such as a link that came up among them, do not all probe at once.
  private awaitFirstQuery(): void {
    this.timer = setTimeout(this.sendProbeRequest.bind(this), Math.random() * PROBE_INTERVAL);
    this.timer.unref();
  }

  /**
   * Probes again from the first query, for a change of the network that the queries sent so far did not take in. The promise of {@link probe} stays pending
   * meanwhile.
   *
   * While no query of the attempt is out there is nothing to repeat, as the first one goes out on every interface with the records of that moment. The wait ahead of it
   * is then left as it is, because the second after a lost tiebreak (RFC 6762 8.2) is not to be cut short.
   */
  public startOver(): void {
    if (this.timer && this.sentQueriesForCurrentTry === 0) {
      return;
    }

    debug("Probing for '%s' starts over for a change of the network", this.service.getFQDN());
    this.clear();
    this.awaitFirstQuery();
  }

  public cancel(): void {
    this.clear();

    this.promiseReject!(Prober.CANCEL_REASON);
  }

  private clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }

    // Every attempt ends here, so a probe query still in flight finds the number moved on once its send resolves.
    this.attempt++;

    // reset all values to default (so the Prober can be reused if it wasn't successful)
    this.sentFirstProbeQuery = false;
    this.sentQueriesForCurrentTry = 0;
  }

  /**
   * End the current ongoing probing requests. If
   * @param success
   */
  private endProbing(success: boolean): void {
    // reset all values to default (so the Prober can be reused if it wasn't successful)
    this.clear();

    if (success) {
      debug("Probing for '%s' finished successfully", this.service.getFQDN());
      this.promiseResolve!();

      this.service.informAboutNameUpdates();
    }
  }

  private sendProbeRequest(): void {
    // The query is on its way from here on, so what starts the probe over has one to repeat.
    this.timer = undefined;

    if (this.sentQueriesForCurrentTry === 0) { // this is the first query sent, init some stuff
      // RFC 6762 8.2. When a host is probing for a group of related records with the same
      //    name (e.g., the SRV and TXT record describing a DNS-SD service), only
      //    a single question need be placed in the Question Section, since query
      //    type "ANY" (255) is used, which will elicit answers for all records
      //    with that name.  However, for tiebreaking to work correctly in all
      //    cases, the Authority Section must contain *all* the records and
      //    proposed rdata being probed for uniqueness.

      // It states all records, every A and AAAA record among them, though some are of no use on the interface a probe goes out on. The probe is then one
      // packet for every interface, and a tiebreak (RFC 6762 8.2) compares the same records whichever interface another host's probe is heard on.
      this.records = [
        this.service.srvRecord(), this.service.txtRecord(),
        this.service.ptrRecord(), ...this.service.subtypePtrRecords(),
        ...this.service.allAddressRecords(),
      ].sort(rrComparator); // we sort them for the tiebreaking algorithm
      this.records.forEach(record => record.flushFlag = false);
    }

    if (this.sentQueriesForCurrentTry >= 3) {
      // we sent three requests, and it seems like we weren't canceled, so we have a success right here
      this.endProbing(true);
      return;
    }

    if (this.sentQueries >= 15) {
      this.currentInterval = LIMITED_PROBE_INTERVAL;
    }

    debug("Sending prober query number %d for '%s'...", this.sentQueriesForCurrentTry + 1, this.service.getFQDN());

    assert(this.records.length > 0, "Tried sending probing request for zero record length!");

    const questions = [
      // probes SHOULD be sent with unicast response flag as of the RFC
      // MDNServer might overwrite the QU flag to false, as we can't use unicast if there is another responder on the machine
      new Question(this.service.getFQDN(), QType.ANY, true),
      new Question(this.service.getHostname(), QType.ANY, true),
    ];

    const attempt = this.attempt;

    // sendQueryBroadcast builds and encodes the packet synchronously, so a probe
    // query too big to fit an MTU-sized packet (a long TXT record plus subtype PTRs
    // plus one address record per interface adds up) throws right here rather than
    // rejecting. This runs from a setTimeout callback, so an escaping throw is an
    // uncaught exception that takes the whole host process down instead of failing
    // just this probe. Same reasoning as the try/catch in Announcer's send path.
    let broadcast: Promise<TimedSendResult[]>;
    try {
      broadcast = this.server.sendQueryBroadcast({
        questions: questions,
        // TODO certified homekit accessories only include the main service PTR record
        authorities: this.records, // include records we want to announce in authorities to support Simultaneous Probe Tiebreaking (RFC 6762 8.2.)
      }, this.service);
    } catch (error) {
      // debug: this rejects the probe, and the Responder logs and retries it - the console
      // does not need the same failure twice (homebridge/ciao#72)
      debug(`Failed to build probe queries for '${this.service.getFQDN()}': ${error instanceof Error? error.message: String(error)}`);
      this.endProbing(false);
      this.promiseReject!(toError(error));
      return;
    }

    broadcast.then(results => {
      // A query whose attempt has ended belongs to nothing still running, so it stops before its results are read: re-arming here would start a second
      // timer beside the one the ending path armed, and a failure it met would reject the attempt running in its place.
      if (attempt !== this.attempt || this.service.serviceState !== ServiceState.PROBING) {
        debug("The probing attempt for '%s' this query belonged to has ended, or the service is no longer probing. Stopping.", this.service.getFQDN());
        return;
      }

      if (!this.server.reachedNetwork(results)) {
        // The console hears nothing of it here, as the Responder logs the failure and retries it (homebridge/ciao#72).
        this.endProbing(false);
        this.promiseReject!(broadcastFailure("The probe", results));
        return;
      }

      if (results.some(({ status }) => status !== "fulfilled")) {
        // some queries on some interfaces failed, but not all. We log that but consider that to be a success
        // at this point we are not responsible for removing stale network interfaces or something

        debug(SendResultFormatError(results, `Some of the probe queries for '${this.service.getFQDN()}' encountered an error`));
        // SEE no return here
      }

      this.sentFirstProbeQuery = true;
      this.sentQueriesForCurrentTry++;
      this.sentQueries++;

      this.timer = setTimeout(this.sendProbeRequest.bind(this), this.currentInterval);
      this.timer.unref();

      this.checkLocalConflicts();
    }).catch(error => {
      // Terminal handler. endProbing(true) emits 'name-change' to the consumer, and a
      // throwing consumer listener would otherwise become an unhandled rejection with
      // no caller to catch it - there is none, this chain is started from a timer.
      console.error(`Probing for '${this.service.getFQDN()}' failed unexpectedly: ${error?.message ?? error}`);
    });
  }

  private checkLocalConflicts() {
    let containsAnswer = false;
    for (const service of this.responder.getAnnouncedServices()) {
      // services of this responder may share a hostname, as long as they publish the same addresses for it (#20)
      if (service.getLowerCasedFQDN() === this.service.getLowerCasedFQDN()
        || service.getLowerCasedHostname() === this.service.getLowerCasedHostname() && !service.sharesAddressRecordsWith(this.service)) {
        containsAnswer = true;
        break;
      }
    }

    if (containsAnswer) {
      debug("Probing for '%s' failed as of local service. Doing a name change", this.service.getFQDN());
      this.handleNameChange();
    }
  }

  handleResponse(packet: DNSPacket, endpoint: EndpointInfo): void {
    if (!this.sentFirstProbeQuery || !this.service.advertisesOnInterface(endpoint.interface)) {
      return;
    }

    // A record with a ttl of zero is a goodbye (RFC 6762 10.1): its sender is giving the name up, not holding it, so it answers no probe.
    const holdsProbedName = (record: ResourceRecord): boolean => record.ttl !== 0
      && (record.getLowerCasedName() === this.service.getLowerCasedFQDN() || record.getLowerCasedName() === this.service.getLowerCasedHostname());

    let containsAnswer = false;
    // search answers and additionals for answers to our probe queries
    for (const record of packet.answers.values()) {
      if (holdsProbedName(record)) {
        containsAnswer = true;
        break;
      }
    }
    for (const record of packet.additionals.values()) {
      if (holdsProbedName(record)) {
        containsAnswer = true;
        break;
      }
    }

    if (containsAnswer) { // abort and cancel probes
      debug("Probing for '%s' failed. Doing a name change", this.service.getFQDN());
      this.handleNameChange();
    }
  }

  private handleNameChange() {
    this.endProbing(false); // reset the prober
    this.service.serviceState = ServiceState.UNANNOUNCED;

    try {
      this.service.incrementName();
    } catch (error) {
      /* A rename no prefix of the name fits throws with the service unchanged. The probe is rejected with it, as the catch around the query build rejects
       * a probe, so the Responder retries the advertisement and the ones queued behind it move on, where a throw escaping here would leave the probe
       * pending and the queue waiting on it. The service stays UNANNOUNCED, as the Responder holds a service whose probe rejected.
       */
      debug("Failed to rename '%s' after a conflict: %s", this.service.getFQDN(), error instanceof Error? error.message: String(error));
      this.promiseReject!(toError(error));
      return;
    }

    this.service.serviceState = ServiceState.PROBING;

    this.timer = setTimeout(this.sendProbeRequest.bind(this), 1000);
    this.timer.unref();
  }

  handleQuery(packet: DNSPacket, endpoint: EndpointInfo): void {
    if (!this.sentFirstProbeQuery || !this.service.advertisesOnInterface(endpoint.interface)) {
      return;
    }

    // if we are currently probing and receiving a query which is also a probing query
    // which matches the desired name we run the tiebreaking algorithm to decide on the winner
    let needsTiebreaking = false;
    for (const question of packet.questions.values()) {
      if (question.getLowerCasedName() === this.service.getLowerCasedFQDN() || question.getLowerCasedName() === this.service.getLowerCasedHostname()) {
        needsTiebreaking = true;
        break;
      }
    }


    if (needsTiebreaking) {
      this.doTiebreaking(packet);
    }
  }

  private doTiebreaking(packet: DNSPacket): void {
    if (!this.sentFirstProbeQuery) { // ignore queries if we are not sending
      return;
    }

    // first of all check if the contents of authorities answers our query
    let conflict = packet.authorities.size === 0;
    for (const record of packet.authorities.values()) {
      if (record.getLowerCasedName() === this.service.getLowerCasedFQDN() || record.getLowerCasedName() === this.service.getLowerCasedHostname()) {
        conflict = true;
        break;
      }
    }
    if (!conflict) {
      return;
    }
    // now run the actual tiebreaking algorithm to decide the winner

    // A tiebreak is run for another host's probe alone, as the server hands us none of our own packets while it knows them.

    // first of all build our own records
    const answers = this.records; // already sorted
    const opponent = Array.from(packet.authorities.values()).sort(tiebreaking.rrComparator);

    const result = tiebreaking.runTiebreaking(answers, opponent);

    if (result === TiebreakingResult.HOST) {
      debug("'%s' won the tiebreak. We gonna ignore the other probing request!", this.service.getFQDN());
    } else if (result === TiebreakingResult.OPPONENT) {
      debug("'%s' lost the tiebreak. We are waiting a second and try to probe again...", this.service.getFQDN());

      this.endProbing(false); // cancel the current probing

      // wait 1 second and probe again (this is to guard against stale probe packets)
      // If it wasn't a stale probe packet, the other host will correctly respond to our probe queries by then
      this.timer = setTimeout(this.sendProbeRequest.bind(this), 1000);
      this.timer.unref();
    }
    // Otherwise it is a tie: both sides hold exactly the same records, so there is no conflict (RFC 6762 8.2.1). A probe of our own that comes back once the
    // server has forgotten it ends here too, so a tie is not logged.
  }

}
