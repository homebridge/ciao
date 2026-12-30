import type { AddressInfo } from "net";
import { dnsLowerCase } from "../util/dns-equal.ts";
import type { QType } from "./dns-constants.ts";
import { QClass } from "./dns-constants.ts";
import type { DNSLabelCoder } from "./DNSLabelCoder.ts";
import type { DecodedData, DNSRecord } from "./DNSPacket.ts";

export class Question implements DNSRecord {

  private static readonly QU_MASK = 0x8000; // 2 bytes, first bit set
  private static readonly NOT_QU_MASK = 0x7FFF;

  readonly name: string;
  private lowerCasedName?: string;
  readonly type: QType;
  readonly class: QClass;
  // The key is built when it is first asked for and then kept, as everything in it is fixed when the question is made. A copy of the question builds its own.
  #key?: string;

  unicastResponseFlag = false;

  constructor(name: string, type: QType, unicastResponseFlag = false, clazz: QClass = QClass.IN) {
    if (!name.endsWith(".")) {
      name += ".";
    }

    this.name = name;
    this.type = type;
    this.class = clazz;

    this.unicastResponseFlag = unicastResponseFlag;
  }

  public getLowerCasedName(): string {
    return this.lowerCasedName || (this.lowerCasedName = dnsLowerCase(this.name));
  }

  public getEncodingLength(coder: DNSLabelCoder): number {
    return coder.getNameLength(this.name) + 4; // 2 bytes type; 2 bytes class
  }

  public encode(coder: DNSLabelCoder, buffer: Buffer, offset: number): number {
    const oldOffset = offset;

    const nameLength = coder.encodeName(this.name, offset);
    offset += nameLength;

    buffer.writeUInt16BE(this.type, offset);
    offset += 2;

    let qClass = this.class;
    if (this.unicastResponseFlag) {
      qClass |= Question.QU_MASK;
    }
    buffer.writeUInt16BE(qClass, offset);
    offset += 2;

    return offset - oldOffset; // written bytes
  }

  /**
   * The key of the question. Two questions of one key are one question, whichever way their names are spelled, as names compare without regard to letter case (RFC 6762
   * 16). The unicast-response bit is no part of the key, as it asks how the answer is to be sent and not for another one. The question itself keeps the spelling it came
   * with, which a legacy answer repeats and the pointers of the service type enumeration are given in.
   */
  public asString(): string {
    return this.#key ??= `Q ${this.getLowerCasedName()} ${this.type} ${this.class}`;
  }

  public static decode(context: AddressInfo, coder: DNSLabelCoder, buffer: Buffer, offset: number): DecodedData<Question> {
    const oldOffset = offset;

    const decodedName = coder.decodeName(offset);
    offset += decodedName.readBytes;

    const type = buffer.readUInt16BE(offset) as QType;
    offset += 2;

    const qClass = buffer.readUInt16BE(offset);
    offset += 2;
    const clazz = (qClass & this.NOT_QU_MASK) as QClass;
    const quFlag = !!(qClass & this.QU_MASK);

    const question = new Question(decodedName.data, type, quFlag, clazz);

    return {
      data: question,
      readBytes: offset - oldOffset,
    };
  }

}
