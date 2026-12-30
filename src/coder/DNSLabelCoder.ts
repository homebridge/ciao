import assert from "assert";
import { escapeLabel, MAX_LABEL_OCTETS, MAX_NAME_OCTETS, splitLabels } from "../util/dns-labels.ts";
import { NameLimitExceededError } from "../util/errors.ts";
import type { DecodedData } from "./DNSPacket.ts";

interface WrittenName {
  // The raw labels of the name, ending with the empty root label.
  labels: string[];
  // The offset in the buffer at which each label is written, in the order of the labels, and -1 where that offset is unknown.
  writtenLabels: number[];
}

interface DecodedName {
  name: string;
  readBytes: number;
  // The bytes the name takes on the wire once expanded, the root label included.
  length: number;
  // How many compression pointers were followed to read the whole name.
  pointerHops: number;
}

interface NameLength {
  // The raw labels of the name, ending with the empty root label.
  labels: string[];
  // The bytes the name takes when encoded, a compression pointer standing in for the suffix it shares with a name measured before it.
  length: number;
  // The bytes each label takes, its length byte included, ending with the root label's single byte.
  labelLengths: number[];
}

export class DNSLabelCoder {

  static DISABLE_COMPRESSION = false;

  // RFC 1035 4.1.4. Message compression:
  //  In order to reduce the size of messages, the domain system utilizes a
  //   compression scheme which eliminates the repetition of domain names in a
  //   message.  In this scheme, an entire domain name or a list of labels at
  //   the end of a domain name is replaced with a pointer to a PRIOR occurrence
  //   of the same name.
  //
  //  The compression scheme allows a domain name in a message to be
  //  represented as either:
  //    - a sequence of labels ending in a zero octet
  //    - a pointer
  //    - a sequence of labels ending with a pointer

  // RFC 6762 name compression for rdata should be used in: NS, CNAME, PTR, DNAME, SOA, MX, AFSDB, RT, KX, RP, PX, SRV, NSEC

  private static readonly POINTER_MASK = 0xC000; // 2 bytes, starting with 11
  private static readonly POINTER_MASK_ONE_BYTE = 0xC0; // same deal as above, just on a 1 byte level
  private static readonly NOT_POINTER_MASK = 0x3FFF;

  // A well-formed name needs at most one pointer for each of its labels, the root label among them, and MAX_NAME_OCTETS bounds how many labels a name can hold, so
  // a longer chain of pointers is malformed.
  private static readonly MAX_POINTER_HOPS = 128;

  private buffer?: Buffer;
  readonly legacyUnicastEncoding: boolean;

  private readonly trackedLengths: NameLength[] = [];
  private readonly writtenNames: WrittenName[] = [];
  private readonly decodedNames: Map<number, DecodedName> = new Map(); // names read from the current buffer, by offset

  constructor(legacyUnicastEncoding?: boolean) {
    this.legacyUnicastEncoding = legacyUnicastEncoding || false;
  }

  public initBuf(buffer?: Buffer): void {
    this.buffer = buffer;
    this.decodedNames.clear();
  }

  public getUncompressedNameLength(name: string): number {
    if (name === ".") {
      return 1; // root label takes one zero byte
    }
    assert(name.endsWith("."), "Supplied illegal name which doesn't end with the root label!");

    let length = 0;
    const labels: string[] = splitLabels(name);

    for (let i = 0; i < labels.length; i++) {
      const label = labels[i];
      if (!label && i < labels.length - 1) {
        assert.fail("Label " + i  + " in name '" + name + "' was empty");
      }

      length += DNSLabelCoder.getLabelLength(label);
    }

    return length;
  }

