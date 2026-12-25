import assert from "assert";
import createDebug from "debug";
import { setMaxListeners } from "events";
import type {
  PublishCallback,
  ServiceOptions,
  UnpublishCallback,
} from "./CiaoService.ts";
import {
  CiaoService,
  InternalServiceEvent,
  ServiceState,
} from "./CiaoService.ts";
import { DNSPacket } from "./coder/DNSPacket.ts";
import { QClass, QType, RType } from "./coder/dns-constants.ts";
import { Question } from "./coder/Question.ts";
import { AAAARecord } from "./coder/records/AAAARecord.ts";
import { ARecord } from "./coder/records/ARecord.ts";
import type { OPTRecord } from "./coder/records/OPTRecord.ts";
import { PTRRecord } from "./coder/records/PTRRecord.ts";
import { SRVRecord } from "./coder/records/SRVRecord.ts";
import { TXTRecord } from "./coder/records/TXTRecord.ts";
import type { ResourceRecord } from "./coder/ResourceRecord.ts";
import type {
  EndpointInfo,
  MDNSServerOptions,
  NetworkChange,
  PacketHandler,
} from "./MDNSServer.ts";
import { isFaultToReport, MDNSServer } from "./MDNSServer.ts";
import type { InterfaceName } from "./NetworkManager.ts";
import type { AnnouncerOptions } from "./responder/Announcer.ts";
import { Announcer } from "./responder/Announcer.ts";
import { Prober } from "./responder/Prober.ts";
import type { RecordAddMethod } from "./responder/QueryResponse.ts";
import { QueryResponse } from "./responder/QueryResponse.ts";
import type { AnswerState } from "./responder/QueuedResponse.ts";
import { QueuedResponse } from "./responder/QueuedResponse.ts";
import { TruncatedQuery, TruncatedQueryEvent, TruncatedQueryResult } from "./responder/TruncatedQuery.ts";
import { UpdateRate } from "./responder/UpdateRate.ts";
import { ERR_INTERFACE_NOT_FOUND, errorMessage, errorStack, toError } from "./util/errors.ts";
import { sortedInsert } from "./util/sorted-array.ts";
import { SERVICE_TYPE_ENUMERATION_NAME } from "./dns-sd.ts";

type Timeout = NodeJS.Timeout;

const debug = createDebug("ciao:Responder");

const queuedResponseComparator = (a: QueuedResponse, b: QueuedResponse) => {
  return a.estimatedTimeToBeSent - b.estimatedTimeToBeSent;
};

const ConflictType = { // RFC 6762 6.6.
  NO_CONFLICT: 0,
  CONFLICTING_RDATA: 1, // we must do conflict resolution
  CONFLICTING_TTL: 2,
} as const;

type ConflictType = typeof ConflictType[keyof typeof ConflictType];

export type ResponderOptions = {
  /**
   * @private
   */
  periodicBroadcasts?: boolean;
  /**
   * @private
   */
  ignoreUnicastResponseFlag?: boolean;
} & MDNSServerOptions;

/**
 * A Responder instance represents a running MDNSServer and a set of advertised services.
 *
 * It will handle any service related operations, like advertising, sending goodbye packets or sending record updates.
 * It handles answering questions arriving at the multicast address.
 */
export class Responder implements PacketHandler {

  /**
   * @private
   */
  public static readonly SERVICE_TYPE_ENUMERATION_NAME = SERVICE_TYPE_ENUMERATION_NAME;

  private static readonly INSTANCES: Map<string, Responder> = new Map();

  private readonly server: MDNSServer;
  /**
   * The tail of the advertisement queue. It orders the probe steps so that one Prober runs at a time, and it is fulfilled whatever a step did,
   * so the outcome of one advertisement never reaches the next.
   */
  private promiseChain: Promise<void>;
  /**
   * Aborted once the last reference shuts the Responder down. A queued advertisement reads it at its turn and is cancelled, and every delay
   * the Responder waits on settles early when it aborts.
   */
  private readonly shutdownController = new AbortController();

  private refCount = 1;
  private optionsString = "";
  /**
   * The Promise of the {@link shutdown} call that released the last reference, set once the Responder is shut down.
   */
  private shutdownPromise?: Promise<void>;

  /**
   * Announced services is indexed by the {@link dnsLowerCase} if the fqdn (as of RFC 1035 3.1).
   * As soon as the probing step is finished the service is added to the announced services Map.
   */
  private readonly announcedServices: Map<string, CiaoService> = new Map();
  /**
   * The services whose records may be in other hosts' caches, each with the lowercased instance name those records went out under. This is the one answer to
   * whether a service owes a goodbye (RFC 6762 10.1), and the service state cannot give it: a re-probe, a cancelled announcement and a failed one each leave a
   * service UNANNOUNCED while every host that heard its records still holds them.
   *
   * A service enters when its announcement starts and leaves when its goodbye has settled. It leaves without one when a goodbye would name records that are
   * not ours, or not its own, to withdraw: another host has claimed its name (see {@link handleResponse}), another service of this Responder has announced it
   * (see {@link announce}), or the service carries another name than its records do. The services stand in the order they were first announced in, which is the
   * order {@link shutdown} takes them in.
   */
  private readonly servicesWithRecordsOut: Map<CiaoService, string> = new Map();
  /**
   * map representing all our shared PTR records.
   * Typically, we hold stuff like '_services._dns-sd._udp.local' (RFC 6763 9.), '_hap._tcp.local'.
   * Also, pointers for every subtype like '_printer._sub._http._tcp.local' are inserted here.
   *
   * For every pointer we may hold multiple entries (like multiple services can advertise on _hap._tcp.local).
   * The key as well as all values are {@link dnsLowerCase}
   */
  private readonly servicePointer: Map<string, string[]> = new Map();

  /* The attempts to probe or announce a service that failed in a row. A failed attempt is retried every 2 seconds and logged to debug only, as the first
   * retry usually succeeds. At the fifth failure in a row one warning goes to the console, so a service that can never be advertised, such as one whose
   * probe fits no packet or whose interface is not there, is not retried in silence for good. An announcement that gets through starts the count again, and
   * the console hears of it when it heard the warning.
   */
  private static readonly RETRY_WARNING_ATTEMPTS = 5;
  private static readonly failedAttempts: WeakMap<CiaoService, number> = new WeakMap();

  // How long an update waits for further ones, in milliseconds, so a burst of them is announced once.
  private static readonly UPDATE_GATHER_TIME = 50;
  /**
   * The services with an update that waits to be announced, for a changed TXT set or an address that went, each with the timer that ends the wait. The entry outlives
   * its timer while another announcement holds the service, and goes when the update is announced or when the service stops answering (see {@link clearService}).
   */
  private readonly pendingUpdates: Map<CiaoService, Timeout> = new Map();
  /**
   * The rate each service that was updated is held to, kept for as long as the service is, so a service gains no updates by being withdrawn and advertised again.
   */
  private readonly updateRates: WeakMap<CiaoService, UpdateRate> = new WeakMap();

  private readonly truncatedQueries: Map<string, TruncatedQuery> = new Map(); // indexed by <ip>:<port>:<interface>
  private readonly delayedMulticastResponses: QueuedResponse[] = [];
  /**
   * Counts how often a service stopped answering questions. {@link clearService} moves it on, as the one place a service leaves the announced services.
   */
  private departures = 0;

  private currentProber?: Prober;

  private readonly ignoreUnicastResponseFlag?: boolean;
  private broadcastInterval?: Timeout;

  /**
   * Refer to {@link getResponder} in the index file
   *
   * @private should not be used directly. Please use the getResponder method defined in index file.
   */
  public static getResponder(options?: ResponderOptions): Responder {
    const optionsString = options? JSON.stringify(options): "";

    const responder = this.INSTANCES.get(optionsString);
    if (responder) {
      responder.refCount++;
      return responder;
    } else {
      const responder = new Responder(options);
      this.INSTANCES.set(optionsString, responder);
      responder.optionsString = optionsString;
      return responder;
    }
  }

  private constructor(options?: ResponderOptions) {
    // Every pending delay listens on the shutdown signal, and more than ten services retrying at once is a normal day, not a leak, so the default
    // listener cap and its warning do not apply to it.
    setMaxListeners(0, this.shutdownController.signal);

    this.server = new MDNSServer(this, options);

    // The chain starts fulfilled whatever the bind did, as every later link does. A server that is not bound refuses each send, so an advertisement then fails
    // its probe, is retried and warns as any other failing one does.
    this.promiseChain = this.start().catch(error => {
      console.warn(`CIAO: Binding the mDNS sockets failed, so no service is advertised: ${errorMessage(error)}`);
    });

    this.ignoreUnicastResponseFlag = options?.ignoreUnicastResponseFlag;
    if (options?.periodicBroadcasts) {
      this.broadcastInterval = setTimeout(this.handlePeriodicBroadcasts.bind(this), 30000).unref();
    }
  }

  /* One run of the periodic announcement. It runs from a timer, where an escaping throw is an uncaught exception that ends the host process, and it arms the
   * timer of the next run, so a run that fails is logged to debug and the next one is armed as after any other. Only a shutdown ends the runs.
   */
  private handlePeriodicBroadcasts(): void {
    this.broadcastInterval = undefined;

    try {
      this.broadcastAnnouncedServices();
    } catch (error) {
      debug("Sending the periodic announcement failed: %s", errorStack(error));
    }

    if (!this.shutdownController.signal.aborted) {
      this.broadcastInterval = setTimeout(this.handlePeriodicBroadcasts.bind(this), Math.random() * 3000 + 27000).unref();
    }
  }

