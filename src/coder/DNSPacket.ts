import assert from "assert";
import type { AddressInfo } from "net";
import { OpCode, PacketType, QClass, QType, RClass, RCode, RType } from "./dns-constants.ts";
import { dnsTypeToString } from "./dns-string-utils.ts";
import { DNSLabelCoder, NonCompressionLabelCoder } from "./DNSLabelCoder.ts";
import { Question } from "./Question.ts";
import "./records/index.ts";
import { ResourceRecord } from "./ResourceRecord.ts";

// Every module of the library reads the constants from dns-constants.ts. They are exported on here for a consumer that reads them from this module's
// compiled path, where each is reached through an accessor, which is why the engine does not read them here on the path a received packet takes.
export { OpCode, PacketType, QClass, QType, RClass, RCode, RType };

export interface DecodedData<T> {
  data: T;
  readBytes: number;
}

export interface OptionalDecodedData<T> {
  data?: T;
  readBytes: number;
}

export interface DNSQueryDefinition {
  questions: Question[];
  answers?: ResourceRecord[]; // list of known-answers
  additionals?: ResourceRecord[]; // only really used to include the OPT record
}

export interface DNSProbeQueryDefinition {
  questions: Question[];
  authorities?: ResourceRecord[]; // use when sending probe queries to indicate what records we want to publish
}

export interface DNSResponseDefinition {
  id?: number; // must be zero, except when responding to unicast queries we need to match the supplied id
  questions?: Question[]; // must not be defined, though for unicast queries we MUST repeat the question
  answers: ResourceRecord[];
  additionals?: ResourceRecord[];
  legacyUnicast?: boolean, // used to define that we address and legacy unicast querier and thus need to handle that in encoding
}

function isProbeQuery(query: DNSQueryDefinition | DNSProbeQueryDefinition): query is DNSProbeQueryDefinition {
  return "authorities" in query;
}

export interface PacketFlags {
  authoritativeAnswer?: boolean;
  truncation?: boolean;

  // below flags are all not used with mdns
  recursionDesired?: boolean;
  recursionAvailable?: boolean;
  zero?: boolean;
  authenticData?: boolean;
  checkingDisabled?: boolean;
}

export interface PacketDefinition {
  id?: number;
  legacyUnicast?: boolean;

  type: PacketType;
  opcode?: OpCode; // default QUERY
  flags?: PacketFlags;
  rCode?: RCode; // default NoError

  questions?: Question[];
  answers?: ResourceRecord[];
  authorities?: ResourceRecord[];
  additionals?: ResourceRecord[];
}

export interface DNSRecord {

  getEncodingLength(coder: DNSLabelCoder): number;

  encode(coder: DNSLabelCoder, buffer: Buffer, offset: number): number;

  asString(): string;

}

const DEFAULT_UDP_PAYLOAD_SIZE = 1440;

/**
 * Reads the UDP payload size, in bytes, from the value of the `CIAO_UPS` environment variable. A value that is no positive number is refused with a warning
 * and the default is used: as NaN it would make every size comparison false, and no packet would be held to any size.
 *
 * @param value - The raw value of `CIAO_UPS`, undefined when it is not set.
 */
export function udpPayloadSizeFromEnv(value: string | undefined): number {
  if (!value) {
    return DEFAULT_UDP_PAYLOAD_SIZE;
  }

  const size = parseInt(value, 10);
  if (!(size > 0)) { // NaN fails this comparison as well
    console.warn(`CIAO: Ignoring CIAO_UPS='${value}', as it is not a positive number of bytes. Using the default of ${DEFAULT_UDP_PAYLOAD_SIZE}.`);
    return DEFAULT_UDP_PAYLOAD_SIZE;
  }

  return size;
}

const UDP_PAYLOAD_SIZE = udpPayloadSizeFromEnv(process.env.CIAO_UPS);

export class DNSPacket {

  public static readonly UDP_PAYLOAD_SIZE_IPV4 = UDP_PAYLOAD_SIZE;
  // noinspection JSUnusedGlobalSymbols
  public static readonly UDP_PAYLOAD_SIZE_IPV6 = UDP_PAYLOAD_SIZE;

  private static readonly AUTHORITATIVE_ANSWER_MASK = 0x400;
  private static readonly TRUNCATION_MASK = 0x200;
  private static readonly RECURSION_DESIRED_MASK = 0x100;
  private static readonly RECURSION_AVAILABLE_MASK = 0x80;
  private static readonly ZERO_HEADER_MASK = 0x40;
  private static readonly AUTHENTIC_DATA_MASK = 0x20;
  private static readonly CHECKING_DISABLED_MASK = 0x10;

