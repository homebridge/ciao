/**
 * The rate at which the updates of one service are announced. RFC 6762 8.4 asks a host to update its records no more than ten times a minute, so a service holds
 * ten credits, spends one on each update it announces, and gets one back every six seconds until it holds ten again. Apple's mDNSResponder counts with the same
 * numbers. A burst of updates after a quiet spell goes out at once, and a service that keeps updating settles at ten a minute.
 */
export class UpdateRate {

  private static readonly CREDITS = 10;
  // How long one credit takes to come back, in milliseconds.
  private static readonly CREDIT_INTERVAL = 6000;

  private credits = UpdateRate.CREDITS;
  /**
   * The time the last credit came back, or the first one of a full count was spent.
   */
  private countedFrom = 0;

  /**
   * Spends a credit, if there is one.
   *
   * @returns 0 when a credit was spent, and otherwise how many milliseconds it takes until the next one is there.
   */
  public spend(): number {
    const now = Date.now();
    // A system clock that was set back shows a time before the count began. The count then begins again, or the next credit would be as far off as the clock
    // went back.
    const from = Math.min(this.countedFrom, now);
    const returned = Math.floor((now - from) / UpdateRate.CREDIT_INTERVAL);

    if (this.credits + returned >= UpdateRate.CREDITS) {
      this.credits = UpdateRate.CREDITS;
      this.countedFrom = now;
    } else {
      this.credits += returned;
      this.countedFrom = from + returned * UpdateRate.CREDIT_INTERVAL;
    }

    if (this.credits === 0) {
      return this.countedFrom + UpdateRate.CREDIT_INTERVAL - now;
    }

    this.credits--;
    return 0;
  }

}
