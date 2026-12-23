import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QType, RType } from "./DNSPacket.ts";
import { dnsTypeToString } from "./dns-string-utils.ts";

describe("dnsTypeToString", () => {
  for (const [ type, name ] of [
    [ RType.A, "A" ],
    [ RType.CNAME, "CNAME" ],
    [ RType.PTR, "PTR" ],
    [ RType.TXT, "TXT" ],
    [ RType.AAAA, "AAAA" ],
    [ RType.SRV, "SRV" ],
    [ RType.OPT, "OPT" ],
    [ RType.NSEC, "NSEC" ],
    [ QType.ANY, "ANY" ],
  ] satisfies [RType | QType, string][]) {
    it(`should name type ${type} ${name}`, () => {
      assert.equal(dnsTypeToString(type), name);
    });
  }

  it("should name a type ciao does not know by its number", () => {
    assert.equal(dnsTypeToString(15 as RType), "UNSUPPORTED_15");
  });
});
