import assert from "assert";
import { escapeLabel, MAX_LABEL_OCTETS, MAX_NAME_OCTETS, splitLabels } from "../util/dns-labels.ts";
import { MalformedPacketError, NameLimitExceededError, toError } from "../util/errors.ts";
import type { DecodedData } from "./DNSPacket.ts";

/* What some of the names given to the coder end with: a run of labels, the root label aside. The endings of all those names stand in a tree. At its root is the run that
 * holds no label, and every other ending is reached from the one that is a label shorter, by the label it has ahead of that one.
 */
interface NameEnding {
  // The offset at which the first label of the run is written. The run of no label has none, and neither has an ending of the pass that measures.
  readonly offset?: number;
  // The endings that are one label longer, by the label each of them begins with. The map is made with the first of them, so a coder that only reads a packet makes none.
  // A label is any text a host on the network sends, "constructor" and "__proto__" among it, and a plain object would hold something under those from the start.
  longer?: Map<string, NameEnding>;
}

interface DecodedName {
  name: string;
  readBytes: number;
  // The bytes the name takes on the wire once expanded, the root label included.
  length: number;
  // How many compression pointers were followed to read the whole name.
  pointerHops: number;
}

export class DNSLabelCoder {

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

  // What the names measured so far end with, and what the names written so far end with. The two are kept apart, as a packet whose length was read earlier is written by
  // a coder that measured none of its names.
  private readonly measuredEndings: NameEnding = {};
  private readonly writtenEndings: NameEnding = {};
  // What a pointer led to in the current buffer, by offset: the name read there, or the error that says why none can be.
  private readonly decodedNames: Map<number, DecodedName | Error> = new Map();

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
    if (name === ".") {
      return 1; // root label takes one zero byte and is not compressible
    }
    assert(name.endsWith("."), "Supplied illegal name which doesn't end with the root label!");

    const labels: string[] = splitLabels(name);
    const { ahead, shared } = DNSLabelCoder.longestSharedEnding(this.measuredEndings, labels);

    // A pointer stands in for the shared ending and takes two bytes. Where nothing is shared the root label ends the name and takes one.
    let length = shared === this.measuredEndings ? 1 : 2;

    for (let i = 0; i < ahead; i++) {
      length += DNSLabelCoder.getLabelLength(labels[i]);
    }

    DNSLabelCoder.addEndings(shared, labels, ahead);

    return length;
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
    if (!this.buffer) {
      assert.fail("Illegal state. Buffer not initialized!");
    }

    if (name === ".") {
      this.buffer.writeUInt8(0, offset); // write a terminating zero
      return 1;
    }

    const oldOffset = offset;

    const labels: string[] = splitLabels(name);
    const { ahead, shared } = DNSLabelCoder.longestSharedEnding(this.writtenEndings, labels);
    const offsets: number[] = [];

    for (let i = 0; i < ahead; i++) {
      offsets.push(offset);
      offset += DNSLabelCoder.writeLabel(labels[i], this.buffer, offset);
    }

    // A pointer stands in for the shared ending. Where nothing is shared the root label ends the name.
    if (shared.offset === undefined) {
      this.buffer.writeUInt8(0, offset++);
    } else {
      assert(shared.offset <= DNSLabelCoder.NOT_POINTER_MASK, "Pointer exceeds to length of a maximum of 14 bits");
      assert(shared.offset < offset, "Pointer can only point to a prior location");

      this.buffer.writeUInt16BE(DNSLabelCoder.POINTER_MASK | shared.offset, offset);
      offset += 2;
    }

    DNSLabelCoder.addEndings(shared, labels, ahead, offsets);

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
      throw new MalformedPacketError("Name at " + offset + " runs past " + end + ", where the data that holds it ends");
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
        if (pointer >= oldOffset) {
          throw new MalformedPacketError("Pointer at " + (offset - 2) + " MUST point to a prior location!");
        }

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

    // Many names in a packet usually point at the same few names, so each one is read once. That goes for one that cannot be read as well, whether it was refused or runs
    // past the packet: whoever points there next meets the same error.
    let decoded = this.decodedNames.get(pointer);
    if (!decoded) {
      try {
        decoded = this.decodeNameAt(pointer, prefixLength, pointerHops);
      } catch (error) {
        // A name past the limits is not remembered, as that depends on the labels and the pointers that led here: by a shorter way the same name can be read.
        if (error instanceof NameLimitExceededError) {
          throw error;
        }

        decoded = toError(error);
      }

      this.decodedNames.set(pointer, decoded);
    }

    if (decoded instanceof Error) {
      throw decoded;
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
      throw new MalformedPacketError("Received the reserved label type 0x" + labelType.toString(16) + " at " + offset);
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

  /* The longest ending a name shares with the names given so far, and how many of its labels stand ahead of that ending. The walk goes from the last label of the name
   * to the first with one lookup for each, so it costs what the name's own labels do, however many names came before.
   *
   * An ending is recorded once, for the first name that has it. As no name ahead of that one ended so, it was written with the ending's first label in full, where a
   * later name can have a pointer in that place. A pointer therefore always leads to a label that was written.
   *
   * Labels are compared whole, so a name that is a mid-label suffix of another shares only the labels after that point: "Bridge._hap._tcp.local." shares
   * three labels with "My Bridge._hap._tcp.local.", not four, because "Bridge" is not "My Bridge". Crediting the fourth would encode it as a bare pointer
   * to the other name, putting it on the wire under the other service's name. A dot inside a label is part of that label, so "Kitchen\.Lamp" and "Lamp"
   * differ as wholes and share nothing more. Labels that differ in letter case alone differ as well, so that each name goes out as it is spelled.
   */
  private static longestSharedEnding(endings: NameEnding, labels: string[]): { ahead: number; shared: NameEnding } {
    // The empty root label stands last. Every name has it, and it is not counted.
    let ahead = labels.length - 1;
    let shared = endings;

    while (ahead > 0) {
      const longer = shared.longer?.get(labels[ahead - 1]);

      if (!longer) {
        break;
      }

      shared = longer;
      ahead--;
    }

    return { ahead, shared };
  }

  // Records the endings that a name is the first to have, from the one a label longer than the shared ending to the whole name. Each is given its offset by the pass that
  // writes, and none by the one that measures.
  private static addEndings(shared: NameEnding, labels: string[], ahead: number, offsets?: number[]): void {
    let ending = shared;

    for (let i = ahead - 1; i >= 0; i--) {
      const longer: NameEnding = { offset: offsets?.[i] };

      ending.longer ??= new Map();
      ending.longer.set(labels[i], longer);
      ending = longer;
    }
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