  // 2 bytes ID, 2 bytes flags, 2 bytes question count, 2 bytes answer count, 2 bytes authorities count; 2 bytes additionals count
  private static readonly DNS_PACKET_HEADER_SIZE = 12;

  id: number;
  private legacyUnicastEncoding: boolean;

  readonly type: PacketType;
  readonly opcode: OpCode;
  readonly flags: PacketFlags;
  readonly rcode: RCode;

  readonly questions: Map<string, Question> = new Map();
  readonly answers: Map<string, ResourceRecord> = new Map();
  readonly authorities: Map<string, ResourceRecord> = new Map();
  readonly additionals: Map<string, ResourceRecord> = new Map();

  private estimatedEncodingLength = 0; // upper bound for the resulting encoding length, should only be called via the getter
  private lastCalculatedLength = 0;
  private lengthDirty = true;

  constructor(definition: PacketDefinition) {
    this.id = definition.id || 0;
    this.legacyUnicastEncoding = definition.legacyUnicast || false;

    this.type = definition.type;
    this.opcode = definition.opcode || OpCode.QUERY;
    this.flags = definition.flags || {};
    this.rcode = definition.rCode || RCode.NoError;

    if (this.type === PacketType.RESPONSE) {
      this.flags.authoritativeAnswer = true; // RFC 6763 18.4 AA is always set for responses in mdns
    }

    if (definition.questions) {
      this.addQuestions(...definition.questions);
    }
    if (definition.answers) {
      this.addAnswers(...definition.answers);
    }
    if (definition.authorities) {
      this.addAuthorities(...definition.authorities);
    }
    if (definition.additionals) {
      this.addAdditionals(...definition.additionals);
    }
  }

  public static createDNSQueryPacket(definition: DNSQueryDefinition | DNSProbeQueryDefinition, udpPayloadSize = this.UDP_PAYLOAD_SIZE_IPV4): DNSPacket {
    const packets = this.createDNSQueryPackets(definition, udpPayloadSize);
    assert(packets.length === 1, "Cannot user short method createDNSQueryPacket when query packets are more than one: is " + packets.length);
    return packets[0];
  }

  public static createDNSQueryPackets(definition: DNSQueryDefinition | DNSProbeQueryDefinition, udpPayloadSize = this.UDP_PAYLOAD_SIZE_IPV4): DNSPacket[] {
    if (isProbeQuery(definition)) {
      return this.createDNSProbePackets(definition, udpPayloadSize);
    }

    const packets: DNSPacket[] = [];

    // packet is like the "main" packet
    const packet = new DNSPacket({
      type: PacketType.QUERY,
      questions: definition.questions,
      additionals: definition.additionals, // OPT record is included in additionals section
    });
    packets.push(packet);

    if (packet.getEstimatedEncodingLength() > udpPayloadSize) {
      const compressedLength = packet.getEncodingLength(); // calculating the real length will update the estimated property as well
      if (compressedLength > udpPayloadSize) {
        // if we are still above the payload size we have a problem
        assert.fail("Cannot send query where already the query section is exceeding the udpPayloadSize (" + compressedLength + ">" + udpPayloadSize +")!");
      }
    }

    // related https://en.wikipedia.org/wiki/Knapsack_problem

    if (definition.answers) {
      let currentPacket = packet;
      let i = 0;
      const answers = definition.answers.concat([]); // concat basically creates a copy of the array
      // sort the answers ascending on their encoding length; otherwise we would need to check if a packets fits in a previously created packet
      answers.sort((a, b) => {
        return a.getEncodingLength(NonCompressionLabelCoder.INSTANCE) - b.getEncodingLength(NonCompressionLabelCoder.INSTANCE);
      });

      // in the loop below, we check if we need to truncate the list of known-answers in the query

      while (i < answers.length) {
        for (; i < answers.length; i++) {
          const answer = answers[i];
          const estimatedSize = answer.getEncodingLength(NonCompressionLabelCoder.INSTANCE);

          // The size checks and the oversized-record fallback must both look at
          // currentPacket, not at the first packet. Measuring `packet` meant that once
          // the list had been truncated once, every remaining answer was compared
          // against the already-full first packet, failed both checks, and was then
          // crammed into that same first packet - growing it past udpPayloadSize while
          // emitting an empty truncated packet per answer, and never consuming the
          // answer so the loop could not make progress.
          if (currentPacket.getEstimatedEncodingLength() + estimatedSize <= udpPayloadSize) { // size check on estimated calculations
            currentPacket.addAnswers(answer);
          } else if (currentPacket.getEncodingLength() + estimatedSize <= udpPayloadSize) { // check if the record may fit when message compression is used.
            // we may still have a false positive here, as they currently can't compute the REAL encoding for the answer
            // record, thus we rely on the estimated size
            currentPacket.addAnswers(answer);
          } else if (currentPacket.questions.size === 0 && currentPacket.answers.size === 0) {
            // we encountered a record which is too big and can't fit in a udpPayloadSize sized packet

            // RFC 6762 17. In the case of a single Multicast DNS resource record that is too
            //    large to fit in a single MTU-sized multicast response packet, a
            //    Multicast DNS responder SHOULD send the resource record alone, in a
            //    single IP datagram, using multiple IP fragments.
            currentPacket.addAnswers(answer);
            i++; // count it as consumed, otherwise the outer loop offers it again forever
            break;
          } else {
            break;
          }
        }

        if (i < answers.length) { // if there are more records left, we need to truncate the packet again
          currentPacket.flags.truncation = true; // first of all, mark the previous packet as truncated
          currentPacket = new DNSPacket({ type: PacketType.QUERY });
          packets.push(currentPacket);
        }
      }
    } // otherwise, the packet consist of only questions

    return packets;
  }

