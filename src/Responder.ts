import assert from "assert";
import createDebug from "debug";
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
import type { OPTRecord } from "./coder/records/OPTRecord.ts";
import { PTRRecord } from "./coder/records/PTRRecord.ts";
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
import { ConflictRate } from "./responder/ConflictRate.ts";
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
 * A service on its way to being announced.
 */
interface Advertisement {
  /**
   * Those who are called back once the announcement begins or the advertisement is withdrawn.
   */
  readonly callbacks: PublishCallback[];
  /**
   * What probes the service. There is none while the advertisement waits, for the sockets, for a goodbye or for its next attempt.
   */
  prober?: Prober;
  /**
   * Ends the wait for the next attempt.
   */
  timer?: Timeout;
}

/**
 * What has kept a service from being advertised since it was last announced: the attempts to probe or announce it that failed in a row, and another host that contests
 * its names.
 */
interface FailedAttempts {
  /**
   * How many attempts failed.
   */
  count: number;
  /**
   * What the last of them met, in the words the console is told it in. There is none while no attempt failed.
   */
  reason?: string;
  /**
   * When another host first contested a name of the service.
   */
  contestedSince?: number;
  /**
   * Whether the console was told that the service is not advertised.
   */
  told: boolean;
}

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
   * Settles once the server has bound its sockets, whatever came of it. The first probe of a service waits for it.
   */
  private readonly bound: Promise<void>;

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
   * The services whose records may be in other hosts' caches, each with the names those records are out under, in lower case: its instance name, its hostname, both,
   * or neither once another host has claimed each. This is the one answer to whether a name of a service is out, for its goodbye (RFC 6762 10.1) and for every other
   * question that turns on it (see {@link isOut}), and the service state cannot give it: a re-probe, a canceled announcement and a failed one each leave a service
   * UNANNOUNCED while every host that heard its records still holds them.
   *
   * A service enters with both names when its announcement starts, ahead of the first packet, as it answers questions from then on. One withdrawn between the two says
   * goodbye for records that may stand in no cache, which costs a packet. It leaves once its goodbye has settled, or as it is withdrawn when there is none to say. A name
   * that another host claims from a service is taken out by itself (see {@link takeOut}), and what is out under the other is still the service's own. So a service
   * carries every name it has here: it gives one up to another host only once that host's claim took it out, and to another service of this Responder never (see
   * {@link getServicesAheadOf}). The services stand in the order they were first announced in, whatever is claimed from them, which is the order {@link shutdown} takes
   * them in.
   */
  private readonly servicesWithRecordsOut: Map<CiaoService, Set<string>> = new Map();
  /**
   * map representing all our shared PTR records.
   * Typically, we hold stuff like '_services._dns-sd._udp.local' (RFC 6763 9.), '_hap._tcp.local'.
   * Also, pointers for every subtype like '_printer._sub._http._tcp.local' are inserted here.
   *
   * For every pointer we may hold multiple entries (like multiple services can advertise on _hap._tcp.local).
   * The key as well as all values are {@link dnsLowerCase}
   */
  private readonly servicePointer: Map<string, string[]> = new Map();

  /* A failed attempt to probe or announce a service is made again every 2 seconds and logged to debug only, as the first retry usually succeeds. At the fifth failure
   * in a row one warning goes to the console, so a service that can never be advertised, such as one whose probe fits no packet or whose interface is not there, is
   * not retried in silence for good. An announcement that gets through starts the count again, and the console hears of it when it heard the warning. Services that
   * fail together are told of together, as what keeps them all off the network is one thing.
   */
  private static readonly RETRY_WARNING_ATTEMPTS = 5;
  // How long another host can contest a service before the console is told of it, in milliseconds. RFC 6762 9 asks for a message after one minute of probing that found
  // no unused name.
  private static readonly CONTEST_WARNING_TIME = 60000;
  // How much later than another service one can first have been contested and still be told of with it, in milliseconds. Services that are asked for together send their
  // first queries within a quarter of a second, so those that one host contests from there on are well within it.
  private static readonly CONTEST_SPREAD = 1000;
  private readonly failedAttempts: Map<CiaoService, FailedAttempts> = new Map();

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
  /**
   * What the conflicts of all services of this Responder come to, by which each {@link Prober} is held back.
   * @private
   */
  readonly conflictRate = new ConflictRate();

  // How many queries wait for the rest of their known answers at once. Each holds its packets for as long as it waits, so the number bounds what they hold together. A
  // query that comes past it is answered at once, which can give its querier what a later packet would have listed as known and leaves no answer out.
  private static readonly MAX_TRUNCATED_QUERIES = 8;
  // The oldest Node.js the package runs on, its major and minor version as `engines` in package.json states them.
  private static readonly NODE_FLOOR = [ 22, 20 ] as const;
  private readonly truncatedQueries: Map<string, TruncatedQuery> = new Map(); // indexed by <ip>:<port>:<interface>
  private readonly delayedMulticastResponses: QueuedResponse[] = [];
  /**
   * Counts how often a service stopped answering questions. {@link clearService} moves it on, as the one place a service leaves the announced services.
   */
  private departures = 0;

  /**
   * The services on their way to being announced, in the order they were asked for. A service is here from the call that asks for it until its announcement begins
   * or it is withdrawn, through every attempt and every wait between two of them. So there is one advertisement of a service at a time, which whoever asks for the
   * service meanwhile joins, and whatever ends it finds all there is to end. The services are probed together, each by a prober of its own (RFC 6762 8.1).
   */
  private readonly advertisements: Map<CiaoService, Advertisement> = new Map();

  private readonly ignoreUnicastResponseFlag?: boolean;
  private broadcastInterval?: Timeout;

  /**
   * Refer to {@link getResponder} in the index file
   *
   * @private should not be used directly. Please use the getResponder method defined in index file.
   */
  public static getResponder(options?: ResponderOptions): Responder {
    // An older Node.js lacks built-ins this package calls, so it would advertise nothing and end the process at the next change of the network. The first call a
    // consumer makes says so instead, where its log shows why.
    const [ major, minor ] = process.versions.node.split(".").map(Number);

    if (major < Responder.NODE_FLOOR[0] || major === Responder.NODE_FLOOR[0] && minor < Responder.NODE_FLOOR[1]) {
      throw new Error("ciao needs Node.js " + Responder.NODE_FLOOR.join(".") + " or later, and this is Node.js " + process.versions.node + ".");
    }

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
    this.server = new MDNSServer(this, options);

    // A server that is not bound refuses each send, so an advertisement then fails its probe, is retried and warns as any other failing one does.
    this.bound = this.server.bind().catch(error => {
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

    if (!this.shutdownPromise) {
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

    // Each handler runs in the emit itself, and what it throws there reaches the emitter's caller.
    service.on(InternalServiceEvent.PUBLISH, this.advertiseService.bind(this, service));
    service.on(InternalServiceEvent.REPUBLISH, this.republishService.bind(this, service));
    // An emitter drops what a listener returns, so a rejection would go unhandled, which ends the host process, and would leave the caller waiting on its
    // callback. The rejection is therefore handed to that callback.
    service.on(InternalServiceEvent.UNPUBLISH, (callback: UnpublishCallback) => {
      this.unpublishService(service, callback).catch(error => callback(toError(error)));
    });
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
   * first that did, taking the services in the order they were first announced in. It resolves immediately if any other users have a reference to this Responder
   * instance.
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
    // A service that is advertised for the first time has no records out, so the withdrawals below pass it over.
    for (const service of this.advertisements.keys()) {
      this.endAdvertisement(service);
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

  /**
   * The services of this Responder that one being probed gives a name up to when they carry it too. The announced ones are among them. Of those on their way to being
   * announced, one that has records out under the name keeps it against each one without, whichever was asked for first, and of two that are alike in this the one
   * asked for first keeps it. So of two that are probed under one name one keeps it, and never both of them or neither. A service without records out under a name holds
   * it from its first query on, as one whose queries never leave would keep it from the others for good.
   *
   * Each name goes by itself, so a service whose instance name another host has claimed keeps the hostname its addresses are still out under. No service gives a name up
   * to another of its Responder while it has records out under it.
   *
   * @param probed - The service that is being probed.
   * @param name - Its instance name or its hostname, in lower case.
   * @private called by the {@link Prober}
   */
  public *getServicesAheadOf(probed: CiaoService, name: string): IterableIterator<CiaoService> {
    yield* this.announcedServices.values();

    const probedIsOut = this.isOut(probed, name);
    let askedEarlier = true;

    for (const [ service, { prober } ] of this.advertisements) {
      if (service === probed) {
        askedEarlier = false;
      } else if (this.isOut(service, name) === probedIsOut ? askedEarlier && prober?.hasAsked() : !probedIsOut) {
        yield service;
      }
    }
  }

  // Whether other hosts can hold records of a service under a name, its instance name or its hostname in lower case, that are its own to withdraw.
  private isOut(service: CiaoService, name: string): boolean {
    return this.servicesWithRecordsOut.get(service)?.has(name) ?? false;
  }

  /* Takes the names another host has claimed out of those a service has records out under. That host's records have replaced ours of the name in every cache that heard
   * them, and ours are unique ones, whose goodbye would have those caches drop its records too (RFC 6762 10.2). Another service at the same hostname keeps it unless the
   * claim is weighed for that one as well, as nothing but its next announcement would write the name back. The service given stays in the map when its last name goes,
   * as a shutdown() finds the goodbyes it has to wait for there.
   */
  private takeOut(service: CiaoService, claimed: ReadonlySet<string>): void {
    for (const name of claimed) {
      this.servicesWithRecordsOut.get(service)?.delete(name);
    }
  }

  private noteFailedAttempt(service: CiaoService, step: "probing" | "announcing", error: unknown): void {
    const failed = this.attemptsOf(service);

    // The entry is added to and never replaced, as it also holds since when another host contests the service.
    failed.count++;
    failed.reason = errorMessage(error);

    if (failed.told || failed.count < Responder.RETRY_WARNING_ATTEMPTS) {
      return;
    }

    // The first service to be told of speaks for the others that keep failing for the same reason. One that began to fail with it is at most one attempt behind, as
    // the random waits ahead of so few probes come to less than the wait between two attempts. One whose announcement has had a packet reach a network fails no more,
    // though its count stands until that announcement has ended, so it is left out.
    const alike = this.takeUntold((other, { currentAnnouncer }) => other.reason === failed.reason && other.count >= Responder.RETRY_WARNING_ATTEMPTS - 1
      && !currentAnnouncer?.hasReachedNetwork());
    const [ are, they ] = alike.length > 1 ? [ "services are", "They are" ] : [ "service is", "It is" ];

    console.warn(`CIAO: [${alike.join(", ")}] Failed ${step} ${failed.count} times in a row, so the ${are} not advertised. `
      + `${they} retried every 2 seconds. Last reason: ${failed.reason}`);
  }

  /* Notes that another host contested a name of a service: that it claimed one, or won a tiebreak for one. A service goes on probing for as long as that lasts, under one
   * name after the other, so the console is told once a minute has passed since the first time. An announcement that got through ends that minute, and one that is cut
   * short by the next claim does not.
   *
   * The first service to be told of speaks for the others that were contested before it or with it, whatever each of them is at by then. A host that claims a name
   * whenever it is announced finds some of them between a first packet and the claim that follows, and those would otherwise have further lines. One that settles in just
   * these seconds is named as well, and the line that it is advertised follows as its announcement ends.
   */
  private noteContest(service: CiaoService): void {
    const contested = this.attemptsOf(service);
    const now = Date.now();
    const since = contested.contestedSince ??= now;

    if (contested.told || now - since < Responder.CONTEST_WARNING_TIME) {
      return;
    }

    const alike = this.takeUntold(other => other.contestedSince !== undefined && other.contestedSince - since <= Responder.CONTEST_SPREAD);
    const [ services, they, go ] = alike.length > 1 ? [ "services", "they are", "They go" ] : [ "service", "it is", "It goes" ];

    console.warn(`CIAO: [${alike.join(", ")}] Another host on the network has kept the ${services} from settling on a name for a minute, so ${they} not advertised. `
      + `${go} on trying.`);
  }

  // Marks each service that the console was told nothing of and whose trouble is the one asked for as told of, and answers their names, for one line to tell of them all.
  // A service that was told of for one trouble is not told of for another, as the console knows that it is not advertised.
  private takeUntold(isAlike: (attempts: FailedAttempts, service: CiaoService) => boolean): string[] {
    const alike = Array.from(this.failedAttempts).filter(([ service, other ]) => !other.told && isAlike(other, service));

    for (const [ , other ] of alike) {
      other.told = true;
    }

    return alike.map(([service]) => service.getFQDN());
  }

  // The entry of a service among those that something keeps from being advertised, which is made when there is none.
  private attemptsOf(service: CiaoService): FailedAttempts {
    const attempts = this.failedAttempts.get(service) ?? { count: 0, told: false };

    this.failedAttempts.set(service, attempts);
    return attempts;
  }

  // Ends the count of the failures in a row and the minute of a contest once the service is announced, and tells the console so when it was told of either.
  private endFailedAttempts(service: CiaoService): void {
    const told = this.failedAttempts.get(service)?.told;

    this.failedAttempts.delete(service);

    if (!told) {
      return;
    }

    // Services that failed together come back together, and the probe and the announcement of the first take longer than any other's wait for its next attempt and the
    // probe of that. So of those the console was told of, each whose announcement has had a packet reach a network by now is told of with this one. One whose packets
    // have all failed so far is not advertised yet, so it is left for a later line: its own, or that of another service whose announcement ends after it was heard.
    //
    // A service that another host contests comes back when that host lets go of it, whatever the others do, and one that is claimed after each announcement has had a
    // packet reach a network each time. So it is told of by its own announcement alone, once that has ended.
    const others = Array.from(this.failedAttempts)
      .filter(([ other, failed ]) => failed.told && failed.contestedSince === undefined && other.currentAnnouncer?.hasReachedNetwork()).map(([other]) => other);

    for (const other of others) {
      this.failedAttempts.delete(other);
    }

    console.log(`CIAO: [${[ service, ...others ].map(back => back.getFQDN()).join(", ")}] The ${others.length > 0 ? "services are" : "service is"} advertised now.`);
  }

  /**
   * Has a service probed and then announced. An advertisement of the service that is under way already covers it, so the callback joins the ones waiting on that.
   *
   * @param service - The service, which must not be announced already.
   * @param callback - Called once the announcement begins or the advertisement is withdrawn, and with the error that ended it when the announcement could not begin.
   * @param milliseconds - How long the first attempt waits, for the retry of a failed announcement and for the republish that follows a conflict.
   */
  private advertiseService(service: CiaoService, callback: PublishCallback, milliseconds = 0): void {
    if (service.isAnnounced()) {
      throw new Error("Can't publish a service that is already announced. Received " + service.serviceState + " for service " + service.getFQDN());
    }

    if (this.shutdownPromise) {
      callback();
      return;
    }

    const underWay = this.advertisements.get(service);

    if (underWay) {
      underWay.callbacks.push(callback);
      return;
    }

    debug("[%s] Going to advertise service...", service.getFQDN()); // TODO include restricted addresses and stuff

    const advertisement: Advertisement = { callbacks: [callback] };
    let ready = this.bound;

    this.advertisements.set(service, advertisement);

    if (service.currentAnnouncer?.isSendingGoodbye()) {
      ready = Responder.goodbyeSettled(service, service.currentAnnouncer.awaitAnnouncement());
    } else if (service.serviceState === ServiceState.ANNOUNCING) {
      // The advertisement starts over.
      this.takeOffTheNetwork(service);
    }

    void ready.then(() => this.attemptAfter(service, advertisement, milliseconds));
  }

  private attemptAfter(service: CiaoService, advertisement: Advertisement, milliseconds: number): void {
    // The advertisement can have been withdrawn while it waited for the sockets or for a goodbye. From here on its end clears the timer.
    if (this.advertisements.get(service) !== advertisement) {
      return;
    }

    if (milliseconds > 0) {
      advertisement.timer = setTimeout(() => void this.attempt(service, advertisement), milliseconds).unref();
    } else {
      void this.attempt(service, advertisement);
    }
  }

  /* One attempt to probe a service and to begin its announcement. An attempt that fails is made again two seconds later, by the same advertisement, for as long as
   * that is not withdrawn. It never rejects, as nothing awaits it.
   */
  private async attempt(service: CiaoService, advertisement: Advertisement): Promise<void> {
    try {
      await this.probe(service, advertisement);
    } catch (reason) {
      // A probe that was cancelled ended with its advertisement, whose callers were called back there.
      if (this.advertisements.get(service) !== advertisement) {
        return;
      }

      // A change of the network can have started the prober over since its probe failed, and it would work on beside the prober of the next attempt.
      advertisement.prober?.cancel();
      advertisement.prober = undefined;
      service.serviceState = ServiceState.UNANNOUNCED;

      // debug, not console: this retries itself in 2 seconds and usually succeeds, so it is not something the consumer can act on (homebridge/ciao#72).
      debug(`[${service.getFQDN()}] failed probing with reason: ${reason}. Trying again in 2 seconds!`);
      this.noteFailedAttempt(service, "probing", reason);
      this.attemptAfter(service, advertisement, 2000);
      return;
    }

    // The probe had succeeded when its advertisement was withdrawn, which a listener of the name change can do.
    if (this.advertisements.get(service) !== advertisement) {
      return;
    }

    // A change of the network can have started the prober over since its probe succeeded. What the probe found holds no longer, and the promise it was to settle is
    // settled, so the service is probed again by a prober of its own.
    if (advertisement.prober?.isWaiting()) {
      advertisement.prober.cancel();
      service.serviceState = ServiceState.UNANNOUNCED;
      return this.attempt(service, advertisement);
    }

    this.advertisements.delete(service);
    service.serviceState = ServiceState.PROBED;

    try {
      this.announce(service);
    } catch (error) {
      for (const callback of advertisement.callbacks) {
        callback(toError(error));
      }
      return;
    }

    // Those who wait are called back as the announcement begins. The service is ANNOUNCING by now.
    for (const callback of advertisement.callbacks) {
      callback();
    }
  }

  /* Ends the advertisement of a service, if one is under way, in this same call: its probe or its wait is over, and whoever waited for it is called back. What still
   * runs for it finds that it no longer is the service's, and writes nothing.
   */
  private endAdvertisement(service: CiaoService): void {
    // What kept it from being advertised is over with it: a later advertise() counts its own failures from zero, and a contest of it has a minute of its own.
    this.failedAttempts.delete(service);

    const advertisement = this.advertisements.get(service);

    if (!advertisement) {
      return;
    }

    this.advertisements.delete(service);
    clearTimeout(advertisement.timer);

    if (advertisement.prober) {
      advertisement.prober.cancel();
      service.serviceState = ServiceState.UNANNOUNCED;
    }

    for (const callback of advertisement.callbacks) {
      callback();
    }
  }

  private republishService(service: CiaoService, callback: PublishCallback, delayAnnounce = false): void {
    const underWay = this.advertisements.get(service);

    if (underWay) {
      // A probe starts over, and whoever waits for it goes on waiting. An attempt that is still to come needs nothing.
      underWay.prober?.startOver();
      callback();
      return;
    }

    if (this.announcedServices.get(service.getLowerCasedFQDN()) !== service) {
      throw new Error("Can't republish a service which isn't announced. Received " + service.serviceState + " for service " + service.getFQDN());
    }

    debug("[%s] Readvertising service...", service.getFQDN());

    this.takeOffTheNetwork(service);
    this.advertiseService(service, callback, delayAnnounce ? 1000 : 0);
  }

  // Has a service that is announced or being announced answer no more, in this same call, so that it can be probed again or withdrawn.
  private takeOffTheNetwork(service: CiaoService): void {
    Responder.takeAnnouncementOver(service);
    this.clearService(service);
    service.serviceState = ServiceState.UNANNOUNCED;
  }

  /* Withdraws a service, whatever state it is in, and settles once nothing it announced is left to withdraw. Whatever is in flight for the service is taken
   * over in this same call: its prober or its announcement is cancelled and let go of, and the goodbye starts before any other code runs, so no
   * advertise() can land between the two. The handlers of what was cancelled run after that, find they no longer hold the service, and write nothing.
   *
   * A goodbye goes out exactly when there is a name for it to withdraw (see namesToWithdraw), and never twice: a withdrawal that finds a goodbye being sent joins it.
   */
  private unpublishService(service: CiaoService, callback?: UnpublishCallback): Promise<void> {
    const announcer = service.currentAnnouncer;
    let goodbye: Promise<void> | undefined = undefined;

    this.endAdvertisement(service);

    if (announcer?.isSendingGoodbye()) {
      // A cancelled goodbye reads as settled here as it does for the caller that started it (see goodbye).
      goodbye = announcer.awaitAnnouncement().catch(reason => {
        if (reason !== Announcer.CANCEL_REASON) {
          return Promise.reject(reason);
        }
      });
    } else {
      debug("[%s] Removing service from the network", service.getFQDN());

      if (service.serviceState === ServiceState.ANNOUNCED || service.serviceState === ServiceState.ANNOUNCING) {
        this.takeOffTheNetwork(service);
      }

      const names = this.namesToWithdraw(service);

      if (names.size > 0) {
        goodbye = this.goodbye(service, names);
      } else {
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

  private probe(service: CiaoService, advertisement: Advertisement): Promise<void> {
    if (service.serviceState !== ServiceState.UNANNOUNCED) {
      throw new Error("Can't probe for a service which is announced already. Received " + service.serviceState + " for service " + service.getFQDN());
    }

    service.rebuildServiceRecords();
    service.serviceState = ServiceState.PROBING;
    advertisement.prober = new Prober(this, this.server, service);

    return advertisement.prober.probe();
  }

  // Announces a service that was probed. An announcement that fails has the service probed and announced again after two seconds.
  private announce(service: CiaoService): void {
    if (service.serviceState !== ServiceState.PROBED) {
      throw new Error("Cannot announce service which was not probed unique. Received " + service.serviceState + " for service " + service.getFQDN());
    }
    assert(service.currentAnnouncer === undefined, "Service " + service.getFQDN() + " is already announcing!");

    service.serviceState = ServiceState.ANNOUNCING;

    // A probe can take less than a second, and the service can have been announced right up to it, so its records may have gone out less than a second ago.
    const announcer = new Announcer(this.server, service, {
      carriesType: interfaceName => this.carriesType(service, interfaceName),
      repetitions: Announcer.STEP_REPETITIONS,
      waitOutSecond: true,
    });
    service.currentAnnouncer = announcer;

    const serviceFQDN = service.getLowerCasedFQDN();

    this.servicesWithRecordsOut.set(service, new Set([ serviceFQDN, service.getLowerCasedHostname() ]));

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

    // Whoever asked for the service was called back as the announcement began, so an error that ends the retry has nobody else to go to, and an unhandled rejection
    // would crash the host process (homebridge/ciao#69).
    const giveUp = (error?: Error | null): void => {
      if (error) {
        console.error(`[${service.getFQDN()}] giving up advertising after retry: ${errorMessage(error)}`);
      }
    };

    // Each handler writes only while its announcer still holds the service. A withdrawal that took the service over has cleared it from the announced services
    // and may have a goodbye under way, so by then the outcome of this announcement concerns nobody, a failure included.
    announcer.announce().then(() => {
      if (service.currentAnnouncer !== announcer) {
        return;
      }

      service.serviceState = ServiceState.ANNOUNCED;
      service.currentAnnouncer = undefined;
      this.endFailedAttempts(service);

      if (service.restoreOwed) {
        this.restoreRecords(service);
      }
    }, reason => {
      if (service.currentAnnouncer !== announcer) {
        return;
      }

      this.takeOffTheNetwork(service);

      // debug, not console: this retries itself in 2 seconds and usually succeeds, so it is not something the consumer can act on. Whatever actually broke, a
      // socket or a bind error, is still reported loudly by MDNSServer, which owns it (homebridge/ciao#72).
      debug(`[${service.getFQDN()}] failed announcing with reason: ${reason}. Trying again in 2 seconds!`);
      this.noteFailedAttempt(service, "announcing", reason);
      this.advertiseService(service, giveUp, 2000);
    }).catch(giveUp);
  }

  /* Whether the announcements of a service on an interface carry the pointer to its type. One record stands for every service of the type, so the one of them that was
   * announced first, or began to be, carries it there and the others leave it out (RFC 6762 6). When that one is withdrawn, the next in line carries it from then on.
   */
  private carriesType(service: CiaoService, interfaceName: InterfaceName): boolean {
    return service === Array.from(this.announcedServices.values())
      .find(other => other.getLowerCasedTypePTR() === service.getLowerCasedTypePTR() && other.advertisesOnInterface(interfaceName));
  }

  /* Announces records of an announced service again, to tell them once more or to tell of an update. The service is ANNOUNCING under its announcer meanwhile, as in
   * announce, and ANNOUNCED once that has settled, whether it went through, failed or was canceled. Only a failure rejects the returned promise: a cancel
   * resolves it, as whatever canceled the announcement had something better to do. As in announce, one that went through is followed by a packet of every record when
   * those came to be owed once more after its last packet was built.
   */
  private announceAgain(service: CiaoService, options: AnnouncerOptions): Promise<void> {
    assert(service.currentAnnouncer === undefined, "Service " + service.getFQDN() + " is already announcing!");

    // An announcer only ever holds a service that is ANNOUNCING, and it stops sending for one that is not.
    service.serviceState = ServiceState.ANNOUNCING;

    const announcer = new Announcer(this.server, service, { ...options, carriesType: name => this.carriesType(service, name), staysAnnounced: true });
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

    return announcer.announce().then(() => {
      if (release() && service.restoreOwed) {
        this.restoreRecords(service);
      }
    }, reason => {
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
   * TXT record, with the service's NSEC beside it, and every record in a packet that leaves while those are owed once more (see restoreRecords). For an address that
   * went it carries every record, as each name and type it announces replaces what other hosts hold of it (RFC 6762 10.2), so an address that is no longer among them
   * leaves their caches while another address of its type is announced.
   *
   * A step still under way for an older TXT set is taken over. So is the one packet that tells every record once more, for as long as they are owed: the first packet of
   * the step does that in its place, and leaves when that one would have. Any other announcement goes first: the update resumes a second after that has settled, as a
   * record is multicast on an interface no more than once a second (RFC 6762 6), and has nothing left to do when that announcement carried the change.
   *
   * A step that begins with every record, for an address that went or for records owed once more, has its first packet leave no sooner than a second after the last one
   * that announced the service, which can be one of the step it takes over. An update past the rate of its service waits for its turn, and a step under way goes on
   * meanwhile, its packets carrying the records as they are by then.
   */
  private announceUpdate(service: CiaoService): void {
    const announcer = service.currentAnnouncer;
    const owed = service.addressesUnannounced || service.txtUnannounced;
    const takesOver = announcer?.isAnnouncingUpdate() || service.restoreOwed && announcer?.isRestoringRecords();

    if (owed && announcer && !takesOver) {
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
      waitOutSecond: addressesUnannounced || service.restoreOwed,
    }).catch(reason => {
      // Nothing retries the update, so what it carried stays owed, and the next announcement of the service or the next update carries it.
      service.addressesUnannounced ||= addressesUnannounced;
      service.txtUnannounced = true;

      Responder.reportFailure(reason, message => console.log(`[${service.getFQDN()}] failed to broadcast records update: ${message}`));
    });
  }

  /* Has every record of an announced service told once more, as a response of another host has one of them leave the caches too soon. An announcement under way does so
   * with its next packet, or is followed by one when its last is on its way already. Where there is none, one packet does, no sooner than a second after the last that
   * announced the service. So a host that goes on sending such responses, as a repeater that cuts every ttl does, is answered once a second and no more (RFC 6762 6).
   */
  private restoreRecords(service: CiaoService): void {
    service.restoreOwed = true;

    if (service.currentAnnouncer) {
      return;
    }

    this.announceAgain(service, { repetitions: 1, waitOutSecond: true }).catch(reason => {
      Responder.reportFailure(reason, message => {
        console.warn(`CIAO: [${service.getFQDN()}] The records of the service could not be announced again: ${message}`);
      });
    });
  }

  // Tells of an announcement that failed, in debug alone when the network was away, which is no fault to report. The announcer hands on the outcome of every send as the
  // cause, and an error without one when the packet could not be built.
  private static reportFailure(reason: Error, tell: (message: string) => void): void {
    (Array.isArray(reason.cause) && !reason.cause.some(isFaultToReport) ? debug : tell)(errorMessage(reason));
  }

  /* The names whose records a service withdraws when it leaves now: those it has records out under, but for a hostname whose addresses another service of this Responder
   * still needs (#20). Any that has records out under it as well needs them, one that is re-probing among them, which answers no questions meanwhile. A service saying
   * goodbye itself needs them no longer, so when several leave together, as on shutdown, the last one withdraws them. No addresses are compared, as a service that
   * publishes other ones never has the hostname out beside this one (see getServicesAheadOf).
   */
  private namesToWithdraw(service: CiaoService): Set<string> {
    const names = new Set(this.servicesWithRecordsOut.get(service));
    const hostname = service.getLowerCasedHostname();

    for (const other of this.servicesWithRecordsOut.keys()) {
      if (other !== service && this.isOut(other, hostname) && !other.currentAnnouncer?.isSendingGoodbye()) {
        names.delete(hostname);
        break;
      }
    }

    return names;
  }

  private goodbye(service: CiaoService, names: ReadonlySet<string>): Promise<void> {
    assert(service.currentAnnouncer === undefined, "Service " + service.getFQDN() + " is already announcing!");

    service.serviceState = ServiceState.ANNOUNCING;

    const announcer = new Announcer(this.server, service, { goodbye: names, repetitions: 1 });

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
    // A service that waits for its next attempt builds its records then, and one that says goodbye has nothing to follow.
    for (const [ service, { prober } ] of this.advertisements) {
      if (prober) {
        service.handleNetworkInterfaceUpdate(change);
      }
    }

    for (const service of this.announcedServices.values()) {
      service.handleNetworkInterfaceUpdate(change);
    }
  }

  /**
   * @private method called by the MDNSServer when an incoming query needs to be handled
   */
  handleQuery(packet: DNSPacket, endpoint: EndpointInfo): void {
    const start = Date.now();

    this.handleProbe(packet, endpoint);

    const endpointId = endpoint.address + ":" + endpoint.port + ":" + endpoint.interface; // used to match truncated queries

    const previousQuery = this.truncatedQueries.get(endpointId);
    if (previousQuery) {
      const truncatedQueryResult = previousQuery.appendDNSPacket(packet);

      switch (truncatedQueryResult) {
        case TruncatedQueryResult.AGAIN_TRUNCATED:
          debug("[%s] Received a query marked as truncated, waiting for more to arrive", endpointId);
          return; // wait for the next packet
        case TruncatedQueryResult.FINISHED:
          this.truncatedQueries.delete(endpointId);
          packet = previousQuery.getPacket(); // replace packet with the complete deal

          debug("[%s] No more of the truncated query is waited for. Received %d packets taking a total of %d ms",
            endpointId, previousQuery.getArrivedPacketCount(), previousQuery.getTotalWaitTime());
          break;
      }
    } else if (packet.flags.truncation && endpoint.port === MDNSServer.MDNS_PORT && this.truncatedQueries.size < Responder.MAX_TRUNCATED_QUERIES) {
      // RFC 6762 18.5 truncate flag indicates that additional known-answer records follow shortly. Only a Multicast DNS querier sends those, from port 5353. A
      // querier on any other port is a simple resolver, owed the answer a conventional DNS server gives (RFC 6762 6.7), and such a server waits for nothing, so its
      // query is answered at once whatever the flag says.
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

  /* Puts the probe of another host to a tiebreak against each service that is being probed for a name of it (RFC 6762 8.2). A probe is a query that states, in its
   * authority section, the records its host proposes for the names it asks for. It is weighed as it comes, each packet of it by itself, as a name's question and its
   * records share one. The known answers that a truncated query waits for have no part in it.
   */
  private handleProbe(packet: DNSPacket, endpoint: EndpointInfo): void {
    if (packet.authorities.size === 0 || this.advertisements.size === 0) {
      return;
    }

    const asked = new Set(Array.from(packet.questions.values(), question => question.getLowerCasedName()));
    const proposed = Array.from(packet.authorities.values());

    for (const [ service, { prober } ] of this.advertisements) {
      // What is heard ahead of the first query of an attempt contests nothing.
      if (prober?.hasAsked() && prober.losesTo(asked, proposed, endpoint.interface)) {
        this.noteContest(service);
        prober.pause();
      }
    }
  }

  // The answers of a response, each told by its name without regard to letter case (RFC 6762 16), its type, its class and its data.
  private static answersOf(response: QueryResponse): string[] {
    return Array.from(response.asPacket().answers.values(), record => [ record.getLowerCasedName(), record.type, record.class, record.dataAsString() ].join(" "));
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

    /* What the questions of this query were given so far, by either kind of answer. A response goes out where it brings an answer that no question ahead of its own was
     * given, and with its additional records it is left out otherwise. One that brings a new answer goes out whole, those given before among it, as the records of a
     * unique set are sent together or not at all (RFC 6762 10.2). The two kinds are kept apart, as a unicast answer reaches the querier alone and a multicast one is for
     * every host on the network.
     */
    const givenByMulticast = new Set<string>();
    const givenByUnicast = new Set<string>();

    for (const question of packet.questions.values()) {
      const byUnicast = isUnicastQuerier || question.unicastResponseFlag && !this.ignoreUnicastResponseFlag;
      const responses = byUnicast ? unicastResponses : multicastResponses;
      const given = byUnicast ? givenByUnicast : givenByMulticast;
      const brought: string[] = [];

      for (const response of this.answerQuestion(question, endpoint.interface, packet.answers)) {
        const answers = Responder.answersOf(response);

        if (answers.some(answer => !given.has(answer))) {
          responses.push(response);
          brought.push(...answers);
        }
      }

      for (const answer of brought) {
        given.add(answer);
      }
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

    // RFC 6762 9: a conflicting record counts in whichever section of the response it stands.
    const records = [ ...packet.answers.values(), ...packet.authorities.values(), ...packet.additionals.values() ];
    const heard = Map.groupBy(records, record => record.getLowerCasedName());
    // The names of ours that the response holds for another host, one for each service that is announced or gives a name up to it, so a response that holds both of its
    // names is one conflict for it. A name is one conflict as well, however many services share it, as those with one hostname do.
    const contested = new Set<string>();

    for (const [ service, { prober } ] of this.advertisements) {
      // What is heard ahead of the first query of an attempt answers nothing (RFC 6762 8.1).
      const asking = prober?.hasAsked() ? prober : undefined;
      // Whether it stands among those with records out, whatever names it has left there: one whose instance name was claimed goes on hearing claims on its hostname.
      const stillOut = this.servicesWithRecordsOut.has(service);

      // A service that neither asks nor has records out has nothing a response could take. While it waits for its first attempt it has no records to weigh one against
      // either. A response sent to this host alone counts for one that asked and for no other, as only a query calls for one (RFC 6762 6).
      if (!asking && (!stillOut || endpoint.direct)) {
        continue;
      }

      const { claimed } = service.judge(heard, endpoint.interface);

      if (asking && claimed.size > 0) {
        this.noteContest(service);

        // The name is read ahead of the claim, which can have the service take another.
        const name = Responder.contestedName(service, claimed);

        // A first claim costs no name and is no conflict to count, as a host that holds the name brings a second one with its next answer. Were both counted, half as
        // many contested services as the limit allows would hold the probes back.
        if (asking.handleClaim(claimed)) {
          contested.add(name);
        }
      }

      // A service that waits to be probed again, or is being probed, answers nothing while its records are still out, and a claim takes a name out as it does for one
      // that is announced. Nothing more is due: it is off the network already, and the probe ahead of its next announcement decides the name. So a claim on one that
      // waits is no conflict to count.
      if (stillOut) {
        this.takeOut(service, claimed);
      }
    }

    // No announced service has asked anything. No other host heard a response sent to this one alone either, so none of them lost a record of ours to it.
    if (!endpoint.direct) {
      for (const service of this.announcedServices.values()) {
        const { claimed, toRestore } = service.judge(heard, endpoint.interface);

        if (claimed.size > 0) {
          contested.add(Responder.contestedName(service, claimed));
          this.noteContest(service);

          this.takeOut(service, claimed);

          // RFC 6762 9: the service gives up answering and probes for its names again, which decides who keeps them.
          this.republishService(service, error => {
            if (error) {
              // A republish retries a failed advertisement itself and calls back with no error. Should one ever arrive it is reported here, and what to do
              // about it is left to the application: a library does not end the process it runs in.
              console.warn(`CIAO: [${service.getFQDN()}] Failed to re-announce the service after a conflict: ${error.stack ?? error}`);
            }
          }, true);
        } else if (toRestore.length > 0) {
          this.restoreRecords(service);
        }
      }
    }

    contested.forEach(() => this.conflictRate.count());
  }

  // The one name of a service that counts as contested when another host claims those given: its instance name if it is among them, and its hostname otherwise. So what a
  // response counts for does not depend on the order of its records.
  private static contestedName(service: CiaoService, claimed: ReadonlySet<string>): string {
    return claimed.has(service.getLowerCasedFQDN()) ? service.getLowerCasedFQDN() : service.getLowerCasedHostname();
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
