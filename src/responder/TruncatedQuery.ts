/* eslint-disable @typescript-eslint/no-unsafe-declaration-merging */
import { EventEmitter } from "events";
import type { DNSPacket } from "../coder/DNSPacket.ts";

type Timeout = NodeJS.Timeout;

export const TruncatedQueryResult = {
  AGAIN_TRUNCATED: 1,
  FINISHED: 2,
} as const;

export type TruncatedQueryResult = typeof TruncatedQueryResult[keyof typeof TruncatedQueryResult];

export const TruncatedQueryEvent = {
  TIMEOUT: "timeout",
} as const;

export type TruncatedQueryEvent = typeof TruncatedQueryEvent[keyof typeof TruncatedQueryEvent];

export declare interface TruncatedQuery {

  on(event: "timeout", listener: () => void): this;

  emit(event: "timeout"): boolean;

}

export class TruncatedQuery extends EventEmitter {

  // How many packets one query takes. The questions and the known answers of each are held until the query is answered, and every answer is then looked up among those
  // known answers, so the number bounds what a query holds, what answering it costs and how long it waits.
  private static readonly MAX_PACKETS = 8;

  private readonly timeOfArrival: number;
  private readonly packet: DNSPacket;
  // The packets the query holds, the one it began with among them.
  private arrivedPackets = 1;

  private timer: Timeout;

  constructor(packet: DNSPacket) {
    super();
    this.timeOfArrival = Date.now();
    this.packet = packet;

    this.timer = this.resetTimer();
  }

  public getPacket(): DNSPacket {
    return this.packet;
  }

  public getArrivedPacketCount(): number {
    return this.arrivedPackets;
  }

  public getTotalWaitTime(): number {
    return Date.now() - this.timeOfArrival;
  }

  /**
   * Joins the next packet of the query to those that came before it. A packet marked as truncated says that more known answers follow, and the wait for them starts anew
   * with it (RFC 6762 7.2). One without the mark completes the query, and so does the one that fills it, whether or not it is marked.
   *
   * @param packet - The packet that arrived.
   * @returns Whether the query waits for more, or is finished and is to be answered with what it holds.
   */
  public appendDNSPacket(packet: DNSPacket): TruncatedQueryResult {
    this.packet.combineWith(packet);

    this.arrivedPackets++;

    if (packet.flags.truncation && this.arrivedPackets < TruncatedQuery.MAX_PACKETS) {
      this.resetTimer();
      return TruncatedQueryResult.AGAIN_TRUNCATED;
    }

    // The query is over, so its timer must not fire anymore: the Responder forgets this query by its endpoint, and the timeout would forget whatever query the same
    // endpoint has started by then.
    this.cancel();

    return TruncatedQueryResult.FINISHED;
  }

  /**
   * Stops waiting for the rest of the query: the timer is stopped and the timeout is never emitted.
   */
  public cancel(): void {
    clearTimeout(this.timer);
    this.removeAllListeners();
  }

  private resetTimer(): Timeout {
    if (this.timer) {
      clearTimeout(this.timer);
    }

    // timeout in time interval between 400-500ms
    this.timer = setTimeout(this.timeout.bind(this), 400 + Math.random() * 100);
    this.timer.unref(); // don't let a stalled truncated-query handshake keep the loop alive
    return this.timer;
  }

  private timeout(): void {
    this.emit(TruncatedQueryEvent.TIMEOUT);
    this.removeAllListeners();
  }

}
