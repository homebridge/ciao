import assert from "assert";
import { dnsLowerCase } from "../../util/dns-equal.ts";
import { MalformedPacketError } from "../../util/errors.ts";
import { RType } from "../dns-constants.ts";
import type { DNSLabelCoder } from "../DNSLabelCoder.ts";
import type { DecodedData } from "../DNSPacket.ts";
import type { RecordRepresentation } from "../ResourceRecord.ts";
import { ResourceRecord } from "../ResourceRecord.ts";

interface RRTypeWindow {
  windowId: number;
  bitMapSize: number;
  rrtypes: RType[];
}

export class NSECRecord extends ResourceRecord {

  // A window covers 256 types, a bit for each (RFC 4034 4.1.2).
  private static readonly MAX_BITMAP_LENGTH = 32;

  readonly nextDomainName: string;
  private lowerCasedNextDomainName?: string;
  readonly rrTypeWindows: RRTypeWindow[];

  constructor(name: string, nextDomainName: string, rrtypes: RType[], ttl?: number, flushFlag?: boolean);
  constructor(header: RecordRepresentation, nextDomainName: string, rrtypes: RType[]);
  constructor(name: string | RecordRepresentation, nextDomainName: string, rrtypes: RType[], ttl?: number, flushFlag?: boolean) {
    if (typeof name === "string") {
      super(name, RType.NSEC, ttl ?? NSECRecord.RR_DEFAULT_TTL_SHORT, flushFlag);
    } else {
      assert(name.type === RType.NSEC);
      super(name);
    }

    if (!nextDomainName.endsWith(".")) {
      nextDomainName += ".";
    }

    this.nextDomainName = nextDomainName;
    this.rrTypeWindows = NSECRecord.rrTypesToWindowMap(rrtypes);
  }

  /**
   * @returns Whether the type bitmap lists the rrtype, which is how the record asserts that its name holds records of that type.
   */
  public listsType(rrtype: RType): boolean {
    return this.rrTypeWindows.some(window => window.rrtypes.includes(rrtype));
  }

  public getLowerCasedNextDomainName(): string {
    return this.lowerCasedNextDomainName || (this.lowerCasedNextDomainName = dnsLowerCase(this.nextDomainName));
  }

  private getRRTypesBitMapEncodingLength(): number {
    let rrTypesBitMapLength = 0;

    for (const window of this.rrTypeWindows) {
      assert(window.rrtypes.length > 0, "types array for windowId " + window.windowId + " cannot be empty!");

      rrTypesBitMapLength += 2 // 1 byte for windowId; 1 byte for bitmap length
        + window.bitMapSize;
    }

    return rrTypesBitMapLength;
  }

  protected getRDataEncodingLength(coder: DNSLabelCoder): number {
    // RFC 4034 4.1.1. name compression MUST NOT be used for the nextDomainName,
    // and although RFC 6762 18.14 says it should, we keep it uncompressed
    // because Ubiquiti mdns forward can't decode the compressed form.
    return coder.getUncompressedNameLength(this.nextDomainName)
      + this.getRRTypesBitMapEncodingLength();
  }

  protected encodeRData(coder: DNSLabelCoder, buffer: Buffer, offset: number): number {
    const oldOffset = offset;

    const length = coder.encodeUncompressedName(this.nextDomainName, offset);
    offset += length;

    // RFC 4034 4.1.2. type bit maps field has the following format ( Window Block # | Bitmap Length | Bitmap )+ (with | concatenation)
    // e.g. 0x00 0x01 0x40 => defines the window 0; bitmap length 1; and the bitmap 01000000, whose first bit stands for
    // type 0 and whose second, the one that is set, for type 1 => rrTypes = [A]. The bitmap length depends on the rtype
    // with the highest value in the window (max 32 bytes per bitmap)
    for (const window of this.rrTypeWindows) {
      buffer.writeUInt8(window.windowId, offset++);
      buffer.writeUInt8(window.bitMapSize, offset++);

      const bitmap = Buffer.alloc(window.bitMapSize);
      for (const type of window.rrtypes) {
        const byteNum =  (type & 0xFF) >> 3; // basically floored division by 8

        let mask = bitmap.readUInt8(byteNum);
        mask |= 1 << (7 - (type & 0x7)); // OR with 1 shifted according to the lowest 3 bits

        bitmap.writeUInt8(mask, byteNum);
      }

      bitmap.copy(buffer, offset);
      offset += bitmap.length;
    }

    return offset - oldOffset;
  }

