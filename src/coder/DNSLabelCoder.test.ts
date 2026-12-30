import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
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

    // A name can be the end of another's label, as "Bridge._hap._tcp.local." is of "My Bridge._hap._tcp.local.". The two share only the labels that are the same as a
    // whole, so the later name is written as its own label and a pointer to those. A pointer alone would put it on the wire as the earlier name.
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

    // The octets of names written one behind the other, each held to the length it was measured at.
    function written(names: string[]): Buffer[] {
      const coder = new DNSLabelCoder();
      const lengths = names.map(name => coder.getNameLength(name));
      const buffer = Buffer.alloc(lengths.reduce((total, length) => total + length));
      let offset = 0;

      coder.initBuf(buffer);
      return names.map((name, index) => {
        const start = offset;

        offset += coder.encodeName(name, start);
        assert.equal(offset - start, lengths[index]);
        return buffer.subarray(start, offset);
      });
    }

    for (const [ label, names, expected ] of [
      ["points a third name at the first that ends alike, as the second holds a pointer in that place",
        [ "a.x.", "b.x.", "c.x." ], [ [ 1, "a", 1, "x", 0 ], [ 1, "b", 0xC0, 2 ], [ 1, "c", 0xC0, 2 ] ]],
      ["writes out a label that differs in letter case alone", [ "a.x.", "A.x." ], [ [ 1, "a", 1, "x", 0 ], [ 1, "A", 0xC0, 2 ] ]],
      ["writes out a label that differs in how its accent is written alone",
        [ "\u00e9.x.", "e\u0301.x." ], [ [ 2, 0xC3, 0xA9, 1, "x", 0 ], [ 3, "e", 0xCC, 0x81, 0xC0, 3 ] ]],
      ["tells a dot inside a label from one between two labels",
        [ "a\\.b.x.", "b.x.", "a.b.x." ], [ [ 3, "a", ".", "b", 1, "x", 0 ], [ 1, "b", 0xC0, 4 ], [ 1, "a", 0xC0, 7 ] ]],
      ["takes a label written with an escape it does not need for the same label", [ "a.x.", "\\a.x." ], [ [ 1, "a", 1, "x", 0 ], [ 0xC0, 0 ] ]],
      ["writes out names that share the root label alone", [ "a.", "b." ], [ [ 1, "a", 0 ], [ 1, "b", 0 ] ]],
      ["shares a label that is the name of a property of every object only once a name has it",
        [ "constructor.", "__proto__.", "constructor.", "__proto__." ], [ [ 11, ..."constructor", 0 ], [ 9, ..."__proto__", 0 ], [ 0xC0, 0 ], [ 0xC0, 13 ] ]],
    ] satisfies [string, string[], (number | string)[][]][]) {
      it(label, () => {
        assert.deepEqual(written(names), expected.map(bufferFromArrayMix));
      });
    }

    // RFC 1035 4.1.4 has a pointer lead to a prior place and gives it 14 bits to name that place with.
    it("writes a pointer to the last place that 14 bits hold, and refuses one to a place past it or to one that is not ahead of the pointer", () => {
      // What a name is written as at one place, once the same name was written at another.
      const pointerAt = (offset: number, writtenAt: number): number => {
        const coder = new DNSLabelCoder();
        const buffer = Buffer.alloc(0x4005);

        coder.initBuf(buffer);
        coder.encodeName("a.", writtenAt);
        coder.encodeName("a.", offset);
        return buffer.readUInt16BE(offset);
      };

      assert.equal(pointerAt(0x4002, 0x3FFF), 0xFFFF);
      assert.throws(() => pointerAt(0x4003, 0x4000), /maximum of 14 bits/);
      for (const offset of [ 0, 3 ]) {
        assert.throws(() => pointerAt(offset, 3), /only point to a prior location/);
      }
    });

    // Every name is split into its labels first, so arrays that count what is read of them tell how many labels the coder looks at for it. Labels copied out of them
    // are read uncounted, so the rows hold the coder only while it looks at the arrays themselves.
    describe("the labels looked at for one more name", () => {
      const split = String.prototype.split as (this: string, separator: string) => string[];
      let reads: number;

      beforeEach(() => {
        mock.method(String.prototype, "split", function (this: string, separator: string): string[] {
          return new Proxy(split.call(this, separator), {
            get: (labels, key, receiver): unknown => {
              if (typeof key === "string" && /^\d+$/.test(key)) {
                reads++;
              }
              return Reflect.get(labels, key, receiver);
            },
          });
        });
      });

      afterEach(() => {
        mock.reset();
      });

      for (const [ pass, take ] of [
        [ "measured", (coder, name) => coder.getNameLength(name) ],
        [ "written", (coder, name, offset) => coder.encodeName(name, offset) ],
      ] satisfies [string, (coder: DNSLabelCoder, name: string, offset: number) => number][]) {
        it("are no more behind a hundred names than behind one, as it is " + pass, () => {
          const coder = new DNSLabelCoder();
          const counts: number[] = [];
          let offset = 0;

          coder.initBuf(Buffer.alloc(4096));
          for (let index = 100; index <= 200; index++) {
            reads = 0;
            offset += take(coder, "Lamp " + index + "._hap._tcp.local.", offset);
            counts.push(reads);
          }

          // The first name shares nothing, and each one after it shares the labels of the type.
          assert.ok(counts[1] > 0);
          assert.equal(counts.at(-1), counts[1]);
        });
      }
    });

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

    it("tells a name it refuses by the error of a packet that cannot be read", () => {
      // A label of a reserved type at 0, a pointer that leads ahead at 1, and a name whose data ends ahead of its root label at 3.
      const coder = coderFor([ 0x40, 0xC0, 3, 1, "a".charCodeAt(0), 0 ]);

      for (const refused of [ () => coder.decodeName(0), () => coder.decodeName(1), () => coder.skipName(3, 5) ]) {
        assert.throws(refused, { name: "ERR_MALFORMED_PACKET" });
      }
    });

    describe("a name that a pointer leads to and that cannot be read", () => {
      afterEach(() => {
        mock.reset();
      });

      // Each name stands at the start of the packet, one octet of a label ahead of what is wrong with it but for the last, and two pointers to it follow.
      for (const [ label, name, error ] of [
        ["holds a reserved label type", [ 1, 0x61, 0x40 ], { name: "ERR_MALFORMED_PACKET" }],
        ["points ahead", [ 1, 0x61, 0xC0, 0x20 ], { name: "ERR_MALFORMED_PACKET" }],
        ["runs past the end of the packet", [ 63, 0x61 ], { name: "RangeError" }],
      ] satisfies [string, number[], { name: string }][]) {
        it(`is read once where it ${label}, and refused at every pointer to it`, () => {
          const packet = Buffer.from([ ...name, 0xC0, 0, 0xC0, 0 ]);
          const read = mock.method(packet, "readUInt8");
          const coder = new DNSLabelCoder();

          coder.initBuf(packet);
          for (const pointer of [ name.length, name.length + 2 ]) {
            assert.throws(() => coder.decodeName(pointer), error);
          }
          // The first octet of the name is asked of the packet once for each time the name is read.
          assert.equal(read.mock.calls.filter(call => call.arguments[0] === 0).length, 1);
        });
      }

      it("is read from another packet that holds a name in its place", () => {
        const coder = coderFor([ 1, 0x61, 0x40, 0xC0, 0 ]);

        assert.throws(() => coder.decodeName(3), /reserved label type/);

        coder.initBuf(Buffer.from([ 1, 0x61, 0, 0xC0, 0 ]));
        assert.equal(coder.decodeName(3).data, "a.");
      });
    });

    // RFC 1035 4.1.4 has a pointer lead to a prior occurrence of a name, and a name that led to itself would have no end.
    it("refuses a pointer to its own place, to a place ahead of it and to a label of the name it stands in", () => {
      for (const name of [ [ 0xC0, 0 ], [ 0xC0, 2, 1, 0x61, 0 ], [ 1, 0x61, 0xC0, 0 ], [ 1, 0x61, 1, 0x62, 0xC0, 2 ] ]) {
        assert.throws(() => coderFor(name).decodeName(0), /MUST point to a prior location/);
      }
    });

    it("reads a name once for two pointers to it", () => {
      const packet = Buffer.from([ 1, 0x61, 0, 0xC0, 0, 0xC0, 0 ]);
      const read = mock.method(packet, "readUInt8");
      const coder = new DNSLabelCoder();

      coder.initBuf(packet);
      assert.deepEqual([ 3, 5 ].map(offset => coder.decodeName(offset).data), [ "a.", "a." ]);
      assert.equal(read.mock.calls.filter(call => call.arguments[0] === 0).length, 1);
      read.mock.restore();
    });

    // How long a name comes to depends on the labels ahead of the pointer that leads to it, so what one way makes too long another can read.
    it("decodes a name by a shorter way after a longer one took it past the limit", () => {
      // A name of 193 bytes at 0, then two that point to it: 64 + 193 = 257 bytes at 193, which is too long, and 63 + 193 = 256 bytes at 259, which is not.
      const coder = coderFor([ ...labels(63, 63, 63), 63, ...Buffer.alloc(63, "b"), 0xC0, 0, 62, ...Buffer.alloc(62, "c"), 0xC0, 0 ]);

      assert.throws(() => coder.decodeName(193), /maximum length/);
      assert.equal(coder.decodeName(259).data, "c".repeat(62) + "." + coder.decodeName(0).data);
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