  public getNameLength(name: string): number {
    if (DNSLabelCoder.DISABLE_COMPRESSION) {
      return this.getUncompressedNameLength(name);
    }

    if (name === ".") {
      return 1; // root label takes one zero byte and is not compressible
    }
    assert(name.endsWith("."), "Supplied illegal name which doesn't end with the root label!");

    const labels: string[] = splitLabels(name);
    const labelLengths: number[] = labels.map(label => DNSLabelCoder.getLabelLength(label));

    const nameLength: NameLength = {
      labels: labels,
      length: 0, // total length needed for encoding (with compression enabled)
      labelLengths: labelLengths,
    };

    let candidateSharingLongestSuffix: NameLength | undefined = undefined;
    let longestSuffixLength = 0; // amount of labels which are identical

    // pointers MUST only point to PRIOR label locations
    for (let i = 0; i < this.trackedLengths.length; i++) {
      const element = this.trackedLengths[i];
      const suffixLength = DNSLabelCoder.computeLabelSuffixLength(element.labels, labels);

      // it is very important that this is an GREATER and not just a GREATER EQUAL!!!!
      // don't change anything unless you fully understand all implications (0, and big comment block below)
      if (suffixLength > longestSuffixLength) {
        candidateSharingLongestSuffix = element;
        longestSuffixLength = suffixLength;
      }
    }

    let length = 0;
    if (candidateSharingLongestSuffix) {
      // in theory, it is possible that the candidate has a pointer which "fromIndex" is smaller than
      // the "toIndex" we are pointing to below. This could result in that we point to a location which
      // never gets written into the buffer, thus we can't point to it.
      // But as we always start in order (with the first element in our array; see for loop above)
      // we will always find the label first, which such a theoretical candidate is also pointing at

      const pointingFromIndex = labelLengths.length - 1 - longestSuffixLength; // -1 as the empty root label is always included

      for (let i = 0; i < pointingFromIndex; i++) {
        length += labelLengths[i];
      }
      length += 2; // 2 byte for the pointer
    } else {
      for (let i = 0; i < labelLengths.length; i++) {
        length += labelLengths[i];
      }
    }

    nameLength.length = length;
    this.trackedLengths.push(nameLength);

    return nameLength.length;
  }

  public encodeUncompressedName(name: string, offset: number): number {
    if (!this.buffer) {
      assert.fail("Illegal state. Buffer not initialized!");
    }

    return DNSLabelCoder.encodeUncompressedName(name, this.buffer, offset);
  }

  public static encodeUncompressedName(name: string, buffer: Buffer, offset: number): number {
    assert(name.endsWith("."), "Name does not end with the root label");
    const oldOffset = offset;

    const labels = name === "."
      ? [""]
      : splitLabels(name);

    for (let i = 0; i < labels.length; i++) {
      const label = labels[i];

      if (label === "") {
        assert(i === labels.length - 1, "Encountered root label being not at the end of the domain name");

        buffer.writeUInt8(0, offset++); // write a terminating zero
        break;
      }

      // write length byte followed by the label data
      const length = buffer.write(label, offset + 1);
      buffer.writeUInt8(length, offset);
      offset += length + 1;
    }

    return offset - oldOffset; // written bytes
  }

  public encodeName(name: string, offset: number): number {
    if (DNSLabelCoder.DISABLE_COMPRESSION) {
      return this.encodeUncompressedName(name, offset);
    }

    if (!this.buffer) {
      assert.fail("Illegal state. Buffer not initialized!");
    }

    if (name === ".") {
      this.buffer.writeUInt8(0, offset); // write a terminating zero
      return 1;
    }

    const oldOffset = offset;

    const labels: string[] = splitLabels(name);
    const writtenName: WrittenName = {
      labels: labels,
      writtenLabels: new Array(labels.length).fill(-1), // init with "-1" meaning unknown location
    };

    let candidateSharingLongestSuffix: WrittenName | undefined = undefined;
    let longestSuffixLength = 0; // amount of labels which are identical

    for (let i = 0; i < this.writtenNames.length; i++) {
      const element = this.writtenNames[i];
      const suffixLength = DNSLabelCoder.computeLabelSuffixLength(element.labels, labels);

      // it is very important that this is an GREATER and not just a GREATER EQUAL!!!!
      // don't change anything unless you fully understand all implications (0, and big comment block below)
      if (suffixLength > longestSuffixLength) {
        candidateSharingLongestSuffix = element;
        longestSuffixLength = suffixLength;
      }
    }

    if (candidateSharingLongestSuffix) {
      // in theory, it is possible that the candidate has a pointer which "fromIndex" is smaller than
      // the "toIndex" we are pointing to below. This could result in that we point to a location which
      // never gets written into the buffer, thus we can't point to it.
      // But as we always start in order (with the first element in our array; see for loop above)
      // we will always find the label first, which such a theoretical candidate is also pointing at

      const pointingFromIndex = labels.length - 1 - longestSuffixLength; // -1 as the empty root label is always included
      const pointingToIndex = candidateSharingLongestSuffix.writtenLabels.length - 1 - longestSuffixLength;

      for (let i = 0; i < pointingFromIndex; i++) {
        writtenName.writtenLabels[i] = offset;
        offset += DNSLabelCoder.writeLabel(labels[i], this.buffer, offset);
      }

      const pointerDestination = candidateSharingLongestSuffix.writtenLabels[pointingToIndex];
      assert(pointerDestination !== -1, "Label which was pointed at wasn't yet written to the buffer!");
      assert(pointerDestination <= DNSLabelCoder.NOT_POINTER_MASK, "Pointer exceeds to length of a maximum of 14 bits");
      assert(pointerDestination < offset, "Pointer can only point to a prior location");

      const pointer = DNSLabelCoder.POINTER_MASK | pointerDestination;
      this.buffer.writeUInt16BE(pointer, offset);
      offset += 2;
    } else {
      for (let i = 0; i < labels.length; i++) {
        writtenName.writtenLabels[i] = offset;
        offset += DNSLabelCoder.writeLabel(labels[i], this.buffer, offset);
      }
    }

    this.writtenNames.push(writtenName);

    return offset - oldOffset; // written bytes
  }

