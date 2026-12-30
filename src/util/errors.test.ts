import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ERR_INTERFACE_NOT_FOUND,
  ERR_MALFORMED_PACKET,
  ERR_NAME_LIMIT_EXCEEDED,
  errorMessage,
  errorStack,
  InterfaceNotFoundError,
  MalformedPacketError,
  NameLimitExceededError,
} from "./errors.ts";

describe("errors", () => {

  it("should name an InterfaceNotFoundError by its exported code", () => {
    assert.equal(new InterfaceNotFoundError("socket gone").name, ERR_INTERFACE_NOT_FOUND);
  });

  it("should name a MalformedPacketError by its exported code", () => {
    assert.equal(new MalformedPacketError("pointer leads ahead").name, ERR_MALFORMED_PACKET);
  });

  it("should name a NameLimitExceededError by its exported code", () => {
    assert.equal(new NameLimitExceededError("name too long").name, ERR_NAME_LIMIT_EXCEEDED);
  });

  it("should read the message of an Error, and the text of any other thrown value", () => {
    assert.equal(errorMessage(new Error("socket gone")), "socket gone");
    assert.equal(errorMessage("a thrown string"), "a thrown string");
    assert.equal(errorMessage(undefined), "undefined");
  });

  it("should read the stack of an Error, its message where it holds no stack, and the text of any other thrown value", () => {
    const error = new Error("socket gone");

    assert.equal(errorStack(error), error.stack);

    error.stack = undefined;
    assert.equal(errorStack(error), "socket gone");
    assert.equal(errorStack(42), "42");
  });

});
