import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ResourceRecord } from "../coder/ResourceRecord.ts";
import { PTRRecord } from "../coder/records/PTRRecord.ts";
import { SRVRecord } from "../coder/records/SRVRecord.ts";
import { TXTRecord } from "../coder/records/TXTRecord.ts";
import { QueryResponse } from "./QueryResponse.ts";

// The known-answer list of a query, keyed as DNSPacket keys the records it decodes.
function knownAnswers(...records: ResourceRecord[]): Map<string, ResourceRecord> {
  return new Map(records.map(record => [ record.asString(), record ]));
}

describe("QueryResponse", () => {
  describe("known-answer suppression (RFC 6762 7.1)", () => {
    it("leaves out an answer the querier lists with the same spelling", () => {
      const response = new QueryResponse(knownAnswers(new PTRRecord("_hap._tcp.local.", "Kitchen._hap._tcp.local.")));

      assert.equal(response.addAnswer(new PTRRecord("_hap._tcp.local.", "Kitchen._hap._tcp.local.")), false);
      assert.equal(response.hasAnswers(), false);
    });

    it("leaves out an answer the querier lists in another letter case, in its name and in the names its data holds", () => {
      const response = new QueryResponse(knownAnswers(
        new PTRRecord("_HAP._TCP.local.", "KITCHEN._hap._tcp.LOCAL."),
        new SRVRecord("KITCHEN._hap._tcp.local.", "KITCHEN.LOCAL.", 4711),
      ));

      assert.equal(response.addAnswer(new PTRRecord("_hap._tcp.local.", "Kitchen._hap._tcp.local.")), false);
      assert.equal(response.addAdditional(new SRVRecord("Kitchen._hap._tcp.local.", "Kitchen.local.", 4711, true)), false);
      assert.equal(response.hasAnswers(), false);
    });

    it("still sends an answer whose data differs from the known answer of the same name", () => {
      const response = new QueryResponse(knownAnswers(
        new PTRRecord("_HAP._tcp.local.", "Bedroom._hap._tcp.local."),
        new SRVRecord("KITCHEN._hap._tcp.local.", "Kitchen.local.", 4712),
        new TXTRecord("KITCHEN._hap._tcp.local.", [Buffer.from("a=1")]),
      ));

      assert.equal(response.addAnswer(new PTRRecord("_hap._tcp.local.", "Kitchen._hap._tcp.local.")), true);
      assert.equal(response.addAnswer(new SRVRecord("Kitchen._hap._tcp.local.", "Kitchen.local.", 4711, true)), true);
      assert.equal(response.addAnswer(new TXTRecord("Kitchen._hap._tcp.local.", [Buffer.from("a=2")], true)), true);
    });

    it("still sends an answer the querier knows with half its ttl or less", () => {
      const response = new QueryResponse(knownAnswers(new PTRRecord("_HAP._tcp.local.", "Kitchen._hap._tcp.local.", false, 2250)));

      assert.equal(response.addAnswer(new PTRRecord("_hap._tcp.local.", "Kitchen._hap._tcp.local.")), true);
    });
  });

  describe("additionals", () => {
    it("leaves out an additional the answer section already holds", () => {
      const response = new QueryResponse();
      const srv = new SRVRecord("Kitchen._hap._tcp.local.", "Kitchen.local.", 4711, true);

      assert.equal(response.addAnswer(srv), true);
      assert.equal(response.addAdditional(srv.clone()), false);
      assert.equal(response.asPacket().additionals.size, 0);
    });

    it("marks a response shared once it holds an answer without the cache-flush bit", () => {
      const response = new QueryResponse();

      response.addAnswer(new SRVRecord("Kitchen._hap._tcp.local.", "Kitchen.local.", 4711, true));
      assert.equal(response.containsSharedAnswer(), false);

      response.addAnswer(new PTRRecord("_hap._tcp.local.", "Kitchen._hap._tcp.local."));
      assert.equal(response.containsSharedAnswer(), true);
    });
  });
});