  public decodeName(offset: number): DecodedData<string> {
    const decoded = this.decodeNameAt(offset, 0, 0);

    return {
      data: decoded.name,
      readBytes: decoded.readBytes,
    };
  }

  /**
   * Counts the octets a name takes where it stands, for a reader that passes over it. No pointer is followed, so a name whose pointer leads nowhere is counted too,
   * and the name is held to no limit of length. The walk stops where the data that holds the name ends, so a name that never ends does not cost a walk to the end of
   * the packet.
   *
   * @param offset - Offset the name starts at.
   * @param end - Offset at which the data that holds the name ends.
   * @throws When the name runs past that end or holds a reserved label type, as nothing tells where such a name ends.
   */
  public skipName(offset: number, end: number): number {
    if (!this.buffer) {
      assert.fail("Illegal state. Buffer not initialized!");
    }

    let next = offset;
    let ended = false;

    while (!ended && next < end) {
      const octet = this.buffer.readUInt8(next);
      const pointer = DNSLabelCoder.beginsPointer(octet, next);

      // A pointer takes two octets and ends the name, as the root label does with its one. Any other label takes what its length octet says and that octet.
      next += pointer? 2: 1 + octet;
      ended = pointer || octet === 0;
    }

    if (!ended || next > end) {
      assert.fail("Name at " + offset + " runs past " + end + ", where the data that holds it ends");
    }

    return next - offset;
  }

  /**
   * Reads the name at the given offset.
   *
   * @param offset - Offset the name starts at.
   * @param prefixLength - Wire length of the labels which came before this name, if it is reached through a pointer.
   * @param pointerHops - How many pointers were followed to get here.
   */
  private decodeNameAt(offset: number, prefixLength: number, pointerHops: number): DecodedName {
    if (!this.buffer) {
      assert.fail("Illegal state. Buffer not initialized!");
    }

    const oldOffset = offset;

    let name = "";
    let length = 0; // wire length of the labels read so far
    let suffix: DecodedName | undefined;

    for (;;) {
      const labelLength: number = this.buffer.readUInt8(offset++);
      if (labelLength === 0) { // zero byte to terminate the name
        name += ".";
        length++;
        break; // root label marks end of name
      }

      if (DNSLabelCoder.beginsPointer(labelLength, offset - 1)) {
        // we got a pointer here
        const pointer = this.buffer.readUInt16BE(offset - 1) & DNSLabelCoder.NOT_POINTER_MASK; // extract the offset
        offset++; // increment for the second byte of the pointer

        // if we would allow pointers to a later location, we MUST ensure that we don't end up in an endless loop
        assert(pointer < oldOffset, "Pointer at " + (offset - 2) + " MUST point to a prior location!");

        suffix = this.decodePointedName(pointer, prefixLength + length, pointerHops + 1);
        break; // pointer marks end of name
      }

      length += 1 + labelLength;
      // + 1 for the root label, which every name still needs to end with
      if (prefixLength + length + 1 > MAX_NAME_OCTETS) {
        throw new NameLimitExceededError("Name at " + oldOffset + " exceeds the maximum length of " + MAX_NAME_OCTETS + " bytes");
      }

      const label = this.buffer.toString("utf-8", offset, offset + labelLength);
      offset += labelLength;

      // A literal label is written in presentation form, so a dot or a backslash inside it stays part of it; a pointed suffix arrives in that form already.
      name += (name? ".": "") + escapeLabel(label);
    }

    if (suffix) {
      // The rest of the name follows a dot, but for the root label, which is that dot.
      name += (name && suffix.name !== "."? ".": "") + suffix.name;
    }

    return {
      name: name,
      readBytes: offset - oldOffset,
      length: length + (suffix? suffix.length: 0),
      pointerHops: suffix? suffix.pointerHops + 1: 0,
    };
  }

