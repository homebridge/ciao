import assert from "assert";
import createDebug from "debug";
import type { AddressInfo } from "net";
import { dnsLowerCase } from "../util/dns-equal.ts";
import { errorStack, MalformedPacketError, NameLimitExceededError } from "../util/errors.ts";
import { RClass, RType } from "./dns-constants.ts";
import { dnsTypeToString } from "./dns-string-utils.ts";
import type { DNSLabelCoder } from "./DNSLabelCoder.ts";
import { NonCompressionLabelCoder } from "./DNSLabelCoder.ts";
import type { DecodedData, DNSRecord, OptionalDecodedData } from "./DNSPacket.ts";

const debug = createDebug("ciao:decoder");

export interface RecordRepresentation {
  name: string;
  type: RType;
  class: RClass;
  ttl: number;
  flushFlag: boolean;
}

interface RecordHeaderData extends RecordRepresentation {
  rDataLength: number;
}

export type RRDecoder = (coder: DNSLabelCoder, header: RecordRepresentation, buffer: Buffer, offset: number) => DecodedData<ResourceRecord>;

export abstract class ResourceRecord implements DNSRecord { // RFC 1035 4.1.3.

  public static readonly typeToRecordDecoder: Map<RType, RRDecoder> = new Map();

  private static readonly FLUSH_MASK = 0x8000; // 2 bytes, first bit set
  private static readonly NOT_FLUSH_MASK = 0x7FFF;

  public static readonly RR_DEFAULT_TTL_SHORT = 120; // 120 seconds
  public static readonly RR_DEFAULT_TTL = 4500; // 75 minutes

  readonly name: string;
  private lowerCasedName?: string;
  readonly type: RType;
  readonly class: RClass;
  // The key is built when it is first asked for and then kept, as everything in it is fixed when the record is made. A copy of the record builds its own.
  #key?: string;
  ttl: number;

  flushFlag = false;

  protected constructor(headerData: RecordRepresentation);
  protected constructor(name: string, type: RType, ttl?: number, flushFlag?: boolean, clazz?: RClass);
  protected constructor(name: string | RecordRepresentation, type?: RType, ttl: number = ResourceRecord.RR_DEFAULT_TTL, flushFlag = false, clazz: RClass = RClass.IN) {
    if (typeof name === "string") {
      if (!name.endsWith(".")) {
        name = name + ".";
      }

      this.name = name;
      this.type = type!;
      this.class = clazz;
      this.ttl = ttl;
      this.flushFlag = flushFlag;
    } else {
      this.name = name.name;
      this.type = name.type;
      this.class = name.class;
      this.ttl = name.ttl;
      this.flushFlag = name.flushFlag;
    }
  }

  public getLowerCasedName(): string {
    return this.lowerCasedName || (this.lowerCasedName = dnsLowerCase(this.name));
  }

  public getEncodingLength(coder: DNSLabelCoder): number {
    return coder.getNameLength(this.name)
      + 10 // 2 bytes TYPE; 2 bytes class, 4 bytes TTL, 2 bytes RDLength
      + this.getRDataEncodingLength(coder);
  }

  public encode(coder: DNSLabelCoder, buffer: Buffer, offset: number): number {
    const oldOffset = offset;

    const nameLength = coder.encodeName(this.name, offset);
    offset += nameLength;

    buffer.writeUInt16BE(this.type, offset);
    offset += 2;

    let rClass = this.class;
    if (this.flushFlag) {
      // An OPT record never carries the flush flag, as its class is the payload size its sender takes (RFC 6891 6.1.2), and the top bit is a part of that number.
      rClass |= ResourceRecord.FLUSH_MASK;
    }
    buffer.writeUInt16BE(rClass, offset);
    offset += 2;

    buffer.writeUInt32BE(this.ttl, offset);
    offset += 4;

    const dataLength = this.encodeRData(coder, buffer, offset + 2);

    buffer.writeUInt16BE(dataLength, offset);
    offset += 2 + dataLength;

    return offset - oldOffset; // written bytes
  }

  public getRawData(): Buffer { // returns the rData as a buffer without any message compression (used for probe tiebreaking)
    const coder = NonCompressionLabelCoder.INSTANCE; // this forces uncompressed names

    const length = this.getRDataEncodingLength(coder);
    const buffer = Buffer.allocUnsafe(length);

    coder.initBuf(buffer);

    const writtenBytes = this.encodeRData(coder, buffer, 0);
    assert(writtenBytes === buffer.length, "Didn't completely write to the buffer! (" + writtenBytes + "!=" + buffer.length  +")");

    coder.initBuf(); // reset buffer to undefined

    return buffer;
  }

  protected abstract getRDataEncodingLength(coder: DNSLabelCoder): number;

  protected abstract encodeRData(coder: DNSLabelCoder, buffer: Buffer, offset: number): number;

  public abstract dataAsString(): string;

  public abstract clone(): ResourceRecord;

  /**
   * Evaluates if the data section of the record is equal to the supplied record
   * @param record
   */
  public abstract dataEquals(record: ResourceRecord): boolean;