  /* Builds the packets of a probe: one when it fits, and otherwise as many as it needs, each with the questions that fit it and every record proposed for the names those
   * ask for. A tiebreak compares all the records of a name (RFC 6762 8.2), so whoever hears a packet can weigh each name in it by that packet alone, and none is marked
   * truncated, as the bit says that known answers follow (RFC 6762 18.5).
   *
   * A name whose records alone pass the payload size has them sent together all the same, in fragments. That departs from RFC 6762 17, which has a packet in fragments
   * hold one record, as a part of the records would lose the tiebreak against a host that proposes the same ones.
   */
  private static createDNSProbePackets({ questions, authorities = [] }: DNSProbeQueryDefinition, udpPayloadSize: number): DNSPacket[] {
    const packetOf = (asked: Question[]): DNSPacket => new DNSPacket({
      authorities: authorities.filter(record => asked.some(question => question.getLowerCasedName() === record.getLowerCasedName())),
      questions: asked,
      type: PacketType.QUERY,
    });
    const parts: Question[][] = [];

    for (const question of questions) {
      const part = parts.at(-1);

      if (part && packetOf([ ...part, question ]).getEncodingLength() <= udpPayloadSize) {
        part.push(question);
      } else {
        parts.push([question]);
      }
    }

    return parts.map(packetOf);
  }

  /**
   * Builds the responses that carry a set of records, in one packet when they fit and otherwise in as many as they need, which are to be sent back to back
   * (RFC 6762 8.3 and 10.2). The answers keep the order given, across the packets too, and each packet takes every answer up to the first that would carry it
   * past the payload size. An answer larger than that on its own stands alone in its packet, as RFC 6762 17 has a record that needs IP fragments sent. An
   * additional record goes into the last packet that has room for it and is left out when none has, as the NSEC records a responder adds are optional (RFC 6762
   * 6.1). No packet is marked truncated, which a multicast response never is (RFC 6762 18.5).
   *
   * @param definition - The records to send. A set that fits one packet also keeps the id, the legacy unicast form and the questions given with it.
   * @param udpPayloadSize - The size in bytes no packet of more than one record passes.
   */
  public static createDNSResponsePacketsFromRRSet(definition: DNSResponseDefinition, udpPayloadSize = this.UDP_PAYLOAD_SIZE_IPV4): DNSPacket[] {
    const packetOf = ({ id, legacyUnicast, questions, answers, additionals }: DNSResponseDefinition): DNSPacket => new DNSPacket({
      id: id,
      legacyUnicast: legacyUnicast,

      type: PacketType.RESPONSE,
      flags: { authoritativeAnswer: true }, // RFC 6763 18.4 AA is always set for responses in mdns
      // possible questions sent back to an unicast querier (unicast dns contain only one question, so no size problem here)
      questions: questions,
      answers: answers,
      additionals: additionals,
    });
    const whole = packetOf(definition);

    if (whole.getEncodingLength() <= udpPayloadSize) {
      return [whole];
    }

    // The length is the one the packet is encoded to, with its names compressed, as an estimate would turn away records that fit.
    const fits = (part: DNSResponseDefinition): boolean => packetOf(part).getEncodingLength() <= udpPayloadSize;
    const parts: Required<Pick<DNSResponseDefinition, "additionals" | "answers">>[] = [];

    for (const answer of definition.answers) {
      const part = parts.at(-1);

      if (part && fits({ ...part, answers: [ ...part.answers, answer ] })) {
        part.answers.push(answer);
      } else {
        parts.push({ answers: [answer], additionals: [] });
      }
    }

    for (const additional of definition.additionals ?? []) {
      parts.findLast(part => fits({ ...part, additionals: [ ...part.additionals, additional ] }))?.additionals.push(additional);
    }

    return parts.map(packetOf);
  }

