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
});
