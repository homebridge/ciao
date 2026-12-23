import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isIPv4Mapped } from "./v4mapped.ts";

describe("isIPv4Mapped", () => {
  test("should return true for valid IPv4-mapped IPv6 address", () => {
    assert.equal(isIPv4Mapped("::ffff:192.168.0.1"), true);

    // Test case-insensitivity
    assert.equal(isIPv4Mapped("::FFFF:127.0.0.1"), true);
  });

  test("should return false for non-IPv4-mapped IPv6 address", () => {
    assert.equal(isIPv4Mapped("2001:0db8:85a3:0000:0000:8a2e:0370:7334"), false);
    assert.equal(isIPv4Mapped("fe80::1ff:fe23:4567:890a"), false);
  });

  test("should return false for IPv4 address", () => {
    assert.equal(isIPv4Mapped("192.168.0.1"), false);
    assert.equal(isIPv4Mapped("127.0.0.1"), false);
  });

  test("should return false for invalid IPv4-mapped IPv6 address", () => {
    assert.equal(isIPv4Mapped("::ffff:999.999.999.999"), false);
    assert.equal(isIPv4Mapped("::ffff:192.168.0.256"), false);
    assert.equal(isIPv4Mapped("::ffff:192.168.0"), false);
    assert.equal(isIPv4Mapped("::ffff:192.168.0.1.1"), false);
  });

  test("should return false for malformed addresses", () => {
    assert.equal(isIPv4Mapped("::ffff:192.168.0.1g"), false);
    assert.equal(isIPv4Mapped("::ffff:192.168.0."), false);
    assert.equal(isIPv4Mapped("::ffff:192.168..0.1"), false);
    assert.equal(isIPv4Mapped("::gggg:192.168.0.1"), false);
  });

  test("should return false for empty string", () => {
    assert.equal(isIPv4Mapped(""), false);
  });

  test("should return false for null or undefined", () => {
    assert.equal(isIPv4Mapped(null as unknown as string), false);
    assert.equal(isIPv4Mapped(undefined as unknown as string), false);
  });
});

