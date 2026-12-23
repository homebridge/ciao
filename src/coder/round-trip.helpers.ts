import assert from "node:assert/strict";
import type { AddressInfo } from "net";
import { DNSLabelCoder } from "./DNSLabelCoder.ts";
import { DNSPacket } from "./DNSPacket.ts";
import { Question } from "./Question.ts";
import { ResourceRecord } from "./ResourceRecord.ts";

// Adjusted decodeContext to use the utility function for the address
const decodeContext: AddressInfo = {
  address: "0.0.0.0",
  family: "ipv4",
  port: 5353,
};

export function runRecordEncodingTest(record: Question | ResourceRecord, legacyUnicast = false): void {
  let coder = new DNSLabelCoder(legacyUnicast);

  const length = record.getEncodingLength(coder);
  const buffer = Buffer.alloc(length);
  coder.initBuf(buffer);

  const written = record.encode(coder, buffer, 0);
  assert.equal(written, buffer.length);

  coder = new DNSLabelCoder(legacyUnicast);
  coder.initBuf(buffer);


  // test the decodeRecord method
  const decodedRecord = record instanceof Question
    ? Question.decode(decodeContext, coder, buffer, 0)
    : ResourceRecord.decode(decodeContext, coder, buffer, 0);
  assert.equal(decodedRecord.readBytes, buffer.length);

  const record2 = decodedRecord.data!;
  assert.notEqual(record2, undefined);

  coder = new DNSLabelCoder(legacyUnicast);

  const length2 = record2.getEncodingLength(coder);
  const buffer2 = Buffer.allocUnsafe(length2);
  coder.initBuf(buffer2);

  const written2 = record2.encode(coder, buffer2, 0);
  assert.equal(written2, buffer2.length);

  assert.deepEqual(buffer2, buffer);
  assert.deepEqual(record2, record);

  if (record2 instanceof ResourceRecord && record instanceof ResourceRecord) {
    // test the equals method
    assert.equal(record2.aboutEqual(record), true);

    // test the clone method
    const clone = record.clone();
    assert.equal(clone.aboutEqual(record2), true);
    assert.deepEqual(clone, record2);
  }
}

export function runPacketEncodingTest(packet: DNSPacket): void {
  const buffer = packet.encode();
  const decodedPacket = DNSPacket.decode(decodeContext, buffer);

  const buffer2 = decodedPacket.encode();

  assert.deepEqual(buffer, buffer2);
  assert.deepEqual(decodedPacket, packet);
}