  public canBeCombinedWith(packet: DNSPacket, udpPayloadSize = DNSPacket.UDP_PAYLOAD_SIZE_IPV4): boolean {
    // packet header must be identical
    return this.id === packet.id && this.type === packet.type
      && this.opcode === packet.opcode && DNSPacket.flagsEquality(this.flags, packet.flags)
      && this.rcode === packet.rcode
      // and the data must fit into a udpPayloadSize sized packet
      && this.getEncodingLength() + packet.getEncodingLength() <= udpPayloadSize;
  }

  private static flagsEquality(a: PacketFlags, b: PacketFlags): boolean {
    // Two combined packets share one header, so every flag is compared, the ones mdns does not use among them. A flag that is not set is missing, and reads
    // as undefined on both sides.
    return a.authoritativeAnswer === b.authoritativeAnswer
      && a.truncation === b.truncation
      && a.recursionDesired === b.recursionDesired
      && a.recursionAvailable === b.recursionAvailable
      && a.zero === b.zero
      && a.authenticData === b.authenticData
      && a.checkingDisabled === b.checkingDisabled;
  }

  public combineWith(packet: DNSPacket): void {
    this.setLegacyUnicastEncoding(this.legacyUnicastEncoding || packet.legacyUnicastEncoding);

    this.addRecords(this.questions, packet.questions.values());
    this.addRecords(this.answers, packet.answers.values(), this.additionals);
    this.addRecords(this.authorities, packet.authorities.values());
    this.addRecords(this.additionals, packet.additionals.values());
  }

  public addQuestions(...questions: Question[]): boolean {
    return this.addRecords(this.questions, questions);
  }

  public addAnswers(...answers: ResourceRecord[]): boolean {
    return this.addRecords(this.answers, answers, this.additionals);
  }

  public addAuthorities(...authorities: ResourceRecord[]): boolean {
    return this.addRecords(this.authorities, authorities);
  }

  public addAdditionals(...additionals: ResourceRecord[]): boolean {
    return this.addRecords(this.additionals, additionals);
  }

  private addRecords(recordList: Map<string, DNSRecord>, added: DNSRecord[] | IterableIterator<DNSRecord>, removeFromWhenAdded?: Map<string, DNSRecord>): boolean {
    let addedAny = false;

    for (const record of added) {
      if (recordList.has(record.asString())) {
        continue;
      }

      if (this.estimatedEncodingLength) {
        this.estimatedEncodingLength += record.getEncodingLength(NonCompressionLabelCoder.INSTANCE);
      }

      recordList.set(record.asString(), record);

      addedAny = true;
      this.lengthDirty = true;

      if (removeFromWhenAdded) {
        removeFromWhenAdded.delete(record.asString());
      }
    }

    return addedAny;
  }

  /**
   * Keeps the answers and additionals the predicate accepts, in the order they stand in, and drops the rest. The questions and authorities are left alone, and
   * so is a packet that loses nothing.
   *
   * @param keep - Whether a record stays in the packet.
   */
  public retainRecords(keep: (record: ResourceRecord) => boolean): void {
    let dropped = false;

    for (const records of [ this.answers, this.additionals ]) {
      for (const [ key, record ] of records) {
        if (!keep(record)) {
          records.delete(key);
          dropped = true;
        }
      }
    }

    if (dropped) {
      // The cached lengths still count the dropped records. encode() sizes its buffer by the exact one and refuses a packet that does not fill it, and the
      // estimate is only ever added to, so each is calculated again when it is next asked for.
      this.lengthDirty = true;
      this.estimatedEncodingLength = 0;
    }
  }