  private broadcastAnnouncedServices(): void {
    debug("Sending periodic announcement on " + Array.from(this.server.getNetworkManager().getInterfaceMap().keys()).join(", "));

    const boundInterfaceNames = Array.from(this.server.getBoundInterfaceNames());

    // One question per service type that is announced, whatever the type, so the broadcast covers every service and not those of one type alone.
    const questions = Array.from(new Set(Array.from(this.announcedServices.values(), service => service.getTypePTR())),
      typePTR => new Question(typePTR, QType.PTR, false));

    for (const networkInterface of this.server.getNetworkManager().getInterfaceMap().values()) {
      const responses: QueryResponse[] = [];

      for (const question of questions) {
        if (boundInterfaceNames.includes(networkInterface.name)) {
          responses.push(...this.answerQuestion(question, networkInterface.name));
        }
        if (boundInterfaceNames.includes(networkInterface.name + "/6")) {
          responses.push(...this.answerQuestion(question, networkInterface.name + "/6"));
        }
      }

      QueryResponse.combineResponses(responses);

      // The responses go out on the IPv4 socket when it is bound and on the IPv6 socket otherwise. With neither bound there are no responses, so a send
      // never names an absent socket.
      const socketName = boundInterfaceNames.includes(networkInterface.name) ? networkInterface.name : networkInterface.name + "/6";

      for (const response of responses) {
        if (!response.hasAnswers()) {
          continue;
        }

        this.server.sendResponse(response.asPacket(), socketName);
      }
    }
  }

  /**
   * Creates a new CiaoService instance and links it to this Responder instance.
   *
   * @param {ServiceOptions} options - Defines all information about the service which should be created.
   * @returns The newly created {@link CiaoService} instance can be used to advertise and manage the created service.
   */
  public createService(options: ServiceOptions): CiaoService {
    const service = new CiaoService(this.server.getNetworkManager(), options);

    /* An emitter drops what a listener returns, so a rejection of one of these handlers would go unhandled, which ends the host process, and would leave the
     * caller waiting on its callback. The rejection is therefore handed to that callback. The handler runs in the emit itself, and what it throws there reaches
     * the emitter's caller, whose promise rejects with it.
     */
    const settling = (handler: (service: CiaoService, callback: PublishCallback) => Promise<void>) => (callback: PublishCallback): void => {
      handler.call(this, service, callback).catch(error => callback(toError(error)));
    };

    service.on(InternalServiceEvent.PUBLISH, settling(this.advertiseService));
    service.on(InternalServiceEvent.UNPUBLISH, settling(this.unpublishService));
    service.on(InternalServiceEvent.REPUBLISH, settling(this.republishService));
    service.on(InternalServiceEvent.RECORD_UPDATE, this.handleServiceRecordUpdate.bind(this, service));

    return service;
  }

  /**
   * This method should be called when you want to unpublish all service exposed by this Responder.
   * This method SHOULD be called before the node application exists, so any host on the
   * network is informed of the shutdown of this machine.
   * Calling the shutdown method is mandatory for a clean termination (sending goodbye packets).
   *
   * The shutdown method must be called ONCE for every call of {@link getResponder} that returned this instance. A call on a Responder that is already
   * shut down changes nothing and returns the Promise of the call that shut it down.
   *
   * @returns The Promise settles once every goodbye has settled and the server has shut down. It resolves when every goodbye was sent or found no network to
   * go out on. A goodbye fails when no packet of it left off the loopback and at least one send met a fault or timed out, and the Promise then rejects with the
   * first that did, taking the services in the order they were announced. It resolves immediately if any other users have a reference to this Responder instance.
   */
  public shutdown(): Promise<void> {
    // A Responder that is shut down has left INSTANCES, and its options may name a newer Responder there by now, which a second run of the code below would
    // remove from the table while it is in use.
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.refCount--;
    if (this.refCount > 0) {
      return Promise.resolve();
    }

    return (this.shutdownPromise = this.shutdownNow());
  }

