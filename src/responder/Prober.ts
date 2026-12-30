import assert from "assert";
import createDebug from "debug";
import type { CiaoService } from "../CiaoService.ts";
import { QType } from "../coder/dns-constants.ts";
import { Question } from "../coder/Question.ts";
import type { ResourceRecord } from "../coder/ResourceRecord.ts";
import type { MDNSServer, TimedSendResult } from "../MDNSServer.ts";
import { broadcastFailure, SendResultFormatError } from "../MDNSServer.ts";
import type { InterfaceName } from "../NetworkManager.ts";
import type { Responder } from "../Responder.ts";
import { ServiceState } from "../ServiceState.ts";
import { errorMessage, toError } from "../util/errors.ts";
import { runTiebreaking, TiebreakingResult } from "../util/tiebreaking.ts";

type Timeout = NodeJS.Timeout;

const PROBE_INTERVAL = 250; // 250ms as defined in RFC 6762 8.1.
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

  private timer?: Timeout;
  private promiseResolve?: (value?: void | PromiseLike<void>) => void;
  private promiseReject?: (reason?: unknown) => void;

  private sentFirstProbeQuery = false; // we MUST ignore responses received BEFORE the first probe is sent
  private sentQueriesForCurrentTry = 0;
  /**
   * Numbers the current probing attempt. An attempt ends when it succeeds or fails, and early by a cancel, {@link pause}, a rename or {@link startOver}, and
   * every ending goes through {@link clear}, which moves the number on. Each probe query captures the number before it is sent, and a query whose send resolves
   * after its attempt has ended must not re-arm the timer: whatever ended the attempt owns the Prober by then, and the service state alone cannot tell, as
   * the service is still probing after all but the cancel, and can be probing again under a new Prober after that.
   */
  private attempt = 0;
  /**
   * Whether a response has claimed a name of the service since it took the names it carries (see {@link handleClaim}). It stands for both names, as a host that holds
   * both can tell of them in two responses, and each is not to cost a wait of its own.
   */
  private claimedBefore = false;

  constructor(responder: Responder, server: MDNSServer, service: CiaoService) {
    assert(responder, "responder must be defined");
    assert(server, "server must be defined");
    assert(service, "service must be defined");
    this.responder = responder;
    this.server = server;
    this.service = service;
  }

  /**
   * Whether a query of the current attempt has left this host.
   */
  public hasAsked(): boolean {
    return this.sentFirstProbeQuery;
  }

  /**
   * Whether a timer stands, for the next query or the next attempt. Once the probe has succeeded none does, unless {@link startOver} has begun another attempt.
   */
  public isWaiting(): boolean {
    return this.timer !== undefined;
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

      this.beginAttemptAfter(0);
    });
  }

  /* Begins an attempt once the wait given is over, and a random time after that (RFC 6762 8.1), so that hosts that one event set off, such as a link that came up among
   * them, do not all probe at once. Two hosts whose probes crossed and that each lost a name to the other are such hosts as well: both wait a second, and with nothing
   * random after it their probes would cross again, for good. Each service of a host waits a time of its own, which spreads the packets of that host.
   *
   * Every attempt comes by here ahead of its first query, whatever it waits for, so this is where a Responder whose services met too many conflicts holds it back. It
   * asks for that pause once. An attempt that has waited it out has kept the five seconds RFC 6762 8.1 wants ahead of it, and were it to ask again, a service that
   * nobody contests would wait for as long as others of the Responder go on being contested.
   */
  private beginAttemptAfter(milliseconds: number): void {
    this.timer = setTimeout(() => {
      const pause = this.responder.conflictRate.pause();

      if (pause > 0) {
        debug("Probing for '%s' waits %d ms, as the services of its Responder met too many conflicts", this.service.getFQDN(), pause);
        this.timer = setTimeout(this.sendProbeRequest.bind(this), pause + Math.random() * PROBE_INTERVAL).unref();
        return;
      }

      this.sendProbeRequest();
    }, milliseconds + Math.random() * PROBE_INTERVAL).unref();
  }

  /**
   * Probes again from the first query, for a change of the network that the queries sent so far did not take in. The promise of {@link probe} stays pending
   * meanwhile.
   *
   * While no query of the attempt is out there is nothing to repeat, as the first one goes out on every interface with the records of that moment. The wait ahead of it
   * is then left as it is, because the second that follows a lost tiebreak (RFC 6762 8.2) or a claim is not to be cut short.
   */
  public startOver(): void {
    if (this.timer && this.sentQueriesForCurrentTry === 0) {
      return;
    }

    debug("Probing for '%s' starts over for a change of the network", this.service.getFQDN());
    this.clear();
    this.beginAttemptAfter(0);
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

    // The next attempt sends all of its queries, and hears nothing ahead of its first.
    this.sentFirstProbeQuery = false;
    this.sentQueriesForCurrentTry = 0;
  }

  /**
   * Ends the current attempt.
   * @param success - Whether the names were found free. The promise of {@link probe} is then settled, and the listeners are told of each name that changed.
   */
  private endProbing(success: boolean): void {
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

    if (this.sentQueriesForCurrentTry >= 3) {
      // we sent three requests, and it seems like we weren't canceled, so we have a success right here
      this.endProbing(true);
      return;
    }

    debug("Sending prober query number %d for '%s'...", this.sentQueriesForCurrentTry + 1, this.service.getFQDN());

    const questions = [
      // probes SHOULD be sent with unicast response flag as of the RFC
      // MDNServer might overwrite the QU flag to false, as we can't use unicast if there is another responder on the machine
      new Question(this.service.getFQDN(), QType.ANY, true),
      new Question(this.service.getHostname(), QType.ANY, true),
    ];

    // RFC 6762 8.2. When a host is probing for a group of related records with the same
    //    name (e.g., the SRV and TXT record describing a DNS-SD service), only
    //    a single question need be placed in the Question Section, since query
    //    type "ANY" (255) is used, which will elicit answers for all records
    //    with that name.  However, for tiebreaking to work correctly in all
    //    cases, the Authority Section must contain *all* the records and
    //    proposed rdata being probed for uniqueness.

    // What it states for each name is for the service to say (see CiaoService's probedRecords). Every address of the service is among it, though some are of no use on
    // the interface a probe goes out on. The probe is then the same on every interface, and a tiebreak (RFC 6762 8.2) compares the same records whichever interface the
    // probe of another host is heard on.
    const authorities = questions.flatMap(question => this.service.probedRecords(question.getLowerCasedName()));

    // The cache-flush bit tells other hosts what to keep of a response (RFC 6762 10.2), and a probe only proposes.
    for (const record of authorities) {
      record.flushFlag = false;
    }

    const attempt = this.attempt;

    // sendQueryBroadcast builds and encodes the packets synchronously, so a hostname
    // with more addresses than fit the 9000 octets a packet may take (RFC 6762 17)
    // throws right here rather than rejecting. This runs from a setTimeout callback,
    // so an escaping throw is an uncaught exception that takes the whole host process
    // down instead of failing just this probe. Same reasoning as the try/catch in
    // Announcer's send path.
    let broadcast: Promise<TimedSendResult[]>;
    try {
      broadcast = this.server.sendQueryBroadcast({
        questions: questions,
        authorities: authorities,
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

      this.timer = setTimeout(this.sendProbeRequest.bind(this), PROBE_INTERVAL);
      this.timer.unref();

      this.checkLocalConflicts();
    }).catch(error => {
      // Terminal handler for what follows the send, such as the check against the other services of the Responder. This chain is started from a timer, so an error
      // has no caller to catch it and would otherwise become an unhandled rejection, which ends the host process.
      console.error(`Probing for '${this.service.getFQDN()}' failed unexpectedly: ${error?.message ?? error}`);
    });
  }

  // The server hands us none of our own packets, so no answer from the network tells of a name that another service of this Responder holds. Each name is asked for by
  // itself, as a service can be ahead of this one for the one and not for the other, and those that are taken are given up together.
  private checkLocalConflicts() {
    const taken = new Set<string>();
    const fqdn = this.service.getLowerCasedFQDN();
    const hostname = this.service.getLowerCasedHostname();

    for (const service of this.responder.getServicesAheadOf(this.service, fqdn)) {
      if (service.getLowerCasedFQDN() === fqdn) {
        taken.add(fqdn);
      }
    }

    for (const service of this.responder.getServicesAheadOf(this.service, hostname)) {
      // services of this responder may share a hostname, as long as they publish the same addresses for it (#20)
      if (service.getLowerCasedHostname() === hostname && !service.sharesAddressRecordsWith(this.service)) {
        taken.add(hostname);
      }
    }

    if (taken.size > 0) {
      debug("Probing for '%s' failed as of local service. Doing a name change", this.service.getFQDN());
      this.giveWay(taken);
    }
  }

  /**
   * Takes a response of another host that claims names of the service. The first one under the names it carries has it wait a second and probe again under the same
   * names, and any further one has it take another in place of each name claimed. A packet can be older than what holds now, one with an address that this host has since
   * given up among them, and a host that does hold a name answers the next probe for it as well. So the service defers to a first claim by its wait and chooses another
   * name at the second one, where RFC 6762 8.1 has it choose at once.
   *
   * What one response says comes once for each socket that heard it. The first copy ends the attempt, so the others find a prober that has not asked.
   *
   * @param claimed - The names the response claims, in lower case.
   * @returns Whether the names are given up.
   */
  public handleClaim(claimed: ReadonlySet<string>): boolean {
    if (this.claimedBefore) {
      this.giveWay(claimed);
      return true;
    }

    this.claimedBefore = true;
    this.pause();
    return false;
  }

  /**
   * Ends the attempt, as another host or another service of this Responder holds a name of the service, and probes again a second later under another name in place of
   * each that is taken. Names that are taken together are given up together, as one left for the next round would cost the service one more second and one more probe.
   *
   * @param taken - The names that are taken, in lower case.
   */
  public giveWay(taken: ReadonlySet<string>): void {
    this.endProbing(false); // reset the prober
    this.service.serviceState = ServiceState.UNANNOUNCED;

    try {
      this.service.incrementName(taken);
    } catch (error) {
      /* A rename no prefix of the name fits throws with the service unchanged. The probe is rejected with it, as the catch around the query build rejects
       * a probe, so the Responder tries the service again, where a throw escaping here would leave the probe pending for good. The service stays
       * UNANNOUNCED, as the Responder holds a service whose probe rejected.
       */
      debug("Failed to rename '%s' after a conflict: %s", this.service.getFQDN(), error instanceof Error? error.message: String(error));
      this.promiseReject!(toError(error));
      return;
    }

    this.service.serviceState = ServiceState.PROBING;
    // Nobody has been heard to claim the name it carries from here on.
    this.claimedBefore = false;

    this.beginAttemptAfter(1000);
  }

  /**
   * Whether the service loses a name to another host that probes for it at the same time (RFC 6762 8.2): the records that host proposes for the name are the later ones.
   * Each name is decided by its own records, so neither has a say in the other.
   *
   * A probe of our own can come back, as other bytes or once the server has forgotten it. While the records of the service are what they were, it states the very same
   * ones, which is a tie and no loss, as is the probe of another service of this Responder for a hostname the two share. One from before an address changed reads as
   * another host's, as nothing in it tells the two apart. It can win, and then costs the service the second that a stale probe is meant to cost.
   *
   * @param asked - The names the other host's packet asks for, in lower case. What it proposes for any other name decides nothing.
   * @param proposed - The records the packet proposes.
   * @param interfaceName - The name of the socket that heard them.
   */
  public losesTo(asked: ReadonlySet<string>, proposed: readonly ResourceRecord[], interfaceName: InterfaceName): boolean {
    return this.service.advertisesOnInterface(interfaceName) && [ this.service.getLowerCasedFQDN(), this.service.getLowerCasedHostname() ].some(name => {
      const theirs = asked.has(name) ? proposed.filter(record => record.getLowerCasedName() === name) : [];

      try {
        return theirs.length > 0 && runTiebreaking(this.service.probedRecords(name), theirs) === TiebreakingResult.OPPONENT;
      } catch (error) {
        /* The records are compared as they would be written, and some that can be read cannot be: each octet of a label that is no UTF-8 is read as a character of three
         * octets, which can carry the label past the 63 it may hold. The name is then left undecided and the probe goes on, so such a record costs this name its
         * tiebreak and nothing else. Should the other host go on as well, the first to announce the name has it.
         */
        debug("The records another host proposes for '%s' cannot be compared: %s", name, errorMessage(error));
        return false;
      }
    });
  }

  /**
   * Ends the attempt and probes again a second later under the same names. The wait guards against a stale packet: another host that does hold a name answers the next
   * queries (RFC 6762 8.2).
   */
  public pause(): void {
    debug("Another host probes for a name of '%s' or claims one. We are waiting a second and try to probe again...", this.service.getFQDN());

    this.endProbing(false);
    this.beginAttemptAfter(1000);
  }

}