  public setLegacyUnicastEncoding(legacyUnicastEncoding: boolean): void {
    if (this.legacyUnicastEncoding !== legacyUnicastEncoding) {
      this.lengthDirty = true; // above option changes length of SRV records
    }
    this.legacyUnicastEncoding = legacyUnicastEncoding;
  }

  public legacyUnicastEncodingEnabled(): boolean {
    return this.legacyUnicastEncoding;
  }

  private getEstimatedEncodingLength(): number {
    if (this.estimatedEncodingLength) {
      return this.estimatedEncodingLength;
    }

    const labelCoder = NonCompressionLabelCoder.INSTANCE;
    let length = DNSPacket.DNS_PACKET_HEADER_SIZE;

    for (const record of this.questions.values()) {
      length += record.getEncodingLength(labelCoder);
    }
    for (const record of this.answers.values()) {
      length += record.getEncodingLength(labelCoder);
    }
    for (const record of this.authorities.values()) {
      length += record.getEncodingLength(labelCoder);
    }
    for (const record of this.additionals.values()) {
      length += record.getEncodingLength(labelCoder);
    }

    this.estimatedEncodingLength = length;

    return length;
  }

  private getEncodingLength(coder?: DNSLabelCoder): number {
    if (!this.lengthDirty) {
      return this.lastCalculatedLength;
    }

    const labelCoder = coder || new DNSLabelCoder(this.legacyUnicastEncoding);

    let length = DNSPacket.DNS_PACKET_HEADER_SIZE;

    for (const record of this.questions.values()) {
      length += record.getEncodingLength(labelCoder);
    }
    for (const record of this.answers.values()) {
      length += record.getEncodingLength(labelCoder);
    }
    for (const record of this.authorities.values()) {
      length += record.getEncodingLength(labelCoder);
    }
    for (const record of this.additionals.values()) {
      length += record.getEncodingLength(labelCoder);
    }

    this.lengthDirty = false; // reset dirty flag
    this.lastCalculatedLength = length;
    this.estimatedEncodingLength = length;

    return length;
  }

  public encode(): Buffer {
    const labelCoder = new DNSLabelCoder(this.legacyUnicastEncoding);

    const length = this.getEncodingLength(labelCoder);
    const buffer = Buffer.allocUnsafe(length);

    labelCoder.initBuf(buffer);

    let offset = 0;

    buffer.writeUInt16BE(this.id, offset);
    offset += 2;

    let flags = (this.type << 15) | (this.opcode << 11) | this.rcode;
    if (this.flags.authoritativeAnswer) {
      flags |= DNSPacket.AUTHORITATIVE_ANSWER_MASK;
    }
    if (this.flags.truncation) {
      flags |= DNSPacket.TRUNCATION_MASK;
    }
    if (this.flags.recursionDesired) {
      flags |= DNSPacket.RECURSION_DESIRED_MASK;
    }
    if (this.flags.recursionAvailable) {
      flags |= DNSPacket.RECURSION_AVAILABLE_MASK;
    }
    if (this.flags.zero) {
      flags |= DNSPacket.ZERO_HEADER_MASK;
    }
    if (this.flags.authenticData) {
      flags |= DNSPacket.AUTHENTIC_DATA_MASK;
    }
    if (this.flags.checkingDisabled) {
      flags |= DNSPacket.CHECKING_DISABLED_MASK;
    }
    buffer.writeUInt16BE(flags, offset);
    offset += 2;

    buffer.writeUInt16BE(this.questions.size, offset);
    offset += 2;
    buffer.writeUInt16BE(this.answers.size, offset);
    offset += 2;
    buffer.writeUInt16BE(this.authorities.size, offset);
    offset += 2;
    buffer.writeUInt16BE(this.additionals.size, offset);
    offset += 2;

    for (const question of this.questions.values()) {
      const length = question.encode(labelCoder, buffer, offset);
      offset += length;
    }

    for (const record of this.answers.values()) {
      const length = record.encode(labelCoder, buffer, offset);
      offset += length;
    }

    for (const record of this.authorities.values()) {
      const length = record.encode(labelCoder, buffer, offset);
      offset += length;
    }

    for (const record of this.additionals.values()) {
      const length = record.encode(labelCoder, buffer, offset);
      offset += length;
    }

    assert(offset === buffer.length, "Bytes written didn't match the buffer size!");

    return buffer;
  }

