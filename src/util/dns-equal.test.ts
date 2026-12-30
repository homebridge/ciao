import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dnsLowerCase } from "./dns-equal.ts";

function dnsEqual(string0: string, string1: string) {
  return dnsLowerCase(string0) === dnsLowerCase(string1);
}

describe("dnsEqual", () => {
  it("should run positive tests", () => {
    assert.equal(dnsEqual("Foo", "foo"), true);
    assert.equal(dnsEqual("FooÆØÅ", "fooÆØÅ"), true);
  });

  it("should run negative tests", () => {
    assert.equal(dnsEqual("Foo", "bar"), false);
    assert.equal(dnsEqual("FooÆØÅ", "fooæøå"), false);
    assert.equal(dnsEqual("café", "cafe"), false);
  });

  it("should lower the same name the same way each time it is asked", () => {
    // The one capital is the first letter, so a search that went on from where the last one ended would miss it.
    for (let asked = 0; asked < 3; asked++) {
      assert.equal(dnsLowerCase("Kitchen.local."), "kitchen.local.");
    }
  });

  it("should lower every capital around letters past ASCII, and keep those as they are", () => {
    assert.equal(dnsLowerCase("ÉCLAIR Bühne ÄB\u{1F4A1}Lamp Ω._HAP"), "Éclair bühne Äb\u{1F4A1}lamp Ω._hap");
    assert.equal(dnsLowerCase("éclair Ω"), "éclair Ω");
  });
});
