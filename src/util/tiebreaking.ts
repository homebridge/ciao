import type { ResourceRecord } from "../coder/ResourceRecord.ts";

/**
 * Comparator for two ResourceRecords according to RFC 6762 8.2. "Simultaneous ProbeTiebreaking":
 *    The determination of "lexicographically later" is performed by first
 *    comparing the record class (excluding the cache-flush bit described
 *    in Section 10.2), then the record type, then raw comparison of the
 *    binary content of the rdata without regard for meaning or structure.
 *
 * @param recordA - record a
 * @param recordB - record b
 * @returns -1 if record a < record b, 0 if record a == record b, 1 if record a > record b
 */
export function rrComparator(recordA: ResourceRecord, recordB: ResourceRecord): number {
  // We return the sign of a difference, not the difference itself...runTiebreaking hands this result back as a TiebreakingResult, and a raw difference need
  // not be one of its members.
  if (recordA.class !== recordB.class) {
    return Math.sign(recordA.class - recordB.class);
  }

  if (recordA.type !== recordB.type) {
    return Math.sign(recordA.type - recordB.type);
  }

  // now follows a raw comparison of the binary data
  const aData = recordA.getRawData();
  const bData = recordB.getRawData();
  const maxLength = Math.max(aData.length, bData.length); // get the biggest length

  for (let i = 0; i < maxLength; i++) {
    if (i >= aData.length && i < bData.length) { // a ran out of data and b still holds data
      return -1;
    } else if (i >= bData.length && i < aData.length) { // b ran out of data and a still hold data
      return 1;
    }

    const aByte = aData.readUInt8(i);
    const bByte = bData.readUInt8(i);

    if (aByte !== bByte) {
      return aByte < bByte? -1: 1;
    }
  }

  // if we reach here we have a tie. both records represent the SAME data.
  return 0;
}

export const TiebreakingResult = {
  /**
   * The opponent is considered the winner
   */
  OPPONENT: -1,
  /**
   * Both try to expose the exact same data
   */
  TIE: 0,
  /**
   * The host is considered the winner
   */
  HOST: 1,
} as const;

export type TiebreakingResult = typeof TiebreakingResult[keyof typeof TiebreakingResult];

/**
 * Runs the tiebreaking algorithm to resolve the race condition of simultaneous probing. Both sets are sorted here, as RFC 6762 8.2.1 compares them in that order
 * and a packet can hold its records in any.
 *
 * @param {ResourceRecord[]} host - list of records the host wants to publish
 * @param {ResourceRecord[]} opponent - list of records the opponent wants to publish
 * @returns the result {@see TiebreakingResult} of the tiebreaking algorithm
 */
export function runTiebreaking(host: ResourceRecord[], opponent: ResourceRecord[]): TiebreakingResult {
  const ours = host.toSorted(rrComparator);
  const theirs = opponent.toSorted(rrComparator);
  const maxLength = Math.max(ours.length, theirs.length);

  for (let i = 0; i < maxLength; i++) {
    if (i >= ours.length && i < theirs.length) { // host runs out of records and opponent still has some
      return TiebreakingResult.OPPONENT; // opponent wins
    } else if (i >= theirs.length && i < ours.length) { // opponent runs out of records and host still has some
      return TiebreakingResult.HOST; // host wins
    }

    const recordComparison = rrComparator(ours[i], theirs[i]);
    if (recordComparison !== 0) {
      return recordComparison as TiebreakingResult;
    }
  }

  return TiebreakingResult.TIE; // they expose the exact same data
}