  public static decode(context: AddressInfo, buffer: Buffer, offset = 0): DNSPacket {
    const labelCoder = new DNSLabelCoder();
    labelCoder.initBuf(buffer);

    const id = buffer.readUInt16BE(offset);
    offset += 2;

    const flags = buffer.readUInt16BE(offset);
    offset += 2;

    const questionLength = buffer.readUInt16BE(offset);
    offset += 2;
    const answerLength = buffer.readUInt16BE(offset);
    offset += 2;
    const authoritiesLength = buffer.readUInt16BE(offset);
    offset += 2;
    const additionalsLength = buffer.readUInt16BE(offset);
    offset += 2;

    const questions: Question[] = [];
    const answers: ResourceRecord[] = [];
    const authorities: ResourceRecord[] = [];
    const additionals: ResourceRecord[] = [];


    offset += DNSPacket.decodeList(context, labelCoder, buffer, offset, questionLength, Question.decode.bind(Question), questions);
    offset += DNSPacket.decodeList(context, labelCoder, buffer, offset, answerLength, ResourceRecord.decode.bind(ResourceRecord), answers);
    offset += DNSPacket.decodeList(context, labelCoder, buffer, offset, authoritiesLength, ResourceRecord.decode.bind(ResourceRecord), authorities);
    offset += DNSPacket.decodeList(context, labelCoder, buffer, offset, additionalsLength, ResourceRecord.decode.bind(ResourceRecord), additionals);

    assert(offset === buffer.length, "Didn't read the full buffer (offset=" + offset +", length=" + buffer.length +")");

    const qr = (flags >> 15) as PacketType;
    const opcode = ((flags >> 11) & 0xf) as OpCode;
    const rCode = (flags & 0xf) as RCode;
    const packetFlags: PacketFlags = {};

    if (flags & this.AUTHORITATIVE_ANSWER_MASK) {
      packetFlags.authoritativeAnswer = true;
    }
    if (flags & this.TRUNCATION_MASK) {
      packetFlags.truncation = true;
    }
    if (flags & this.RECURSION_DESIRED_MASK) {
      packetFlags.recursionDesired = true;
    }
    if (flags & this.RECURSION_AVAILABLE_MASK) {
      packetFlags.recursionAvailable = true;
    }
    if (flags & this.ZERO_HEADER_MASK) {
      packetFlags.zero = true;
    }
    if (flags & this.AUTHENTIC_DATA_MASK) {
      packetFlags.authenticData = true;
    }
    if (flags & this.CHECKING_DISABLED_MASK) {
      packetFlags.checkingDisabled = true;
    }

    return new DNSPacket({
      id: id,

      type: qr,
      opcode: opcode,
      rCode: rCode,
      flags: packetFlags,

      questions: questions,
      answers: answers,
      authorities: authorities,
      additionals: additionals,
    });
  }

  private static decodeList<T>(context: AddressInfo, coder: DNSLabelCoder, buffer: Buffer, offset: number,
    length: number, decoder: (context: AddressInfo, coder: DNSLabelCoder, buffer: Buffer, offset: number) => OptionalDecodedData<T>, destination: T[]): number {
    const oldOffset = offset;

    for (let i = 0; i < length; i++) {
      const decoded = decoder(context, coder, buffer, offset);
      offset += decoded.readBytes;

      if (decoded.data) { // if the rdata is not supported by us, or we encountered a parsing error, we ignore the record
        destination.push(decoded.data);
      }
    }

    return offset - oldOffset;
  }

  public asLoggingString(udpPayloadSize?: number): string {
    let answerString = "";
    let additionalsString = "";

    for (const record of this.answers.values()) {
      if (answerString) {
        answerString += ",";
      }
      answerString += dnsTypeToString(record.type);
    }
    for (const record of this.additionals.values()) {
      if (additionalsString) {
        additionalsString += ",";
      }
      additionalsString += dnsTypeToString(record.type);
    }

    const optionsStrings: string[] = [];
    if (this.legacyUnicastEncodingEnabled()) {
      optionsStrings.push("U");
    }
    if (udpPayloadSize) {
      optionsStrings.push("UPS: " + udpPayloadSize);
    }

    const optionsString = optionsStrings.length !== 0? ` (${optionsStrings})`: "";

    return `[${answerString}] answers and [${additionalsString}] additionals with size ${this.getEncodingLength()}B${optionsString}`;
  }

}