  public static clone<T extends ResourceRecord>(records: readonly T[]): T[] {
    // clone() is declared to return a ResourceRecord, and each subclass narrows it to its own type, so the copy of a T is a T.
    return records.map(record => record.clone() as T);
  }

  protected getRecordRepresentation(): RecordRepresentation {
    return {
      name: this.name,
      type: this.type,
      class: this.class,
      ttl: this.ttl,
      flushFlag: this.flushFlag,
    };
  }

  /**
   * Returns if this and the supplied record are the same (ignoring ttl, flush flag and the case of their names, RFC 6762 16)
   * @param record
   */
  public aboutEqual(record: ResourceRecord): boolean {
    return this.representsSameData(record) && this.dataEquals(record);
  }

  public representsSameData(record: ResourceRecord): boolean {
    return this.type === record.type && this.class === record.class && this.getLowerCasedName() === record.getLowerCasedName();
  }

  /**
   * The key of the record: its name as it is spelled, its type, its class and its data, with the ttl and the flush bit left out. {@link aboutEqual} compares names
   * without regard to letter case, so two records it holds for the same can have two keys, which is why whoever looks a known answer up by its key goes on to compare.
   */
  public asString(): string {
    return this.#key ??= `RR ${this.name} ${this.type} ${this.class} ${this.dataAsString()}`;
  }

  public static decode(context: AddressInfo, coder: DNSLabelCoder, buffer: Buffer, offset: number): OptionalDecodedData<ResourceRecord> {
    const oldOffset = offset;

    const decodedHeader = this.decodeRecordHeader(coder, buffer, offset);
    offset += decodedHeader.readBytes;

    const header = decodedHeader.data;
    const rrDecoder = this.typeToRecordDecoder.get(header.type);
    // A record ends where its RDLENGTH says (RFC 1035 3.2.1), whatever its decoder reads, so the next record always starts there.
    const readBytes = (offset + header.rDataLength) - oldOffset;

    // The octets past the end of the packet are not there to be read, and a decoder that takes a length as it is stated would make a whole record of those that are.
    if (oldOffset + readBytes > buffer.length) {
      throw new MalformedPacketError("Record at " + oldOffset + " runs past the end of the packet");
    }

    if (!rrDecoder) {
      return { readBytes: readBytes };
    }

    const rdata = buffer.subarray(0, offset + header.rDataLength);

    let decodedRecord;
    try {
      /* The decoder reads its fields from a buffer that ends where the rdata does, so a fixed-size field read past RDLENGTH throws here. A name is read
       * from the coder's buffer, the whole packet, as its compression pointers may lead anywhere in it, so a name can run past RDLENGTH without throwing,
       * and the length the decoder read is held to RDLENGTH below.
       */
      decodedRecord = rrDecoder(coder, header, rdata, offset);
    } catch (error) {
      if (error instanceof NameLimitExceededError) {
        // It ends the reading of the packet and not of this record alone, as each later record could have the same name read again by another way.
        throw error;
      }

      // What a record holds is up to whoever sent it, so its data is written out and the stack of the error read only where the line is printed.
      if (debug.enabled) {
        debug("Received malformed rdata section for %s %s %d from %s:%d with data '%s': %s", dnsTypeToString(header.type), header.name, header.ttl,
          context.address, context.port, rdata.subarray(offset).toString("hex"), errorStack(error));
      }

      return { readBytes: readBytes };
    }

    if (decodedRecord.readBytes !== header.rDataLength) {
      debug("Dropping a %s record for %s from %s:%d, whose rdata decoded to %d bytes where its RDLENGTH declares %d.", dnsTypeToString(header.type),
        header.name, context.address, context.port, decodedRecord.readBytes, header.rDataLength);

      return { readBytes: readBytes };
    }

    return {
      data: decodedRecord.data,
      readBytes: readBytes,
    };
  }

  protected static decodeRecordHeader(coder: DNSLabelCoder, buffer: Buffer, offset: number): DecodedData<RecordHeaderData> {
    const oldOffset = offset;

    const decodedName = coder.decodeName(offset);
    offset += decodedName.readBytes;

    const type = buffer.readUInt16BE(offset) as RType;
    offset += 2;

    const rClass = buffer.readUInt16BE(offset);
    offset += 2;

    let clazz;
    let flushFlag = false;
    if (type !== RType.OPT) {
      clazz = (rClass & this.NOT_FLUSH_MASK) as RClass;
      flushFlag = !!(rClass & this.FLUSH_MASK);
    } else {
      // OPT class field encodes udpPayloadSize field
      clazz = rClass as RClass;
    }

    const ttl = buffer.readUInt32BE(offset);
    offset += 4;

    const rDataLength = buffer.readUInt16BE(offset);
    offset += 2;

    const rHeader: RecordHeaderData = {
      name: decodedName.data,
      type: type,
      class: clazz,
      ttl: ttl,
      flushFlag: flushFlag,
      rDataLength: rDataLength,
    };

    return {
      data: rHeader,
      readBytes: offset - oldOffset,
    };
  }

}
