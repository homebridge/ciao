import assert from "assert";
import { RType } from "../dns-constants.ts";
import type { DNSLabelCoder } from "../DNSLabelCoder.ts";
import type { DecodedData } from "../DNSPacket.ts";
import type { RecordRepresentation } from "../ResourceRecord.ts";
import { ResourceRecord } from "../ResourceRecord.ts";

export class TXTRecord extends ResourceRecord {

  public static readonly DEFAULT_TTL = ResourceRecord.RR_DEFAULT_TTL;

  readonly txt: Buffer[];

  constructor(name: string, txt: Buffer[], flushFlag?: boolean, ttl?: number);
  constructor(header: RecordRepresentation, txt: Buffer[]);
  constructor(name: string | RecordRepresentation, txt: Buffer[], flushFlag?: boolean, ttl?: number) {
    if (typeof name === "string") {
      super(name, RType.TXT, ttl, flushFlag);
    } else {
      assert(name.type === RType.TXT);
      super(name);
    }

    this.txt = txt.length === 0 ? [Buffer.from([])] : txt;
  }

  protected getRDataEncodingLength(): number {
    let length = 0;

    for (const buffer of this.txt) {
      length += 1 + buffer.length;
      assert(buffer.length <= 255, "One txt character-string can only have a length of 255 chars");
    }

    return length;
  }

  protected encodeRData(coder: DNSLabelCoder, buffer: Buffer, offset: number): number {
    const oldOffset = offset;

    for (const txt of this.txt) {
      buffer.writeUInt8(txt.length, offset++);
      txt.copy(buffer, offset);
      offset += txt.length;
    }

    return offset - oldOffset; // written bytes
  }

  public clone(): TXTRecord {
    return new TXTRecord(this.getRecordRepresentation(), this.txt);
  }

  public dataAsString(): string {
    return `[${this.txt.map(line => `${line.toString("base64")}`).join(",")}]`;
  }

  public dataEquals(record: TXTRecord): boolean {
    // Each string is a buffer, which is compared by its bytes: === would only tell whether both records hold the same buffer object.
    if (this.txt.length !== record.txt.length) {
      return false;
    }

    for (let i = 0; i < this.txt.length; i++) {
      if (Buffer.compare(this.txt[i], record.txt[i]) !== 0) {
        return false;
      }
    }

    return true;
  }

  public static decodeData(coder: DNSLabelCoder, header: RecordRepresentation, buffer: Buffer, offset: number): DecodedData<TXTRecord> {
    const oldOffset = offset;

    const txtData: Buffer[] = [];

    while (offset < buffer.length) {
      const length = buffer.readUInt8(offset++);

      txtData.push(buffer.subarray(offset, offset + length));
      offset += length;
    }

    return {
      data: new TXTRecord(header, txtData),
      readBytes: offset - oldOffset,
    };
  }

}
