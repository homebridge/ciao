import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { splitLabels } from "../util/dns-labels.ts";
import { DNSLabelCoder, NonCompressionLabelCoder } from "./DNSLabelCoder.ts";

function bufferFromArrayMix(data: (string | number)[]): Buffer {
  const bufferArray: number[] = [];

  for (let i = 0; i < data.length; i++) {
    const d0 = data[i];
    if (typeof d0 === "number") {
      bufferArray[i] = d0;
    } else {
      bufferArray[i] = Buffer.from(d0).readUInt8(0);
    }
  }

  return Buffer.from(bufferArray);
}

describe("DNSLabelCoder", () => {
  describe("name compression", () => {
    it("should encode name compression", () => {
      const coder = new DNSLabelCoder();
      const previous = DNSLabelCoder.DISABLE_COMPRESSION;
      DNSLabelCoder.DISABLE_COMPRESSION = false;

      let length = 0;

      length += coder.getNameLength("c.b.a."); // #7
      assert.equal(length, 7);
      length += coder.getNameLength("f.b.a."); // #4
      assert.equal(length, 11);
      length += coder.getNameLength("x.c.b.a."); // #4
      assert.equal(length, 15);
      length += coder.getNameLength("s.x.c.b.a."); // #4
      assert.equal(length, 19);
      length += coder.getNameLength("."); // #1
      assert.equal(length, 20);

      const buffer = Buffer.alloc(length);
      coder.initBuf(buffer);

      coder.encodeName("c.b.a.", 0);
      coder.encodeName("f.b.a.", 7);
      coder.encodeName("x.c.b.a.", 11);
      coder.encodeName("s.x.c.b.a.", 15);
      coder.encodeName(".", 19);

      const expected = bufferFromArrayMix([
        1, "c", 1, "b", 1, "a", 0,
        1, "f", 0xC0, 2,
        1, "x", 0xC0, 0,
        1, "s", 0xC0, 11,
        0,
      ]);
      assert.equal(buffer.toString("hex"), expected.toString("hex"));

      DNSLabelCoder.DISABLE_COMPRESSION = previous;
    });

    // RFC 1035 4.1.4 has a label begin with "00" and a pointer with "11", and reserves the two values between.
    for (const reserved of [ 0x40, 0x80 ]) {
      it("refuses the reserved label type 0x" + reserved.toString(16) + ", though what follows it could be read as a pointer to a name", () => {
        const coder = new DNSLabelCoder();
        coder.initBuf(Buffer.from([ 1, 0x58, 0, reserved, 0 ]));

        for (const read of [ () => coder.decodeName(3), () => coder.skipName(3, 5) ]) {
          assert.throws(read, new RegExp("Received the reserved label type 0x" + reserved.toString(16) + " at 3"));
        }
      });
    }

    // Regression: computeLabelSuffixLength credited a shared top-level label
    // whenever the shorter name ran out of characters without one differing, so a
    // name that is a mid-label suffix of an earlier one ("Bridge._hap._tcp.local."
    // inside "My Bridge._hap._tcp.local.") was encoded as a bare pointer to it.
    // Two child bridges named that way put out one PTR instead of two and two SRV
    // records claiming the same name with different ports.
    for (const [ first, second ] of [
      [ "My Bridge._hap._tcp.local.", "Bridge._hap._tcp.local." ], // shares 3 labels, not 4
      [ "Ceiling Lights.local.", "Lights.local." ], // shares 1 label, not 2
      [ "Xlocal.", "local." ], // shares nothing at all
      [ "foo.local.", "local." ], // genuinely shares 1 label - must still compress
      [ "foo.local.", "bar.local." ], // genuinely shares 1 label
      [ "foo.local.", "foo.local." ], // identical - must still compress to a full pointer
    ]) {
      it(`round trips ${first} alongside ${second}`, () => {
        const names = [ first, second ];

        const lengthCoder = new DNSLabelCoder();
        const length = names.reduce((total, name) => total + lengthCoder.getNameLength(name), 0);

        const buffer = Buffer.alloc(length);
        const encoder = new DNSLabelCoder();
        encoder.initBuf(buffer);

        const offsets: number[] = [];
        let offset = 0;
        for (const name of names) {
          offsets.push(offset);
          offset += encoder.encodeName(name, offset);
        }
        assert.equal(offset, length); // the length pass and the encode pass must agree

        const decoder = new DNSLabelCoder();
        decoder.initBuf(buffer);
        assert.deepEqual(offsets.map(at => decoder.decodeName(at).data), names);
      });
    }

    // A dotted instance name shares the type's labels with another instance and never more: compressing on characters would read the escaped dot before
    // "Lamp" as a label boundary and write the second name as a bare pointer into the first one's label.
    for (const [ first, second ] of [
      [ "Kitchen\\.Lamp._hap._tcp.local.", "Lamp._hap._tcp.local." ],
      [ "A\\.Lamp._hap._tcp.local.", "B\\.Lamp._hap._tcp.local." ],
      [ "My Bridge._hap._tcp.local.", "Bridge._hap._tcp.local." ],
    ]) {
      it(`writes ${first} and then ${second} as its own label and a pointer to the three type labels they share`, () => {
        const lengthCoder = new DNSLabelCoder();
        const length = lengthCoder.getNameLength(first) + lengthCoder.getNameLength(second);

        const buffer = Buffer.alloc(length);
        const encoder = new DNSLabelCoder();
        encoder.initBuf(buffer);

        const firstLength = encoder.encodeName(first, 0);
        const secondLength = encoder.encodeName(second, firstLength);
        assert.equal(firstLength + secondLength, length);
        assert.equal(secondLength, 1 + Buffer.byteLength(splitLabels(second)[0]) + 2);

        const decoder = new DNSLabelCoder();
        decoder.initBuf(buffer);
        assert.deepEqual([ decoder.decodeName(0).data, decoder.decodeName(firstLength).data ], [ first, second ]);
      });
    }

    it("should decode name compression", () => {
      const coder = new DNSLabelCoder();

      // example from RFC 1035 4.1.4.

      const buf = Buffer.alloc(94, "X");
      const fIsiArpa = bufferFromArrayMix([
        1, "F", 3, "I", "S", "I", 4, "A", "R", "P", "A", 0,
      ]);
      const fooFIsiArpa = bufferFromArrayMix([
        3, "F", "O", "O", 0xC0, 20,
      ]);
      const arpa = bufferFromArrayMix([0xC0, 26]);
      const root = Buffer.alloc(1);

      fIsiArpa.copy(buf, 20);
      fooFIsiArpa.copy(buf, 40);
      arpa.copy(buf, 64);
      root.copy(buf, 92);

      coder.initBuf(buf);

      const decodedFIsiArpa = coder.decodeName(20);
      const decodedFooFIsiArpa = coder.decodeName(40);
      const decodedArpa = coder.decodeName(64);
      const decodedRoot = coder.decodeName(92);

      assert.equal(decodedFIsiArpa.data, "F.ISI.ARPA.");
      assert.equal(decodedFIsiArpa.readBytes, 12);
      assert.equal(decodedFooFIsiArpa.data, "FOO.F.ISI.ARPA.");
      assert.equal(decodedFooFIsiArpa.readBytes, 6);
      assert.equal(decodedArpa.data, "ARPA.");
      assert.equal(decodedArpa.readBytes, 2);
      assert.equal(decodedRoot.data, ".");
      assert.equal(decodedRoot.readBytes, 1);
    });

    // A label's length octet states at most 63 (RFC 1035 2.3.4), so the encoder refuses a longer label whoever built the name, compressed or not.
    it("should count a label of 63 octets to write and refuse one of 64", () => {
      const fits = "a".repeat(63) + ".local.";
      const tooLong = "a".repeat(64) + ".local.";

      assert.deepEqual([ new DNSLabelCoder().getNameLength(fits), new DNSLabelCoder().getUncompressedNameLength(fits) ], [ 71, 71 ]);
      assert.throws(() => new DNSLabelCoder().getNameLength(tooLong), /Label cannot be longer than 63 bytes/);
      assert.throws(() => new DNSLabelCoder().getUncompressedNameLength(tooLong), /Label cannot be longer than 63 bytes/);
    });
  });

  describe("labels holding a dot or a backslash", () => {
    const name = "Mr\\. Coffee._hap._tcp.local.";
    const labels = [ "Mr. Coffee", "_hap", "_tcp", "local" ];

    // The labels a buffer holds from its start, read by their length bytes up to the root label.
    function wireLabels(buffer: Buffer): string[] {
      const read: string[] = [];
      for (let offset = 0; buffer[offset] !== 0; offset += 1 + buffer[offset]) {
        read.push(buffer.toString("utf-8", offset + 1, offset + 1 + buffer[offset]));
      }
      return read;
    }

    it("should write a dotted instance as one label with compression, in the bytes its length counts", () => {
      const coder = new DNSLabelCoder();
      const length = coder.getNameLength(name);
      const buffer = Buffer.alloc(length);
      coder.initBuf(buffer);

      assert.equal(coder.encodeName(name, 0), length);
      assert.deepEqual(wireLabels(buffer), labels);
    });

    it("should write a dotted instance as one label without compression, in the bytes its length counts", () => {
      const length = new DNSLabelCoder().getUncompressedNameLength(name);
      const buffer = Buffer.alloc(length);

      assert.equal(new NonCompressionLabelCoder().getNameLength(name), length);
      assert.equal(DNSLabelCoder.encodeUncompressedName(name, buffer, 0), length);
      assert.deepEqual(wireLabels(buffer), labels);
    });

    // Each name is written and read back, so a label holding a dot or a backslash comes back escaped as it went out, and an escape of any other
    // character comes back as the character alone.
    for (const [ written, decoded ] of [
      [ "Mr\\. Coffee._hap._tcp.local.", "Mr\\. Coffee._hap._tcp.local." ],
      [ "Foo\\\\Bar._hap._tcp.local.", "Foo\\\\Bar._hap._tcp.local." ],
      [ "A\\.B\\\\C.local.", "A\\.B\\\\C.local." ],
      [ "\\.start.local.", "\\.start.local." ],
      [ "end\\..local.", "end\\..local." ],
      [ "a\\Xb.local.", "aXb.local." ],
      [ "My Device._hap._tcp.local.", "My Device._hap._tcp.local." ],
    ]) {
      it(`should decode ${written} as ${decoded}`, () => {
        const coder = new DNSLabelCoder();
        const buffer = Buffer.alloc(coder.getNameLength(written));
        coder.initBuf(buffer);
        coder.encodeName(written, 0);

        const decoder = new DNSLabelCoder();
        decoder.initBuf(buffer);
        assert.equal(decoder.decodeName(0).data, decoded);
      });
    }
  });

  describe("name decoding limits", () => {
    // literal labels of the given lengths, ending with the root label
    function labels(...lengths: number[]): number[] {
      const bytes: number[] = [];
      for (const length of lengths) {
        bytes.push(length, ...Buffer.alloc(length, "a"));
      }
      bytes.push(0);
      return bytes;
    }

    function coderFor(bytes: number[]): DNSLabelCoder {
      const coder = new DNSLabelCoder();
      coder.initBuf(Buffer.from(bytes));
      return coder;
    }

    // RFC 6762 Appendix C has the 255 octets of a name leave the root label out.
    it("decodes a name of exactly 255 bytes and the root label", () => {
      const coder = coderFor(labels(63, 63, 63, 62)); // 64 * 3 + 63 + 1 = 256

      const decoded = coder.decodeName(0);
      assert.equal(decoded.data.length, 255); // 63 * 3 + 62 characters, 4 dots
      assert.equal(decoded.readBytes, 256);
    });

    it("rejects a name longer than 255 bytes and the root label", () => {
      const coder = coderFor(labels(63, 63, 63, 63)); // 257 bytes

      assert.throws(() => coder.decodeName(0), /maximum length/);
    });

    it("rejects a name which only gets too long through a pointer", () => {
      const coder = coderFor([
        ...labels(63, 63, 63), // 193 bytes at 0
        0xC0, 0, // bare pointer to it at 193, fine
        61, ...Buffer.alloc(61, "b"), 0xC0, 0, // 62 + 193 = 255 bytes at 195, fine
        62, ...Buffer.alloc(62, "c"), 0xC0, 0, // 63 + 193 = 256 bytes at 259, fine
        63, ...Buffer.alloc(63, "d"), 0xC0, 0, // 64 + 193 = 257 bytes at 324, too long
      ]);

      assert.equal(coder.decodeName(193).readBytes, 2);
      assert.equal(coder.decodeName(195).data, "b".repeat(61) + "." + coder.decodeName(0).data);
      assert.equal(coder.decodeName(259).readBytes, 65);
      // the name at 0 was read and remembered through the pointers above, the limit must still hold
      assert.throws(() => coder.decodeName(324), /maximum length/);
    });

    it("rejects too long chains of compression pointers", () => {
      // the root label at 0, followed by pointers each pointing to the one before
      const bytes = [ 0 ];
      for (let i = 0; i < 200; i++) {
        const target = i === 0? 0: 1 + (i - 1) * 2;
        bytes.push(0xC0 | (target >> 8), target & 0xFF);
      }
      const coder = coderFor(bytes);

      assert.equal(coder.decodeName(1 + 127 * 2).data, "."); // 128 pointers
      assert.throws(() => coder.decodeName(1 + 128 * 2), /compression pointers/); // 129 pointers
      assert.throws(() => coder.decodeName(1 + 199 * 2), /compression pointers/);
    });

    // A pointer can lead to the root label that ends an earlier name as to any other label (RFC 1035 4.1.4).
    it("decodes labels ahead of a pointer to the root label as a name that ends with one dot", () => {
      const coder = coderFor([ ...labels(1), 2, ...Buffer.from("tv"), 0xC0, 2, 0xC0, 2 ]);

      assert.deepEqual([ 3, 8 ].map(offset => coder.decodeName(offset)), [ { data: "tv.", readBytes: 5 }, { data: ".", readBytes: 2 } ]);
    });

    // The data a name stands in ends where its record does, and what follows that in the packet could be read on as more of the name.
    it("passes over a name that ends where the data that holds it does, and refuses one that runs past it", () => {
      const coder = coderFor([ ...labels(1), 1, "b".charCodeAt(0), 0xC0, 0, ...labels(1) ]);

      assert.deepEqual([ coder.skipName(0, 3), coder.skipName(3, 7) ], [ 3, 4 ]);

      for (const [ offset, end ] of [ [ 0, 2 ], [ 0, 1 ], [ 3, 6 ], [ 3, 5 ], [ 3, 4 ] ]) {
        assert.throws(() => coder.skipName(offset, end), new RegExp("Name at " + offset + " runs past " + end + ", where the data that holds it ends"));
      }
    });

    it("decodes the same name pointed to from different names", () => {
      const coder = coderFor([
        1, "a".charCodeAt(0), 5, ..."local".split("").map(char => char.charCodeAt(0)), 0, // "a.local." at 0
        1, "b".charCodeAt(0), 0xC0, 0, // "b.a.local." at 9
        1, "c".charCodeAt(0), 0xC0, 0, // "c.a.local." at 13
        1, "d".charCodeAt(0), 0xC0, 9, // "d.b.a.local." at 17
        0xC0, 2, // "local." at 21
      ]);

      assert.deepEqual([ 9, 13, 17, 21, 0 ].map(offset => coder.decodeName(offset).data), [ "b.a.local.", "c.a.local.", "d.b.a.local.", "local.", "a.local." ]);
    });
  });
});
