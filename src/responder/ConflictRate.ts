/**
 * The pause that a Responder makes ahead of its probes while its services keep meeting conflicts. RFC 6762 8.1 has a host that met fifteen conflicts within ten seconds
 * wait at least five before each further attempt to probe, so one with a fault does not flood the network. It counts for the host and not for each name, so the services
 * of a Responder share one count. Another Responder on the host counts the conflicts of its own.
 *
 * The RFC names no end to that rule. The pause itself thins the conflicts out, so where few names are contested fewer than fifteen fall within ten seconds though
 * another host contests them as before. Each conflict therefore begins the pause again until ten seconds have passed without one.
 */
export class ConflictRate {

  // How many conflicts within how many milliseconds begin a pause, and for how many it lasts. A conflict begins it again until that period has passed without one.
  private static readonly LIMIT = 15;
  private static readonly PERIOD = 10000;
  private static readonly PAUSE = 5000;

  // When each conflict of the latest period was met, the oldest first, and no more of them than the limit counts.
  private latest: number[] = [];
  // When the conflict was met that last began a pause.
  private pausedAt = -Infinity;

  /**
   * Counts a conflict: a name of ours that a response of another host claims from an announced service, or that a service being probed gives up to one. A response that
   * does so with both names of one service is a single conflict, and one that costs a service a wait alone is none.
   */
  public count(): void {
    const now = Date.now();

    // A system clock that was set back shows the conflicts met before as still to come. They count no more, or single conflicts would add up to the limit with them.
    this.latest = [ ...this.latest.filter(at => at <= now && now - at < ConflictRate.PERIOD), now ].slice(-ConflictRate.LIMIT);

    // A pause that the clock shows as still to come is over as well, so a conflict does not begin it again.
    if (this.latest.length === ConflictRate.LIMIT || now >= this.pausedAt && now - this.pausedAt < ConflictRate.PERIOD) {
      this.pausedAt = now;
    }
  }

  /**
   * @returns How many milliseconds the next attempt to probe has to wait, 0 when it need not.
   */
  public pause(): number {
    const elapsed = Date.now() - this.pausedAt;

    // A system clock that was set back shows the pause as still to come, which would last as long as the clock went back. The pause is then over.
    return elapsed < 0 ? 0 : Math.max(ConflictRate.PAUSE - elapsed, 0);
  }

}