  public static decodeData(coder: DNSLabelCoder, header: RecordRepresentation, buffer: Buffer, offset: number): DecodedData<NSECRecord> {
    const oldOffset = offset;

    /* The next domain name is passed over, and the record holds its own name for it. That is what the field holds in Multicast DNS, and whatever else it holds is
     * to be ignored, with the rest of the record read as usual (RFC 6762 6.1). UniFi routers that forward mDNS between VLANs leave a compression pointer in it that
     * leads to a random place of the packet, so to decode the name would lose the record, and could lose the packet.
     */
    offset += coder.skipName(offset, buffer.length);

    /* RFC 6762 6.1 has every host read one form of what follows: a single window with the number 0, the length of its bitmap, and the bitmap up to the end of the data.
     * It lets a host ignore a record of any other form, and such a one is refused here, which costs it alone. A record ciao builds can hold more than is read, as the
     * constructor takes types of any window.
     */
    const bitmap = buffer.subarray(offset + 2);
    if (bitmap.length < 1 || bitmap.length > NSECRecord.MAX_BITMAP_LENGTH || buffer.readUInt8(offset) !== 0 || buffer.readUInt8(offset + 1) !== bitmap.length) {
      throw new MalformedPacketError("NSEC record does not hold its types in the form RFC 6762 6.1 gives");
    }

    const rrTypes: RType[] = [];
    for (const [ block, byte ] of bitmap.entries()) {
      for (let bit = 0; bit < 8; bit++) {
        if (byte & (1 << (7 - bit))) {
          rrTypes.push((block << 3 | bit) as RType);
        }
      }
    }

    return {
      data: new NSECRecord(header, header.name, rrTypes),
      readBytes: buffer.length - oldOffset,
    };
  }

  public clone(): NSECRecord {
    return new NSECRecord(this.getRecordRepresentation(), this.nextDomainName, NSECRecord.windowsToRRTypes(this.rrTypeWindows));
  }

  public dataAsString(): string {
    return `${this.nextDomainName} [${NSECRecord.windowsToRRTypes(this.rrTypeWindows).map(rtype => ""+rtype).join(",")}]`;
  }

  public dataEquals(record: NSECRecord): boolean {
    return this.getLowerCasedNextDomainName() === record.getLowerCasedNextDomainName()
      && NSECRecord.windowsEquality(this.rrTypeWindows, record.rrTypeWindows);
  }

  private static windowsEquality(a: RRTypeWindow[], b: RRTypeWindow[]): boolean {
    // The types alone decide: rrTypesToWindowMap() sorts the windows and the types in each, and a window's id and bitmap size follow from the types it holds.
    return a.length === b.length && a.every((window, i) => {
      const { rrtypes } = b[i];
      return window.rrtypes.length === rrtypes.length && window.rrtypes.every((rrtype, j) => rrtype === rrtypes[j]);
    });
  }

  private static rrTypesToWindowMap(rrtypes: RType[]): RRTypeWindow[] {
    const rrTypeWindows: RRTypeWindow[] = [];

    for (const rrtype of rrtypes) {
      const windowId = rrtype >> 8;

      let window: RRTypeWindow | undefined = undefined;
      for (const window0 of rrTypeWindows) {
        if (window0.windowId === windowId) {
          window = window0;
          break;
        }
      }

      // The bitmap has to hold the octet with the bit of the highest rrtype in the window. That octet has the index lowByte >> 3, so the bitmap takes one octet more
      // than that number says. A type that is a multiple of 8, such as TXT with its 16, has the first bit of its octet, and that octet has to be there as well.
      if (!window) {
        window = {
          windowId: windowId,
          bitMapSize: ((rrtype & 0xFF) >> 3) + 1,
          rrtypes: [rrtype],
        };
        rrTypeWindows.push(window);
      } else {
        window.rrtypes.push(rrtype);

        const bitMapSize = ((rrtype & 0xFF) >> 3) + 1;
        if (bitMapSize > window.bitMapSize) {
          window.bitMapSize = bitMapSize;
        }
      }
    }

    // sort by windowId
    rrTypeWindows.sort((a, b) => a.windowId - b.windowId);
    rrTypeWindows.forEach(window => window.rrtypes.sort((a, b) => a - b));

    return rrTypeWindows;
  }

  private static windowsToRRTypes(windows: RRTypeWindow[]): RType[] {
    const rrtypes: RType[] = [];

    for (const window of windows) {
      rrtypes.push(...window.rrtypes);
    }

    return rrtypes;
  }

}