  private shutdownNow(): Promise<void> {

    this.shutdownController.abort();

    if (this.currentProber) {
      // A service probed for the first time has no records out, so the withdrawals below pass it over and its prober is cancelled here.
      this.currentProber.cancel();
    }

    if (this.broadcastInterval) {
      clearTimeout(this.broadcastInterval);
    }

    for (const response of this.delayedMulticastResponses) {
      response.cancel();
    }
    this.delayedMulticastResponses.splice(0);

    // A truncated query still waiting for its next packet would be answered from its timer, by a Responder that is shut down by then.
    for (const truncatedQuery of this.truncatedQueries.values()) {
      truncatedQuery.cancel();
    }
    this.truncatedQueries.clear();

    Responder.INSTANCES.delete(this.optionsString);

    debug("Shutting down Responder...");

    // Every service with records out is withdrawn, one caught re-probing or waiting to among them, and one whose goodbye is already being sent joins it.
    const promises: Promise<void>[] = [];
    for (const service of this.servicesWithRecordsOut.keys()) {
      promises.push(this.unpublishService(service));
    }

    // Every goodbye settles before the server shuts down, so one failure never closes the sockets under the goodbyes still being sent, and the first
    // failure is passed on once the server is down.
    return Promise.allSettled(promises).then(results => {
      this.server.shutdown();

      const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failure) {
        return Promise.reject(failure.reason);
      }
    });
  }

  public getAnnouncedServices(): IterableIterator<CiaoService> {
    return this.announcedServices.values();
  }

  private start(): Promise<void> {
    return this.server.bind();
  }

  /* A delay bound to the lifetime of this Responder. Its timer is unref'd, so a pending retry never holds the process open, and shutdown settles it
   * early, so whatever waits on it runs at once and meets the step guard in advertiseService rather than outliving the Responder. A delay asked for
   * after shutdown settles at once for the same reason. It uses the global setTimeout rather than timers/promises, because the tests' fake timers drive
   * only the global one.
   */
  private delay(milliseconds: number): Promise<void> {
    const signal = this.shutdownController.signal;

    return new Promise(resolve => {
      if (signal.aborted) {
        resolve();
        return;
      }

      // The timer and the abort listener each end the delay, and whichever runs first removes the other, so no listener outlives its delay.
      let timer: Timeout | undefined = undefined;
      const settle = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", settle);
        resolve();
      };

      timer = setTimeout(settle, milliseconds).unref();
      signal.addEventListener("abort", settle);
    });
  }

  private static noteFailedAttempt(service: CiaoService, step: "probing" | "announcing", reason: unknown): void {
    const attempts = (Responder.failedAttempts.get(service) ?? 0) + 1;

    Responder.failedAttempts.set(service, attempts);

    if (attempts === Responder.RETRY_WARNING_ATTEMPTS) {
      console.warn(`CIAO: [${service.getFQDN()}] Failed ${step} ${attempts} times in a row, so the service is not advertised. `
        + `It is retried every 2 seconds. Last reason: ${errorMessage(reason)}`);
    }
  }

  /* Ends the count of the failures in a row once the service is announced, and tells the console so when it was told of them. An announcement that was cancelled has
   * given way to another, which goes on with the count, or to a withdrawal, which has ended it.
   */
  private static endFailedAttempts(service: CiaoService): void {
    if (!service.isAnnounced()) {
      return;
    }

    if ((Responder.failedAttempts.get(service) ?? 0) >= Responder.RETRY_WARNING_ATTEMPTS) {
      console.log(`CIAO: [${service.getFQDN()}] The service is advertised now.`);
    }

    Responder.failedAttempts.delete(service);
  }

  /**
   * Advertises a service after a delay, for the retry of a failed attempt and for the republish that follows a conflict. It stops once the service has left
   * UNANNOUNCED, because a later advertisement covers it by then, and re-entering advertiseService would cancel that advertisement's announcer, so the
   * callback it carries is called instead.
   */
  private advertiseAfter(service: CiaoService, milliseconds: number, callback: PublishCallback): Promise<void> {
    return this.delay(milliseconds).then(() => {
      if (service.serviceState !== ServiceState.UNANNOUNCED) {
        callback();
        return;
      }

      return this.advertiseService(service, callback);
    });
  }

  private advertiseService(service: CiaoService, callback: PublishCallback): Promise<void> {
    if (service.isAnnounced()) {
      throw new Error("Can't publish a service that is already announced. Received " + service.serviceState + " for service " + service.getFQDN());
    } else if (service.serviceState === ServiceState.PROBING) {
      // A second advertisement of a probing service joins the one in flight rather than probing again. The tail settles once every step queued so far has
      // settled, the one probing this service among them, whatever their outcome, while the retry of a failed attempt stays with the caller that started it.
      return this.promiseChain.then(() => callback());
    } else if (service.serviceState === ServiceState.ANNOUNCING) {
      assert(service.currentAnnouncer, "Service is in state ANNOUNCING though has no linked announcer!");
      if (service.currentAnnouncer!.isSendingGoodbye()) {
        return Responder.goodbyeSettled(service, service.currentAnnouncer!.awaitAnnouncement()).then(() => this.advertiseService(service, callback));
      } else {
        /* Cancelling an announcement leaves the service UNANNOUNCED, and the advertisement starts over. One that settled in the very turn it is cancelled has
         * left the service ANNOUNCED instead, and advertising it again is refused as for any announced service. That refusal is thrown, and here nothing above
         * would catch it, so it is handed to the caller, whose advertise() rejects with it.
         *
         * An announcement can fail in the very turn it is cancelled, and the cancel then rejects with that failure. The service is UNANNOUNCED all the same,
         * and the failure belongs to the advertisement that started the announcement, which retries it, so this one starts over either way.
         */
        const startOver = (): Promise<void> | undefined => {
          try {
            return this.advertiseService(service, callback);
          } catch (error) {
            callback(toError(error));
          }
        };

        return service.currentAnnouncer!.cancel().then(startOver, startOver);
      }
    }

    debug("[%s] Going to advertise service...", service.getFQDN()); // TODO include restricted addresses and stuff

    // The server hands us none of our own packets, so no answer from the network tells of a name that one of our own services holds. The Prober reads the
    // announced services after each of its queries instead. One Prober runs at a time, so two probes of ours never need a tiebreak.

    /* The probe step reports this advertisement's outcome to the continuation below, while the tail stored as promiseChain only orders the steps and is
     * fulfilled whatever the step did, so a cancelled, destroyed or failed advertisement never skips or fails the ones queued after it. The step resolves
     * to whether it probed.
     */
    const step = this.promiseChain.then((): boolean | Promise<boolean> => {
      // Shutdown, or an end() or destroy() that withdrew the advertisement while it waited, cancels it at its turn.
      if (this.shutdownController.signal.aborted || !service.hasAdvertisementIntent()) {
        throw Prober.CANCEL_REASON;
      }

      // A service that left UNANNOUNCED while this step waited is covered by the advertisement that moved it on, so this one settles without probing.
      if (service.serviceState !== ServiceState.UNANNOUNCED) {
        return false;
      }

      service.rebuildServiceRecords();
      return this.probe(service).then(() => true);
    });

    this.promiseChain = step.then(() => undefined, () => undefined);

    return step.then(probed => {
      if (!probed) {
        callback();
        return;
      }

      /* The service is announced only if it is still wanted and the probe is still what holds it. A withdrawal or a shutdown can land in the jobs between
       * the end of the probe and this one, from a listener of the name change above all. Only a PROBED service is put back to UNANNOUNCED here, because any
       * other state was written by whatever took the service over.
       */
      const probedState = service.serviceState === ServiceState.PROBED;

      if (!probedState || !service.hasAdvertisementIntent() || this.shutdownController.signal.aborted) {
        if (probedState) {
          service.serviceState = ServiceState.UNANNOUNCED;
        }

        callback();
        return;
      }

      // The caller is called back as the announcement begins, so an error that ends its retry has nobody else to go to, and an unhandled rejection would crash the host
      // process (homebridge/ciao#69).
      const giveUp = (error: unknown): void => console.error(`[${service.getFQDN()}] giving up advertising after retry: ${errorMessage(error)}`);

      // we are not returning the promise returned by announced here, only PROBING is synchronized
      this.announce(service).then(() => {
        Responder.endFailedAttempts(service);
      }).catch(reason => {
        // handle announce errors
        // debug, not console: this retries itself in 2 seconds and usually succeeds, so it is
        // not something the consumer can act on. Whatever actually broke - a socket or bind
        // error - is still reported loudly by MDNSServer, which owns it. Logging every retry
        // here as well put a line on the console every 2 seconds forever (homebridge/ciao#72).
        debug(`[${service.getFQDN()}] failed announcing with reason: ${reason}. Trying again in 2 seconds!`);
        Responder.noteFailedAttempt(service, "announcing", reason);
        return this.advertiseAfter(service, 2000, error => {
          if (error) {
            giveUp(error);
          }
        });
      }).catch(giveUp);

      callback(); // service is considered announced. After the call to the announce() method the service state is set to ANNOUNCING
    }, reason => {
      /* Probe errors are handled here, on the continuation of the step, rather than inside the step. A catch inside the step would turn a cancel into a
       * fulfilled step, and the handler above would then announce an advertisement that was withdrawn...here a cancel settles the caller without
       * announcing. Any other reason is a probe query that could not be sent: it is retried after a delay and logged to debug rather than the console,
       * for the reason the announce retry above gives.
       */
      if (reason === Prober.CANCEL_REASON) {
        callback();
        return;
      }

      debug(`[${service.getFQDN()}] failed probing with reason: ${reason}. Trying again in 2 seconds!`);
      Responder.noteFailedAttempt(service, "probing", reason);

      // The retry is started and not returned. A service can wait for its interface for days, and an attempt that settled with its retry would be held in memory for
      // as long, with every one before it.
      this.advertiseAfter(service, 2000, callback).catch(error => callback(toError(error)));
    });
  }

  private async republishService(service: CiaoService, callback: PublishCallback, delayAnnounce = false): Promise<void> {
    if (service.serviceState === ServiceState.PROBING) {
      // The probe starts over in its place in the queue, and whoever waits on it goes on waiting.
      this.proberOf(service)!.startOver();
      callback();
      return;
    }

    if (service.serviceState !== ServiceState.ANNOUNCED && service.serviceState !== ServiceState.ANNOUNCING) {
      throw new Error("Can't unpublish a service which isn't announced yet. Received " + service.serviceState + " for service " + service.getFQDN());
    }

    debug("[%s] Readvertising service...", service.getFQDN());

    if (service.serviceState === ServiceState.ANNOUNCING) {
      assert(service.currentAnnouncer, "Service is in state ANNOUNCING though has no linked announcer!");

      const promise = service.currentAnnouncer!.isSendingGoodbye()
        ? Responder.goodbyeSettled(service, service.currentAnnouncer!.awaitAnnouncement())
        : service.currentAnnouncer!.cancel();

      // A cancelled announcement leaves the service UNANNOUNCED, ready to be advertised again, and so does one that failed in the turn it was cancelled, whose
      // cancel rejects with that failure. An announcement of a service that stays announced (see announceAgain) leaves it ANNOUNCED when cancelled, so the
      // republish starts over from there, where advertiseService would refuse the service.
      const startOver = (): Promise<void> => service.isAnnounced()
        ? this.republishService(service, callback, delayAnnounce)
        : this.advertiseService(service, callback);

      return promise.then(startOver, startOver);
    }

    // first of all remove it from our advertisedService Map and remove all the maintained PTRs
    this.clearService(service);
    service.serviceState = ServiceState.UNANNOUNCED; // the service is now considered unannounced

    // and now we basically just announce the service by doing probing and the 'announce' step
    if (delayAnnounce) {
      return this.advertiseAfter(service, 1000, callback);
    } else {
      return this.advertiseService(service, callback);
    }
  }

  /* Withdraws a service, whatever state it is in, and settles once nothing it announced is left to withdraw. Whatever is in flight for the service is taken
   * over in this same call: its prober or its announcement is cancelled and let go of, and the goodbye starts before any other code runs, so no
   * advertise() can land between the two. The handlers of what was cancelled run after that, find they no longer hold the service, and write nothing.
   *
   * A goodbye goes out exactly when the service has records out under the name it carries now (see servicesWithRecordsOut), and never twice: a withdrawal
   * that finds a goodbye being sent joins it.
   */
  private unpublishService(service: CiaoService, callback?: UnpublishCallback): Promise<void> {
    const announcer = service.currentAnnouncer;
    let goodbye: Promise<void> | undefined = undefined;

    // The failures the advertisement met are over with it: a later advertise() counts its own from zero.
    Responder.failedAttempts.delete(service);

    if (announcer?.isSendingGoodbye()) {
      // A cancelled goodbye reads as settled here as it does for the caller that started it (see goodbye).
      goodbye = announcer.awaitAnnouncement().catch(reason => {
        if (reason !== Announcer.CANCEL_REASON) {
          return Promise.reject(reason);
        }
      });
    } else {
      debug("[%s] Removing service from the network", service.getFQDN());

      const prober = this.proberOf(service);

      if (prober) {
        prober.cancel();
        this.currentProber = undefined;
      }

      Responder.takeAnnouncementOver(service);

      if (service.serviceState === ServiceState.ANNOUNCED || service.serviceState === ServiceState.ANNOUNCING) {
        this.clearService(service);
      }

      service.serviceState = ServiceState.UNANNOUNCED;

      // The instance name alone is compared, as a rename never changes the hostname without it.
      if (this.servicesWithRecordsOut.get(service) === service.getLowerCasedFQDN()) {
        goodbye = this.goodbye(service);
      } else {
        // A goodbye is built from the names the service carries now, and it announced nothing under them.
        this.servicesWithRecordsOut.delete(service);
      }
    }

    if (!goodbye) {
      callback?.();
      return Promise.resolve();
    }

    // With no caller to settle, as on shutdown, the goodbye's own outcome is returned, so a failure reaches whoever awaits it.
    return callback ? Responder.goodbyeSettled(service, goodbye).then(() => callback()) : goodbye;
  }

  /* Cancels the announcement in flight for a service, if any, and lets go of it in this same call, so the caller can start another. The handlers of what was
   * cancelled run after that, find they no longer hold the service, and write nothing.
   */
  private static takeAnnouncementOver(service: CiaoService): void {
    // The outcome of the announcement belongs to the handlers waiting on it, so the cancel's own promise, which rejects when the announcement had failed
    // already, has nobody to tell.
    service.currentAnnouncer?.cancel().catch(() => undefined);
    service.currentAnnouncer = undefined;
  }

  private clearService(service: CiaoService): void {
    // A service that comes back announces every record, its TXT set among them, so an update waiting for its turn has nothing left to do.
    clearTimeout(this.pendingUpdates.get(service));
    this.pendingUpdates.delete(service);

    const serviceFQDN = service.getLowerCasedFQDN();
    const typePTR = service.getLowerCasedTypePTR();
    const subtypePTRs = service.getLowerCasedSubtypePTRs(); // possibly undefined

    // The type enumeration holds one pointer per service type, shared by every service of that type, so it stays while another service of the type is
    // announced and goes with the last one.
    let typeStillAnnounced = false;
    for (const other of this.announcedServices.values()) {
      if (other !== service && other.getLowerCasedTypePTR() === typePTR) {
        typeStillAnnounced = true;
        break;
      }
    }

    if (!typeStillAnnounced) {
      this.removePTR(Responder.SERVICE_TYPE_ENUMERATION_NAME, typePTR);
    }
    this.removePTR(typePTR, serviceFQDN);
    if (subtypePTRs) {
      for (const ptr of subtypePTRs) {
        this.removePTR(ptr, serviceFQDN);
      }
    }

    this.announcedServices.delete(service.getLowerCasedFQDN());
    this.departures++;
  }

  private addPTR(ptr: string, name: string): void {
    // we don't call lower case here, as we expect the caller to have done that already
    // name = dnsLowerCase(name); // worst case is that the meta query ptr record contains lower cased destination

    const names = this.servicePointer.get(ptr);
    if (names) {
      if (!names.includes(name)) {
        names.push(name);
      }
    } else {
      this.servicePointer.set(ptr, [name]);
    }
  }

  private removePTR(ptr: string, name: string): void {
    const names = this.servicePointer.get(ptr);

    if (names) {
      const index = names.indexOf(name);
      if (index !== -1) {
        names.splice(index, 1);
      }

      if (names.length === 0) {
        this.servicePointer.delete(ptr);
      }
    }
  }

  // The prober that holds a service, if one does. The state of the service alone cannot tell: a rename that fits no name leaves it UNANNOUNCED while its prober is still
  // the current one.
  private proberOf(service: CiaoService): Prober | undefined {
    return this.currentProber?.getService() === service ? this.currentProber : undefined;
  }

  private probe(service: CiaoService): Promise<void> {
    if (service.serviceState !== ServiceState.UNANNOUNCED) {
      throw new Error("Can't probe for a service which is announced already. Received " + service.serviceState + " for service " + service.getFQDN());
    }

    service.serviceState = ServiceState.PROBING;

    assert(this.currentProber === undefined, "Tried creating new Prober when there already was one active!");
    const prober = new Prober(this, this.server, service);
    this.currentProber = prober;

    // Each handler writes only while its prober still holds the service. A withdrawal lets go of the prober and may have a goodbye under way by the time the
    // handler runs, and a state written here would overwrite the goodbye's.
    return prober.probe()
      .then(() => {
        if (this.currentProber !== prober) {
          // The probe had succeeded when the withdrawal cancelled it, which a listener of the name change can do, so the cancel is passed on from here.
          return Promise.reject(Prober.CANCEL_REASON);
        }

        this.currentProber = undefined;
        service.serviceState = ServiceState.PROBED;
      }, reason => {
        if (this.currentProber === prober) {
          this.currentProber = undefined;
          service.serviceState = ServiceState.UNANNOUNCED;
        }

        return Promise.reject(reason); // forward reason
      });
  }

  private announce(service: CiaoService): Promise<void> {
    if (service.serviceState !== ServiceState.PROBED) {
      throw new Error("Cannot announce service which was not probed unique. Received " + service.serviceState + " for service " + service.getFQDN());
    }
    assert(service.currentAnnouncer === undefined, "Service " + service.getFQDN() + " is already announcing!");

    service.serviceState = ServiceState.ANNOUNCING;

    // A probe can take less than a second, and the service can have been announced right up to it, so its records may have gone out less than a second ago.
    const announcer = new Announcer(this.server, service, {
      repetitions: Announcer.STEP_REPETITIONS,
      waitOutSecond: true,
    });
    service.currentAnnouncer = announcer;

    const serviceFQDN = service.getLowerCasedFQDN();

    // A service waiting to be probed again answers no probe, so another can find its name free and announce it. The records of that name are then the announcing
    // service's, and a goodbye of the one still waiting would withdraw them, so that one leaves the set. A service whose goodbye is already being sent stays
    // until it has settled, as a shutdown waits for every goodbye it finds here.
    for (const [ other, recordName ] of this.servicesWithRecordsOut) {
      if (other !== service && recordName === serviceFQDN && !other.currentAnnouncer?.isSendingGoodbye()) {
        this.servicesWithRecordsOut.delete(other);
      }
    }
    this.servicesWithRecordsOut.set(service, serviceFQDN);

    const typePTR = service.getLowerCasedTypePTR();
    const subtypePTRs = service.getLowerCasedSubtypePTRs(); // possibly undefined

    this.addPTR(Responder.SERVICE_TYPE_ENUMERATION_NAME, typePTR);
    this.addPTR(typePTR, serviceFQDN);
    if (subtypePTRs) {
      for (const ptr of subtypePTRs) {
        this.addPTR(ptr, serviceFQDN);
      }
    }

    this.announcedServices.set(serviceFQDN, service);

    // Each handler writes only while its announcer still holds the service. A withdrawal that took the service over has cleared it from the announced services
    // and may have a goodbye under way, so by then the outcome of this announcement concerns nobody, a failure included.
    return announcer.announce().then(() => {
      if (service.currentAnnouncer !== announcer) {
        return;
      }

      service.serviceState = ServiceState.ANNOUNCED;
      service.currentAnnouncer = undefined;
    }, reason => {
      if (service.currentAnnouncer !== announcer) {
        return;
      }

      service.serviceState = ServiceState.UNANNOUNCED;
      service.currentAnnouncer = undefined;

      this.clearService(service); // also removes entry from announcedServices

      if (reason !== Announcer.CANCEL_REASON) {
        // forward reason if it is not a cancellation.
        // We do not forward cancel reason. Announcements only get cancelled if we have something "better" to do.
        // So the race is already handled by us.
        return Promise.reject(reason);
      }
    });
  }

  /* Announces records of an announced service again, to correct a ttl or to tell of an update. The service is ANNOUNCING under its announcer meanwhile, as in
   * announce, and ANNOUNCED once that has settled, whether it went through, failed or was cancelled. Only a failure rejects the returned promise: a cancel
   * resolves it, as whatever cancelled the announcement had something better to do.
   */
  private announceAgain(service: CiaoService, options: AnnouncerOptions): Promise<void> {
    assert(service.currentAnnouncer === undefined, "Service " + service.getFQDN() + " is already announcing!");

    // An announcer only ever holds a service that is ANNOUNCING, and it stops sending for one that is not.
    service.serviceState = ServiceState.ANNOUNCING;

    const announcer = new Announcer(this.server, service, { ...options, staysAnnounced: true });
    service.currentAnnouncer = announcer;

    // As in announce, each handler writes only while its announcer still holds the service, which a withdrawal or a newer update can have taken over by then.
    const release = (): boolean => {
      if (service.currentAnnouncer !== announcer) {
        return false;
      }

      service.currentAnnouncer = undefined;
      service.serviceState = ServiceState.ANNOUNCED;
      return true;
    };

    return announcer.announce().then(() => void release(), reason => {
      if (release() && reason !== Announcer.CANCEL_REASON) {
        return Promise.reject(reason);
      }
    });
  }

  /* A service's TXT set changed, or an address it published went, and other hosts are to hear of it (RFC 6762 8.4). An update first waits for the ones that follow
   * it closely, so a burst of them is announced once.
   *
   * An update that is waiting takes this one with it, as it announces the records the service holds when its wait is over. One that arrives while the service says
   * goodbye goes out with the service's next announcement.
   */
  private handleServiceRecordUpdate(service: CiaoService): void {
    if (!this.pendingUpdates.has(service) && !service.currentAnnouncer?.isSendingGoodbye()) {
      this.announceUpdateAfter(service, Responder.UPDATE_GATHER_TIME);
    }
  }

  private announceUpdateAfter(service: CiaoService, milliseconds: number): void {
    this.pendingUpdates.set(service, setTimeout(() => this.announceUpdate(service), milliseconds).unref());
  }

  /* Announces what changed in the records of a service once its wait is over, as many times as a first announcement does. For a changed TXT set the step carries the
   * TXT record, with the service's NSEC beside it. For an address that went it carries every record, as each name and type it announces replaces what other hosts
   * hold of it (RFC 6762 10.2), so an address that is no longer among them leaves their caches while another address of its type is announced. A step still under way
   * for an older TXT set is taken over. Any other announcement goes first: the update resumes a second after that has settled, as a record is multicast on an interface
   * no more than once a second (RFC 6762 6), and has nothing left to do when that announcement carried the change. The step for an address repeats every record, so its
   * first packet leaves no sooner than a second after the last one that announced the service, which can be one of the step it takes over. An update past the rate of
   * its service waits for its turn, and a step under way goes on meanwhile, its packets carrying the records as they are by then.
   */
  private announceUpdate(service: CiaoService): void {
    const announcer = service.currentAnnouncer;
    const owed = service.addressesUnannounced || service.txtUnannounced;

    if (owed && announcer && !announcer.isAnnouncingUpdate()) {
      // The entry is gone by then if the service has stopped answering, whatever stopped it.
      const resume = (): void => {
        if (this.pendingUpdates.has(service)) {
          this.announceUpdateAfter(service, Announcer.RECORD_INTERVAL);
        }
      };

      announcer.awaitAnnouncement().then(resume, resume);
      return;
    }

    this.pendingUpdates.delete(service);

    if (!owed) {
      return;
    }

    let rate = this.updateRates.get(service);

    if (!rate) {
      rate = new UpdateRate();
      this.updateRates.set(service, rate);
    }

    const wait = rate.spend();

    if (wait > 0) {
      debug("[%s] The records change more than ten times a minute. Announcing them in %d ms.", service.getFQDN(), wait);
      this.announceUpdateAfter(service, wait);
      return;
    }

    const { addressesUnannounced } = service;

    debug("[%s] Announcing %s...", service.getFQDN(), addressesUnannounced ? "every record, without the address that went" : "the changed txt record");

    Responder.takeAnnouncementOver(service);
    this.announceAgain(service, {
      changedRecords: addressesUnannounced ? undefined : () => ({ answers: [service.txtRecord()], additionals: [service.serviceNSECRecord()] }),
      repetitions: Announcer.STEP_REPETITIONS,
      waitOutSecond: addressesUnannounced,
    }).catch(reason => {
      // Nothing retries the update, so what it carried stays owed, and the next announcement of the service or the next update carries it.
      service.addressesUnannounced ||= addressesUnannounced;
      service.txtUnannounced = true;

      Responder.reportFailure(reason, message => console.log(`[${service.getFQDN()}] failed to broadcast records update: ${message}`));
    });
  }

  // Tells of an announcement that failed, in debug alone when the network was away, which is no fault to report. The announcer hands on the outcome of every send as the
  // cause, and an error without one when the packet could not be built.
  private static reportFailure(reason: Error, tell: (message: string) => void): void {
    (Array.isArray(reason.cause) && !reason.cause.some(isFaultToReport) ? debug : tell)(errorMessage(reason));
  }

  private goodbye(service: CiaoService): Promise<void> {
    assert(service.currentAnnouncer === undefined, "Service " + service.getFQDN() + " is already announcing!");

    service.serviceState = ServiceState.ANNOUNCING;

    // If another service still publishes this hostname, its address records must outlive this service (#20). It is looked for among the services with records
    // out, as one that is re-probing answers no questions but still needs its addresses. A service saying goodbye itself needs them no longer, so when several
    // leave together, as on shutdown, the last one withdraws them.
    let keepAddressRecords = false;
    for (const other of this.servicesWithRecordsOut.keys()) {
      if (other !== service && !other.currentAnnouncer?.isSendingGoodbye()
        && other.getLowerCasedHostname() === service.getLowerCasedHostname() && other.sharesAddressRecordsWith(service)) {
        keepAddressRecords = true;
        break;
      }
    }

    const announcer = new Announcer(this.server, service, {
      repetitions: 1,
      goodbye: true,
      keepAddressRecords: keepAddressRecords,
    });
    service.currentAnnouncer = announcer;

    // Nothing replaces a goodbye's announcer while it is pending, so these handlers always hold the service when they run.
    return announcer.announce().then(() => {
      service.serviceState = ServiceState.UNANNOUNCED;
      service.currentAnnouncer = undefined;
      this.servicesWithRecordsOut.delete(service);
    }, reason => {
      // just assume unannounced. we won't be answering anymore, so the record will be flushed from cache sometime.
      service.serviceState = ServiceState.UNANNOUNCED;
      service.currentAnnouncer = undefined;
      this.servicesWithRecordsOut.delete(service);
      // Mirror the behaviour of private announce() above: a goodbye that races with shutdown/republish
      // and gets cancelled is not an error — the caller was tearing the service down anyway. Forwarding
      // CANCEL_REASON here would force every shutdown path to attach a .catch for a non-error condition,
      // which is the orphan-rejection footgun that bit homebridge/ciao#69.
      if (reason !== Announcer.CANCEL_REASON) {
        return Promise.reject(reason);
      }
    });
  }

  /* Settles once a goodbye has settled, whatever its outcome, a failure logged rather than passed on. The service is off the network whatever the
   * outcome, as a record nobody answers for anymore expires from every cache, so whoever waits on the goodbye goes on as though it had been sent.
   */
  private static goodbyeSettled(service: CiaoService, goodbye: Promise<void>): Promise<void> {
    return goodbye.catch(reason => {
      console.log(`[${service.getFQDN()}] failed goodbye with reason: ${reason}.`);
    });
  }

  /**
   * @private method called by the MDNSServer once its sockets have followed a change of the network
   */
  handleNetworkChange(change: NetworkChange): void {
    // A service that waits for its turn to be probed builds its records then, and one that says goodbye has nothing to follow.
    this.currentProber?.getService().handleNetworkInterfaceUpdate(change);

    for (const service of this.announcedServices.values()) {
      service.handleNetworkInterfaceUpdate(change);
    }
  }

  /**
   * @private method called by the MDNSServer when an incoming query needs to be handled
   */
  handleQuery(packet: DNSPacket, endpoint: EndpointInfo): void {
    const start = Date.now();

    const endpointId = endpoint.address + ":" + endpoint.port + ":" + endpoint.interface; // used to match truncated queries

    const previousQuery = this.truncatedQueries.get(endpointId);
    if (previousQuery) {
      const truncatedQueryResult = previousQuery.appendDNSPacket(packet);

      switch (truncatedQueryResult) {
        case TruncatedQueryResult.ABORT: // returned when we detect, that continuously TC queries are sent
          this.truncatedQueries.delete(endpointId);
          debug("[%s] Aborting to wait for more truncated queries. Waited a total of %d ms receiving %d queries",
            endpointId, previousQuery.getTotalWaitTime(), previousQuery.getArrivedPacketCount());
          return;
        case TruncatedQueryResult.AGAIN_TRUNCATED:
          debug("[%s] Received a query marked as truncated, waiting for more to arrive", endpointId);
          return; // wait for the next packet
        case TruncatedQueryResult.FINISHED:
          this.truncatedQueries.delete(endpointId);
          packet = previousQuery.getPacket(); // replace packet with the complete deal

          debug("[%s] Last part of the truncated query arrived. Received %d packets taking a total of %d ms",
            endpointId, previousQuery.getArrivedPacketCount(), previousQuery.getTotalWaitTime());
          break;
      }
    } else if (packet.flags.truncation) {
      // RFC 6763 18.5 truncate flag indicates that additional known-answer records follow shortly
      debug("Received truncated query from " + JSON.stringify(endpoint) + " waiting for more to come!");

      const truncatedQuery = new TruncatedQuery(packet);
      this.truncatedQueries.set(endpointId, truncatedQuery);
      truncatedQuery.on(TruncatedQueryEvent.TIMEOUT, () => {
        // RFC 6762 7.2: the querier had 400 to 500 ms to send the rest of its known answers. None came, so the query is answered with what arrived.
        debug("[%s] Timeout passed since the last truncated query was received. Answering the %d packets received in %d ms.",
          endpointId, truncatedQuery.getArrivedPacketCount(), truncatedQuery.getTotalWaitTime());
        this.truncatedQueries.delete(endpointId);

        // This runs from the query's timer, not from MDNSServer's packet handler, whose try/catch covers a query answered at once. A throw here would be an
        // uncaught exception that ends the process, and a send throws when the interface the query came in on has gone while we waited.
        try {
          this.answerQuery(truncatedQuery.getPacket(), endpoint, Date.now());
        } catch (error) {
          if (error instanceof Error && error.name === ERR_INTERFACE_NOT_FOUND) {
            debug("[%s] The answer to the truncated query was dropped, as the network interface %s is no longer available!", endpointId, endpoint.interface);
          } else {
            console.warn(`CIAO: Failed to answer a truncated query from ${endpointId}: ${errorMessage(error)}`);
          }
        }
      });

      return; // wait for the next query
    }

    this.answerQuery(packet, endpoint, start);
  }

  // Answers a query that has arrived whole: a single packet, or every packet of a truncated query joined into one.
  private answerQuery(packet: DNSPacket, endpoint: EndpointInfo, start: number): void {
    const isUnicastQuerier = endpoint.port !== MDNSServer.MDNS_PORT; // explained below
    const isProbeQuery = packet.authorities.size > 0;

    // The size the answers combine under. It is our own payload size for a multicast answer, which is for every host on the network, and for a unicast answer to a
    // querier on port 5353, which takes part in Multicast DNS as those hosts do: RFC 6762 17 sizes both, whatever an OPT record of the query states. A legacy unicast
    // querier alone has that stated size read. It is owed the answer a conventional unicast server gives (RFC 6762 6.7), which fits the size stated, where less than
    // 512 octets counts as 512 (RFC 6891 6.2.3). A size past our own counts as our own. Apple's mDNSResponder reads the stated size nowhere.
    let udpPayloadSize = DNSPacket.UDP_PAYLOAD_SIZE_IPV4;
    for (const record of packet.additionals.values()) {
      if (isUnicastQuerier && record.type === RType.OPT) {
        udpPayloadSize = Math.min(Math.max((record as OPTRecord).udpPayloadSize, 512), udpPayloadSize);
        break;
      }
    }

    // responses must not include questions RFC 6762 6.
    // known answer suppression according to RFC 6762 7.1.
    const multicastResponses: QueryResponse[] = [];
    const unicastResponses: QueryResponse[] = [];

    // gather answers for all the questions
    packet.questions.forEach(question => {
      const responses = this.answerQuestion(question, endpoint.interface, packet.answers);

      if (isUnicastQuerier || question.unicastResponseFlag && !this.ignoreUnicastResponseFlag) {
        unicastResponses.push(...responses);
      } else {
        multicastResponses.push(...responses);
      }
    });

    if (this.currentProber) {
      this.currentProber.handleQuery(packet, endpoint);
    }

    if (isUnicastQuerier) {
      // we are dealing with a legacy unicast dns query (RFC 6762 6.7.)
      //  * MUSTS: response via unicast, repeat query ID, repeat questions, clear cache flush bit
      //  * SHOULDS: ttls should not be greater than 10s as legacy resolvers don't take part in the cache coherency mechanism

      for (let i = 0; i < unicastResponses.length; i++) {
        const response = unicastResponses[i];
        // only add questions to the first packet (will be combined anyway) and we must ensure
        // each packet stays unique in its records
        response.markLegacyUnicastResponse(packet.id, i === 0? Array.from(packet.questions.values()): undefined);
      }
    }

    // RFC 6762 6.4. Response aggregation:
    //    When possible, a responder SHOULD, for the sake of network
    //    efficiency, aggregate as many responses as possible into a single
    //    Multicast DNS response message.  For example, when a responder has
    //    several responses it plans to send, each delayed by a different
    //    interval, then earlier responses SHOULD be delayed by up to an
    //    additional 500 ms if that will permit them to be aggregated with
    //    other responses scheduled to go out a little later.
    QueryResponse.combineResponses(multicastResponses, udpPayloadSize);
    QueryResponse.combineResponses(unicastResponses, udpPayloadSize);

    if (isUnicastQuerier && unicastResponses.length > 1) {
      // RFC 6762 18.5. In legacy unicast response messages, the TC bit has the same meaning
      //    as in conventional Unicast DNS: it means that the response was too
      //    large to fit in a single packet, so the querier SHOULD reissue its
      //    query using TCP in order to receive the larger response.

      unicastResponses.splice(1, unicastResponses.length - 1); // discard all other
      unicastResponses[0].markTruncated();
    }

    for (const unicastResponse of unicastResponses) {
      if (!unicastResponse.hasAnswers()) {
        continue;
      }

      this.server.sendResponse(unicastResponse.asPacket(), endpoint);
      const time = Date.now() - start;
      debug("Sending response via unicast to %s (took %d ms): %s", JSON.stringify(endpoint), time, unicastResponse.asString(udpPayloadSize));
    }

    for (const multicastResponse of multicastResponses) {
      if (!multicastResponse.hasAnswers()) {
        continue;
      }

      if ((multicastResponse.containsSharedAnswer() || packet.questions.size > 1) && !isProbeQuery) {
        // We must delay the response on an interval of 20-120ms if we can't assure that we are the only one responding (shared records).
        // This is also the case if there are multiple questions. If multiple questions are asked
        // we probably could not answer them all (because not all of them were directed to us).
        // All those conditions are overridden if this is a probe query. To those queries we must respond instantly!

        const time = Date.now() - start;
        this.enqueueDelayedMulticastResponse(multicastResponse.asPacket(), endpoint.interface, time);
      } else {
        // otherwise the response is sent immediately, if there isn't any packet in the queue

        // so first step is, check if there is a packet in the queue we are about to send out
        // which can be combined with our current packet without adding a delay > 500ms
        let sentWithLaterPacket = false;

        for (let i = 0; i < this.delayedMulticastResponses.length; i++) {
          const delayedResponse = this.delayedMulticastResponses[i];

          if (delayedResponse.getTimeTillSent() > QueuedResponse.MAX_DELAY) {
            // all packets following won't be compatible either
            break;
          }

          if (delayedResponse.combineWithUniqueResponseIfPossible(multicastResponse, endpoint.interface)) {
            const time = Date.now() - start;
            sentWithLaterPacket = true;
            debug("Multicast response on interface %s containing unique records (took %d ms) was combined with response which is sent out later",
              endpoint.interface, time);
            break;
          }
        }

        if (!sentWithLaterPacket) {
          this.server.sendResponse(multicastResponse.asPacket(), endpoint.interface);
          const time = Date.now() - start;
          debug("Sending response via multicast on network %s (took %d ms): %s", endpoint.interface, time, multicastResponse.asString(udpPayloadSize));
        }
      }
    }
  }

  /**
   * @private method called by the MDNSServer when an incoming response needs to be handled
   */
  handleResponse(packet: DNSPacket, endpoint: EndpointInfo): void {
    // any questions in a response must be ignored RFC 6762 6.

    if (this.currentProber) { // if there is a probing process running currently, just forward all messages to it
      this.currentProber.handleResponse(packet, endpoint);
    }

    // RFC 6762 9: a conflicting record counts in whichever section of the response it stands.
    const records = [ ...packet.answers.values(), ...packet.additionals.values() ];

    for (const service of this.announcedServices.values()) {
      const conflict = Responder.checkConflictType(service, records, endpoint);

      if (conflict === ConflictType.CONFLICTING_RDATA) {
        // Another host's records have replaced ours in every cache that heard them, and our records of these names are unique ones, whose goodbye would tell
        // those caches to drop its records too (RFC 6762 10.2). Until the service is announced again it therefore has nothing out to withdraw.
        this.servicesWithRecordsOut.delete(service);

        this.republishService(service, error => {
          if (error) {
            // A republish retries a failed advertisement itself and calls back with no error. Should one ever arrive it is reported here, and what to do
            // about it is left to the application: a library does not end the process it runs in.
            console.warn(`CIAO: [${service.getFQDN()}] Failed to re-announce the service after a conflict: ${error.stack ?? error}`);
          }
        }, true).catch(error => {
          // Terminal handler: nothing awaits the republish, so a rejection would otherwise go unhandled and end the host process.
          console.warn(`CIAO: [${service.getFQDN()}] Failed to resolve a conflict: ${error?.message ?? error}`);
        });
      } else if (conflict === ConflictType.CONFLICTING_TTL && !service.currentAnnouncer) {
        // we send exactly one packet to correct any ttl values in neighbouring caches
        this.announceAgain(service, { repetitions: 1 }).catch(reason => {
          Responder.reportFailure(reason, message => {
            console.warn("When trying to resolve a ttl conflict on the network, we were unable to send our response packet: " + message);
          });
        });
      }
    }

    /* A service that waits to be probed again, or is being probed, answers nothing and is not among the services above, while its records are still out. A host
     * that claims its name then replaces them in every cache just the same, so the service leaves the set here too, and a withdrawal says no goodbye for the
     * records of that host. Nothing more is due: the service is off the network already, and the probe ahead of its next announcement decides the name.
     *
     * A record with a ttl of zero claims nothing, as its sender is giving the name up (RFC 6762 10.1), and a service that holds an announcer without answering
     * is being withdrawn already.
     */
    for (const service of this.servicesWithRecordsOut.keys()) {
      if (service.currentAnnouncer || this.announcedServices.get(service.getLowerCasedFQDN()) === service) {
        continue;
      }

      if (Responder.checkConflictType(service, records.filter(record => record.ttl > 0), endpoint) === ConflictType.CONFLICTING_RDATA) {
        this.servicesWithRecordsOut.delete(service);
      }
    }
  }

  // The conflict the records of one response amount to for a service. Data that conflicts decides at once, whatever the other records hold, as the service then
  // has its name to defend. A ttl to correct is answered with one announcement of every record, so it does not matter which record, or how many, called for it.
  private static checkConflictType(service: CiaoService, records: ResourceRecord[], endpoint: EndpointInfo): ConflictType {
    let conflict: ConflictType = ConflictType.NO_CONFLICT;

    for (const record of records) {
      const type = Responder.checkRecordConflictType(service, record, endpoint);

      if (type === ConflictType.CONFLICTING_RDATA) {
        return type;
      } else if (type === ConflictType.CONFLICTING_TTL) {
        conflict = type;
      }
    }

    return conflict;
  }

  private static checkRecordConflictType(service: CiaoService, record: ResourceRecord, endpoint: EndpointInfo): ConflictType {
    // RFC 6762 9. Conflict Resolution:
    //    A conflict occurs when a Multicast DNS responder has a unique record
    //    for which it is currently authoritative, and it receives a Multicast
    //    DNS response message containing a record with the same name, rrtype
    //    and rrclass, but inconsistent rdata.  What may be considered
    //    inconsistent is context-sensitive, except that resource records with
    //    identical rdata are never considered inconsistent, even if they
    //    originate from different hosts.  This is to permit use of proxies and
    //    other fault-tolerance mechanisms that may cause more than one
    //    responder to be capable of issuing identical answers on the network.
    //
    //    A common example of a resource record type that is intended to be
    //    unique, not shared between hosts, is the address record that maps a
    //    host's name to its IP address.  Should a host witness another host
    //    announce an address record with the same name but a different IP
    //    address, then that is considered inconsistent, and that address
    //    record is considered to be in conflict.
    //
    //    Whenever a Multicast DNS responder receives any Multicast DNS
    //    response (solicited or otherwise) containing a conflicting resource
    //    record in any of the Resource Record Sections, the Multicast DNS
    //    responder MUST immediately reset its conflicted unique record to
    //    probing state, and go through the startup steps described above in
    //    Section 8, "Probing and Announcing on Startup".  The protocol used in
    //    the Probing phase will determine a winner and a loser, and the loser
    //    MUST cease using the name, and reconfigure.
    if (!service.advertisesOnInterface(endpoint.interface)) {
      return ConflictType.NO_CONFLICT;
    }

    const recordName = record.getLowerCasedName();

    if (recordName === service.getLowerCasedFQDN()) {
      if (record.type === RType.SRV) {
        const srvRecord = record as SRVRecord;
        if (srvRecord.getLowerCasedHostname() !== service.getLowerCasedHostname()) {
          debug("[%s] Noticed conflicting record on the network. SRV with hostname: %s", service.getFQDN(), srvRecord.hostname);
          return ConflictType.CONFLICTING_RDATA;
        } else if (srvRecord.port !== service.getPort()) {
          debug("[%s] Noticed conflicting record on the network. SRV with port: %s", service.getFQDN(), srvRecord.port);
          return ConflictType.CONFLICTING_RDATA;
        }

        if (srvRecord.ttl < SRVRecord.DEFAULT_TTL/2) {
          return ConflictType.CONFLICTING_TTL;
        }
      } else if (record.type === RType.TXT) {
        const txtRecord = record as TXTRecord;

        /* A TXT record with other data is no conflict by itself, though RFC 6762 9 would have it be one. The SRV record decides who holds the name, as in Apple's
         * mDNSResponder, since another host that uses the name answers for it with an SRV record of its own. The set of an announced service changes with every
         * update, and a packet of ours with the set before the change reads as another host's when it comes back once the server has forgotten it.
         */
        if (txtRecord.ttl < TXTRecord.DEFAULT_TTL/2 && txtRecord.dataEquals(service.txtRecord())) {
          return ConflictType.CONFLICTING_TTL;
        }
      }
    } else if (recordName === service.getLowerCasedHostname()) {
      if (record.type === RType.A) {
        const aRecord = record as ARecord;

        if (!service.hasAddress(aRecord.ipAddress)) {
          // if the service doesn't expose the listed address we have a conflict
          debug("[%s] Noticed conflicting record on the network. A with ip address: %s", service.getFQDN(), aRecord.ipAddress);
          return ConflictType.CONFLICTING_RDATA;
        }

        if (aRecord.ttl < ARecord.DEFAULT_TTL/2) {
          return ConflictType.CONFLICTING_TTL;
        }
      } else if (record.type === RType.AAAA) {
        const aaaaRecord = record as AAAARecord;

        if (!service.hasAddress(aaaaRecord.ipAddress)) {
          // if the service doesn't expose the listed address we have a conflict
          debug("[%s] Noticed conflicting record on the network. AAAA with ip address: %s", service.getFQDN(), aaaaRecord.ipAddress);
          return ConflictType.CONFLICTING_RDATA;
        }

        if (aaaaRecord.ttl < AAAARecord.DEFAULT_TTL/2) {
          return ConflictType.CONFLICTING_TTL;
        }
      }
    } else if (record.type === RType.PTR) {
      const ptrRecord = record as PTRRecord;

      if (recordName === service.getLowerCasedTypePTR()) {
        if (ptrRecord.getLowerCasedPTRName() === service.getLowerCasedFQDN() && ptrRecord.ttl < PTRRecord.DEFAULT_TTL/2) {
          return ConflictType.CONFLICTING_TTL;
        }
      } else if (recordName === Responder.SERVICE_TYPE_ENUMERATION_NAME) {
        // nothing to do here, I guess
      } else {
        const subTypes = service.getLowerCasedSubtypePTRs();
        if (subTypes && subTypes.includes(recordName)
          && ptrRecord.getLowerCasedPTRName() === service.getLowerCasedFQDN() && ptrRecord.ttl < PTRRecord.DEFAULT_TTL/2) {
          return ConflictType.CONFLICTING_TTL;
        }
      }
    }

    return ConflictType.NO_CONFLICT;
  }

  private enqueueDelayedMulticastResponse(packet: DNSPacket, interfaceName: InterfaceName, time: number): void {
    const response = new QueuedResponse(packet, interfaceName, this.readAnswerState());
    response.calculateRandomDelay();

    sortedInsert(this.delayedMulticastResponses, response, queuedResponseComparator);

    // run combine/delay checks
    for (let i = 0; i < this.delayedMulticastResponses.length; i++) {
      const response0 = this.delayedMulticastResponses[i];

      // search for any packets sent out after this packet
      for (let j = i + 1; j < this.delayedMulticastResponses.length; j++) {
        const response1 = this.delayedMulticastResponses[j];

        if (!response0.delayWouldBeInTimelyManner(response1)) {
          // all packets following won't be compatible either
          break;
        }

        if (response0.combineWithNextPacketIfPossible(response1)) {
          // combine was a success and the packet got delay

          // remove the packet from the queue
          const index = this.delayedMulticastResponses.indexOf(response0);
          if (index !== -1) {
            this.delayedMulticastResponses.splice(index, 1);
          }
          i--; // reduce i, as one element got removed from the queue

          break;
        }

        // otherwise we continue with maybe some packets further ahead
      }
    }

    if (!response.delayed) {
      // only set timer if packet got not delayed

      response.scheduleResponse(() => {
        const index = this.delayedMulticastResponses.indexOf(response);
        if (index !== -1) {
          this.delayedMulticastResponses.splice(index, 1);
        }

        try {
          // The answers were gathered when the question arrived, and a service can have left or changed its records while they waited. A response may only
          // hold records we still answer for (RFC 6762 6.), so those that went stale are left out here, whatever made them stale.
          if (!response.isCurrent(this.readAnswerState())) {
            this.dropStaleRecords(response.getPacket(), interfaceName);

            if (response.getPacket().answers.size === 0) {
              debug("Multicast response (delayed %dms) on network interface %s was dropped, as none of its answers is current any more",
                Math.round(response.getTimeSinceCreation()), interfaceName);
              return;
            }
          }

          this.server.sendResponse(response.getPacket(), interfaceName);
          debug("Sending (delayed %dms) response via multicast on network interface %s (took %d ms): %s",
            Math.round(response.getTimeSinceCreation()), interfaceName, time, response.getPacket().asLoggingString());
        } catch (error) {
          if (error instanceof Error && error.name === ERR_INTERFACE_NOT_FOUND) {
            debug("Multicast response (delayed %dms) was cancelled as the network interface %s is no longer available!",
              Math.round(response.getTimeSinceCreation()), interfaceName);
          } else {
            // This runs from a timer, where a throw is an uncaught exception that ends the process.
            // Losing one delayed response is not worth that - the querier simply asks again
            console.warn(`CIAO: Failed to send a delayed response on ${interfaceName}: ${errorMessage(error)}`);
          }
        }
      });
    }
  }

  // What this Responder answers from now (see AnswerState). A queued response carries the reading it was built under, and the walk over the announced services
  // is all that a response nothing changed under pays.
  private readAnswerState(): AnswerState {
    let generations = 0;
    for (const service of this.announcedServices.values()) {
      generations += service.getRecordsGeneration();
    }

    return { departures: this.departures, generations: generations };
  }

  /* Leaves out of a response every record we would no longer give. A record is current when a question for its own name and type, asked on the interface the
   * response goes out on, is answered with that very record, so the code that answers questions is the only judge of it and no second list of what makes a
   * record stale has to be kept. An NSEC passes the same test, as a question of type NSEC on a name we own is answered with it. The question takes the
   * record's own spelling of the name, because the pointers of the service type enumeration are given back in the spelling they are asked in.
   *
   * The records of a unique name and type, which carry the cache-flush bit, are sent as the whole set or not at all. The bit has a cache replace all it holds of
   * the set with what the response carries, so a response holding some of the set has to hold all of it (RFC 6762 10.2). A stale record therefore takes the
   * others with it, unless the response also holds every record the set has at that moment...answers merged across a change can, and the stale record then
   * leaves alone. A shared set, such as the pointers of a service type, carries no such bit and loses its stale records alone.
   */
  private dropStaleRecords(packet: DNSPacket, interfaceName: InterfaceName): void {
    const held = new Set([ ...packet.answers.keys(), ...packet.additionals.keys() ]);
    // The records that stay, by the name and type they are asked for with.
    const retained: Map<string, Set<string>> = new Map();
    const setOf = (record: ResourceRecord): string => record.type + " " + record.name;

    for (const record of [ ...packet.answers.values(), ...packet.additionals.values() ]) {
      let answers = retained.get(setOf(record));

      if (!answers) {
        // A record's type and the question type that asks for it are the same number (RFC 1035 3.2.3).
        const question = new Question(record.name, record.type as number as QType);

        answers = new Set(this.answerQuestion(question, interfaceName).flatMap(response => [...response.asPacket().answers.keys()]));
        retained.set(setOf(record), answers);
      }

      if (record.flushFlag && !answers.has(record.asString()) && [...answers].some(answer => !held.has(answer))) {
        // The response lacks a record the set has, so with its stale record gone it would hold part of a unique set.
        answers.clear();
      }
    }

    packet.retainRecords(record => retained.get(setOf(record))!.has(record.asString()));
  }

  // Answers a question from the services announced now. The interface is the one it was asked on, "<name>/6" for an interface's IPv6 socket.
  private answerQuestion(question: Question, askedOn: InterfaceName, knownAnswers?: Map<string, ResourceRecord>): QueryResponse[] {
    // RFC 6762 6: The determination of whether a given record answers a given question
    //    is made using the standard DNS rules: the record name must match the
    //    question name, the record rrtype must match the question qtype unless
    //    the qtype is "ANY" (255) or the rrtype is "CNAME" (5), and the record
    //    rrclass must match the question qclass unless the qclass is "ANY" (255).
    // The CNAME exception is a record's rrtype, and ciao publishes no CNAME record, so a CNAME question matches only records of its own type.

    if (question.class !== QClass.IN && question.class !== QClass.ANY) {
      // We just publish answers with IN class. So only IN or ANY questions classes will match
      return [];
    }

    const serviceResponses: QueryResponse[] = [];
    let metaQueryResponse: QueryResponse | undefined = undefined;

    if (question.type === QType.PTR || question.type === QType.ANY) {
      const destinations = this.servicePointer.get(question.getLowerCasedName()); // look up the pointer, all entries are dnsLowerCased

      if (destinations) {
        // if it's a pointer name, we handle it here
        for (const data of destinations) {
          // check if the PTR is pointing towards a service, like in questions for PTR '_hap._tcp.local'
          // if that's the case, let the question be answered by the service itself
          const service = this.announcedServices.get(data);

          if (service) {
            if (service.advertisesOnInterface(askedOn)) {
              // call the method for original question, so additionals get added properly
              const response = Responder.answerServiceQuestion(service, question, askedOn, knownAnswers);
              if (response.hasAnswers()) {
                serviceResponses.push(response);
              }
            }
          } else {
            if (!metaQueryResponse) {
              metaQueryResponse = new QueryResponse(knownAnswers);
              serviceResponses.unshift(metaQueryResponse);
            }

            // it's probably question for PTR '_services._dns-sd._udp.local'
            // the PTR will just point to something like '_hap._tcp.local' thus no additional records need to be included
            metaQueryResponse.addAnswer(new PTRRecord(question.name, data));
            // we may send out meta queries on interfaces where there aren't any services, because they are
            //  restricted to other interfaces.
          }
        }

        return serviceResponses; // if we got in this if-body, it was a pointer name and we handled it correctly
      }

      // We won't actually respond to reverse address queries (names under "in-addr.arpa" and "ip6.arpa").
      // This typically confuses responders like avahi, which then over and over try to increment the hostname.
    }

    // The pointer names were answered above, so a service has something to say here only about a name it owns, and the others are passed over before a
    // response is built for them.
    for (const service of this.announcedServices.values()) {
      if (!Responder.ownedName(service, question.getLowerCasedName()) || !service.advertisesOnInterface(askedOn)) {
        continue;
      }

      const response = Responder.answerServiceQuestion(service, question, askedOn, knownAnswers);
      if (response.hasAnswers()) {
        serviceResponses.push(response);
      }
    }

    return serviceResponses;
  }

  // Which of the names a service owns uniquely the lowercased name is, its instance name or its hostname, or undefined when it is neither. A hostname is also
  // taken as its bare label, without the domain.
  private static ownedName(service: CiaoService, loweredName: string): "hostname" | "instance" | undefined {
    if (loweredName === service.getLowerCasedFQDN()) {
      return "instance";
    }

    return loweredName === service.getLowerCasedHostname() || loweredName + "local." === service.getLowerCasedHostname() ? "hostname" : undefined;
  }

  private static answerServiceQuestion(service: CiaoService, question: Question, askedOn: InterfaceName, knownAnswers?: Map<string, ResourceRecord>): QueryResponse {
    // This assumes to be called from answerQuestion inside the Responder class and thus that certain
    // preconditions or special cases are already covered.
    // For one, we assume classes are already matched.

    const response = new QueryResponse(knownAnswers);

    const loweredQuestionName = question.getLowerCasedName();
    const ownedName = Responder.ownedName(service, loweredQuestionName);
    const askingAny = question.type === QType.ANY;
    // The address records and the address NSEC are keyed by the interface's own name, not its IPv6 socket's ("<name>/6").
    const interfaceName = askedOn.endsWith("/6") ? askedOn.slice(0, -2) : askedOn;

    const addAnswer = response.addAnswer.bind(response);
    const addAdditional = response.addAdditional.bind(response);

    // RFC 6762 6.2. In the event that a device has only IPv4 addresses but no IPv6
    //    addresses, or vice versa, then the appropriate NSEC record SHOULD be
    //    placed into the additional section, so that queriers can know with
    //    certainty that the device has no addresses of that kind.

    if (loweredQuestionName === service.getLowerCasedTypePTR()) {
      if (askingAny || question.type === QType.PTR) {
        const added = response.addAnswer(service.ptrRecord());

        if (added) {
          // only add additionals if answer is not suppressed by the known answer section

          // RFC 6763 12.1: include additionals: srv, txt, a, aaaa
          response.addAdditional(service.txtRecord(), service.srvRecord());
          this.addAddressRecords(service, interfaceName, RType.A, addAdditional);
          this.addAddressRecords(service, interfaceName, RType.AAAA, addAdditional);
          response.addAdditional(service.serviceNSECRecord());
          this.addAddressNSEC(service, interfaceName, addAdditional);
        }
      }
    } else if (ownedName === "instance") {
      if (askingAny) {
        response.addAnswer(service.txtRecord());
        const addedSrv = response.addAnswer(service.srvRecord());

        if (addedSrv) {
          // RFC 6763 12.2: include additionals: a, aaaa
          this.addAddressRecords(service, interfaceName, RType.A, addAdditional);
          this.addAddressRecords(service, interfaceName, RType.AAAA, addAdditional);
          response.addAdditional(service.serviceNSECRecord());
          this.addAddressNSEC(service, interfaceName, addAdditional);
        }
      } else if (question.type === QType.SRV) {
        const added = response.addAnswer(service.srvRecord());

        if (added) {
          // RFC 6763 12.2: include additionals: a, aaaa
          this.addAddressRecords(service, interfaceName, RType.A, addAdditional);
          this.addAddressRecords(service, interfaceName, RType.AAAA, addAdditional);
          response.addAdditional(service.serviceNSECRecord(true));
          this.addAddressNSEC(service, interfaceName, addAdditional);
        }
      } else if (question.type === QType.TXT) {
        response.addAnswer(service.txtRecord());
        response.addAdditional(service.serviceNSECRecord());

        // RFC 6763 12.3: not any other additionals
      } else {
        // RFC 6762 6.1: the instance name is uniquely owned and holds its SRV and TXT records alone, so a question for any other type is answered with the
        // service NSEC, which asserts as much.
        response.addAnswer(service.serviceNSECRecord());
      }
    } else if (ownedName === "hostname") {
      // The NSEC lists the address types the service holds on this interface, built from its records there, and none exists for an interface it holds
      // neither type on, where the hostname holds no record to answer with or about.
      const addressNSEC = service.addressNSECRecord(interfaceName);

      if (askingAny) {
        this.addAddressRecords(service, interfaceName, RType.A, addAnswer);
        this.addAddressRecords(service, interfaceName, RType.AAAA, addAnswer);
        if (addressNSEC) {
          response.addAdditional(addressNSEC);
        }
      } else if (question.type === QType.A && addressNSEC?.listsType(RType.A)) {
        // RFC 6762 6.2 When a Multicast DNS responder places an IPv4 or IPv6 address record
        //    (rrtype "A" or "AAAA") into a response message, it SHOULD also place
        //    any records of the other address type with the same name into the
        //    additional section, if there is space in the message.
        const added = this.addAddressRecords(service, interfaceName, RType.A, addAnswer);
        if (added) {
          this.addAddressRecords(service, interfaceName, RType.AAAA, addAdditional);
        }

        response.addAdditional(addressNSEC); // always add the negative response, always assert dominance
      } else if (question.type === QType.AAAA && addressNSEC?.listsType(RType.AAAA)) {
        // RFC 6762 6.2 When a Multicast DNS responder places an IPv4 or IPv6 address record
        //    (rrtype "A" or "AAAA") into a response message, it SHOULD also place
        //    any records of the other address type with the same name into the
        //    additional section, if there is space in the message.
        const added = this.addAddressRecords(service, interfaceName, RType.AAAA, addAnswer);
        if (added) {
          this.addAddressRecords(service, interfaceName, RType.A, addAdditional);
        }

        response.addAdditional(addressNSEC); // always add the negative response, always assert dominance
      } else if (addressNSEC) {
        /* RFC 6762 6.1: the hostname is uniquely owned, so a question for a type it holds no record of on this interface, CNAME and every other type beside
         * A and AAAA as much as an address type the interface does not carry, is answered with the address NSEC, which asserts that nonexistence.
         */
        response.addAnswer(addressNSEC);
      }
    } else if (service.getLowerCasedSubtypePTRs()) {
      if (askingAny || question.type === QType.PTR) {
        const dnsLowerSubTypes = service.getLowerCasedSubtypePTRs()!;
        const index = dnsLowerSubTypes.indexOf(loweredQuestionName);

        if (index !== -1) { // we have a subtype for the question
          const records = service.subtypePtrRecords();
          const record = records![index];
          assert(loweredQuestionName === record.name, "Question Name didn't match selected sub type ptr record!");

          const added = response.addAnswer(record);
          if (added) {
            // RFC 6763 12.1: include additionals: srv, txt, a, aaaa
            response.addAdditional(service.txtRecord(), service.srvRecord());
            this.addAddressRecords(service, interfaceName, RType.A, addAdditional);
            this.addAddressRecords(service, interfaceName, RType.AAAA, addAdditional);
            response.addAdditional(service.serviceNSECRecord());
            this.addAddressNSEC(service, interfaceName, addAdditional);
          }
        }
      }
    }

    return response;
  }

  /**
   * This method is a helper method to reduce the complexity inside {@link answerServiceQuestion}.
   * The method calculates which A and AAAA records to be added for a given interface using
   * the records from the provided {@code service}.
   * It will add the records by calling the provided {@code dest} method.
   *
   * @param {CiaoService} service - service which records to be use
   * @param {InterfaceName} interfaceName - the interface's own name, which the address records are keyed by
   * @param {RType.A | RType.AAAA} type - defines the type of records to be added
   * @param {RecordAddMethod} dest - defines the destination which the records should be added
   * @returns true if any records got added
   */
  private static addAddressRecords(service: CiaoService, interfaceName: InterfaceName, type: typeof RType.A | typeof RType.AAAA, dest: RecordAddMethod): boolean {
    if (type === RType.A) {
      const record = service.aRecord(interfaceName);
      return record? dest(record): false;
    } else if (type === RType.AAAA) {
      const record = service.aaaaRecord(interfaceName);
      const routableRecord = service.aaaaRoutableRecord(interfaceName);
      const ulaRecord = service.aaaaUniqueLocalRecord(interfaceName);

      let addedAny = false;
      if (record) {
        addedAny = dest(record);
      }
      if (routableRecord) {
        const added = dest(routableRecord);
        addedAny = addedAny || added;
      }
      if (ulaRecord) {
        const added = dest(ulaRecord);
        addedAny = addedAny || added;
      }

      return addedAny;
    } else {
      assert.fail("Illegal argument!");
    }
  }

  /**
   * Adds the address NSEC of an interface through the provided {@code dest} method, when the service holds an address record there.
   *
   * @param {CiaoService} service - service which records to be use
   * @param {InterfaceName} interfaceName - the interface's own name, which the address records are keyed by
   * @param {RecordAddMethod} dest - defines the destination which the record should be added
   * @returns true if the record got added
   */
  private static addAddressNSEC(service: CiaoService, interfaceName: InterfaceName, dest: RecordAddMethod): boolean {
    const record = service.addressNSECRecord(interfaceName);
    return record? dest(record): false;
  }

}
