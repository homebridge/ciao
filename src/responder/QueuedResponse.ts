import type { DNSPacket } from "../coder/DNSPacket.ts";
import type { InterfaceName } from "../NetworkManager.ts";
import type { QueryResponse } from "./QueryResponse.ts";

type Timeout = NodeJS.Timeout;

/**
 * What the Responder answers questions from, read at one moment: how often a service has stopped answering, and how often the records of the services that
 * answer were built, added up. Equal readings mean that no record changed between them. While no service has left, a service that joins or rebuilds its
 * records can only raise the sum, and a service that leaves raises the first count, so no change of one can hide behind a change of the other.
 */
export interface AnswerState {
  departures: number;
  generations: number;
}

/**
 * Represents a delay response packet which is going to be sent over multicast.
 */
export class QueuedResponse {

  public static readonly MAX_DELAY = 500; // milliseconds

  private readonly packet: DNSPacket;
  private readonly interfaceName: InterfaceName;
  private answerState: AnswerState;

  private timeOfCreation = Date.now(); // epoch time millis
  estimatedTimeToBeSent = 0; // epoch time millis
  private delay = -1;
  private timer?: Timeout;

  delayed?: boolean; // indicates that this object is invalid, got delayed (combined with another object)

  /**
   * @param packet - The response to send.
   * @param interfaceName - The interface to send it on.
   * @param answerState - What the Responder answered from when it built the packet.
   */
  constructor(packet: DNSPacket, interfaceName: InterfaceName, answerState: AnswerState) {
    this.packet = packet;
    this.interfaceName = interfaceName;
    this.answerState = answerState;
  }

  public getPacket(): DNSPacket {
    return this.packet;
  }

  /**
   * Whether every record in the packet is one the Responder still answers with, told from what it answers from now. A false says only that a record may have
   * changed, and the records then have to be compared.
   *
   * @param current - What the Responder answers from now.
   */
  public isCurrent(current: AnswerState): boolean {
    return this.answerState.departures === current.departures && this.answerState.generations === current.generations;
  }

  /**
   * This method returns the total delay of the represented dns response packet.
   * If this QueuedResponse consists of already combined packets
   * (meaning other packets already got delayed in order to be sent out with this packet),
   * the totalDelay will represent the maximum delay of any contained packet.
   *
   * @returns The total delay.
   */
  public getTimeSinceCreation(): number {
    return Date.now() - this.timeOfCreation;
  }

  public getTimeTillSent(): number {
    return Math.max(0, this.estimatedTimeToBeSent - Date.now());
  }

  public calculateRandomDelay(): void {
    this.delay = Math.random() * 100 + 20; // delay of 20ms - 120ms
    this.estimatedTimeToBeSent = Date.now() + this.delay;
  }

  public scheduleResponse(callback: () => void): void {
    this.timer = setTimeout(callback, this.delay);
    this.timer.unref(); // timer doesn't prevent termination
  }

  public delayWouldBeInTimelyManner(next: QueuedResponse): boolean {
    const delay = next.estimatedTimeToBeSent - this.timeOfCreation;
    return delay <= QueuedResponse.MAX_DELAY;
  }

  /**
   * Combines this queue response packet with the {@code next} queued response packet if those can be combined.
   * Packets can be combined if the udpPayloadSize allows for it AND if the current packet
   * won't be delayed more than 500 ms from its time of creation AND the packets get sent on the same interface.
   *
   * @param next - A queued response which is schedule AFTER the current queued response.
   * @returns {@code true} will be returned if the queued response was combined with the specified {@code next} response.
   */
  public combineWithNextPacketIfPossible(next: QueuedResponse): boolean {
    // The caller has already checked delayWouldBeInTimelyManner(next), so it is not checked again here.
    if (this.interfaceName !== next.interfaceName) {
      // can't combine packets which get sent via different interfaces
      return false;
    }

    if (!next.packet.canBeCombinedWith(this.packet)) {
      // packets can't be combined
      return false;
    }

    next.packet.combineWith(this.packet);
    next.timeOfCreation = Math.min(this.timeOfCreation, next.timeOfCreation);
    // The combined packet is only as current as the older of the two, whose reading is the lower one.
    next.answerState = {
      departures: Math.min(this.answerState.departures, next.answerState.departures),
      generations: Math.min(this.answerState.generations, next.answerState.generations),
    };

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }

    this.delayed = true;

    return true;
  }

  public cancel(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  public combineWithUniqueResponseIfPossible(response: QueryResponse, interfaceName: string): boolean {
    if (this.interfaceName !== interfaceName) {
      // can't combine packets which get sent via different interfaces
      return false;
    }

    if (!this.packet.canBeCombinedWith(response.asPacket())) {
      return false; // packets can't be combined
    }

    // The response was built just now, so the reading this packet carries is the older one and stands for both.
    this.packet.combineWith(response.asPacket());
    return true;
  }

}
