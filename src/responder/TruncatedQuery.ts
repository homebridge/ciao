/* eslint-disable @typescript-eslint/no-unsafe-declaration-merging */
import { EventEmitter } from "events";
import type { DNSPacket } from "../coder/DNSPacket.ts";

type Timeout = NodeJS.Timeout;

export const TruncatedQueryResult = {
  ABORT: 1,
  AGAIN_TRUNCATED: 2,
  FINISHED: 3,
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

  private readonly timeOfArrival: number;
  private readonly packet: DNSPacket;
  private arrivedPackets = 1; // just for the stats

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

  public appendDNSPacket(packet: DNSPacket): TruncatedQueryResult {
    this.packet.combineWith(packet);

    this.arrivedPackets++;

    if (packet.flags.truncation) { // if the appended packet is again truncated, restart the timeout
      const time = Date.now();

      if (time - this.timeOfArrival > 5 * 1000) { // if the first packet, is more than 5 seconds old, we abort
        // The query is over, so its timer must not fire anymore: the Responder forgets this query by its endpoint, and the timeout would forget whatever
        // query the same endpoint has started by then.
        this.cancel();

        return TruncatedQueryResult.ABORT;
      }

      this.resetTimer();
      return TruncatedQueryResult.AGAIN_TRUNCATED;
    } else {
      this.cancel();

      return TruncatedQueryResult.FINISHED;
    }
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