  private decodePointedName(pointer: number, prefixLength: number, pointerHops: number): DecodedName {
    if (pointerHops > DNSLabelCoder.MAX_POINTER_HOPS) {
      throw new NameLimitExceededError("Name exceeds the maximum of " + DNSLabelCoder.MAX_POINTER_HOPS + " compression pointers");
    }

    // many names in a packet usually point at the same few names, so we only read each one once
    let decoded = this.decodedNames.get(pointer);
    if (!decoded) {
      decoded = this.decodeNameAt(pointer, prefixLength, pointerHops);
      this.decodedNames.set(pointer, decoded);
    }

    // a name read before might have been reached with a shorter prefix or fewer pointers than we have now
    if (prefixLength + decoded.length > MAX_NAME_OCTETS) {
      throw new NameLimitExceededError("Name at " + pointer + " exceeds the maximum length of " + MAX_NAME_OCTETS + " bytes");
    }
    if (pointerHops + decoded.pointerHops > DNSLabelCoder.MAX_POINTER_HOPS) {
      throw new NameLimitExceededError("Name exceeds the maximum of " + DNSLabelCoder.MAX_POINTER_HOPS + " compression pointers");
    }

    return decoded;
  }

  /* Whether an octet begins a pointer, where it would otherwise hold the length of a label. The two label types between those are reserved (RFC 1035 4.1.4), so a
   * name that holds one is refused, as nothing tells how it goes on.
   */
  private static beginsPointer(octet: number, offset: number): boolean {
    const labelType = octet & DNSLabelCoder.POINTER_MASK_ONE_BYTE;

    // Every label of every name a packet holds is asked about here, so the sentence is built for a refusal alone.
    if (labelType !== 0 && labelType !== DNSLabelCoder.POINTER_MASK_ONE_BYTE) {
      assert.fail("Received the reserved label type 0x" + labelType.toString(16) + " at " + offset);
    }

    return labelType !== 0;
  }

  private static getLabelLength(label: string): number {
    if (!label) { // empty label aka root label
      return 1; // root label takes one zero byte
    } else {
      const byteLength = Buffer.byteLength(label);
      assert(byteLength <= MAX_LABEL_OCTETS, "Label cannot be longer than " + MAX_LABEL_OCTETS + " bytes (" + label + ")");
      return 1 + byteLength; // length byte + label data
    }
  }

  private static writeLabel(label: string, buffer: Buffer, offset: number): number {
    if (!label) {
      buffer.writeUInt8(0, offset);
      return 1;
    } else {
      const length = buffer.write(label, offset + 1);
      buffer.writeUInt8(length, offset);

      return length + 1;
    }
  }

  /* The number of labels the names a and b share at their end, the root label aside, counted from the end and stopping at the first label that differs.
   *
   * Labels are compared whole, so a name that is a mid-label suffix of another shares only the labels after that point: "Bridge._hap._tcp.local." shares
   * three labels with "My Bridge._hap._tcp.local.", not four, because "Bridge" is not "My Bridge". Crediting the fourth would encode it as a bare pointer
   * to the other name, putting it on the wire under the other service's name. A dot inside a label is part of that label, so "Kitchen\.Lamp" and "Lamp"
   * differ as wholes and share nothing more.
   */
  private static computeLabelSuffixLength(a: string[], b: string[]): number {
    let equalLabels = 0;

    // Both arrays end with the empty root label, which every name shares and which is not counted, so the comparison starts one label before it.
    for (let i = a.length - 2, j = b.length - 2; i >= 0 && j >= 0 && a[i] === b[j]; i--, j--) {
      equalLabels++;
    }

    return equalLabels;
  }

}

export class NonCompressionLabelCoder extends DNSLabelCoder {

  public static readonly INSTANCE = new NonCompressionLabelCoder();

  public getNameLength(name: string): number {
    return this.getUncompressedNameLength(name);
  }

  public encodeName(name: string, offset: number): number {
    return this.encodeUncompressedName(name, offset);
  }

}
