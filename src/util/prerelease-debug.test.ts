import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { prereleaseDebugNamespaces } from "./prerelease-debug.ts";

describe("prereleaseDebugNamespaces", () => {
  describe("on a stable build", () => {
    for (const debugEnv of [undefined, "", "express:*", "ciao:*"]) {
      it(`never enables anything, whatever DEBUG is (${JSON.stringify(debugEnv)})`, () => {
        assert.equal(prereleaseDebugNamespaces("1.3.11", debugEnv, false), null);
      });
    }
  });

  describe("on a beta build", () => {
    it("enables ciao's namespaces when DEBUG is unset", () => {
      assert.equal(prereleaseDebugNamespaces("1.3.11-beta.2", undefined, false), "ciao:*");
    });

    // Regression (homebridge/ciao#72): the old guard was `if (!debug)`, and an empty
    // string is falsy, so `DEBUG=` was indistinguishable from DEBUG being unset. A
    // consumer pinning a beta had no way to decline the output - and since the enable
    // covers the namespaces the probe/announce retries log to, they could not get a
    // quiet console, nor verify they would get one on the stable release.
    it("treats an explicitly empty DEBUG as an opt-out", () => {
      assert.equal(prereleaseDebugNamespaces("1.3.11-beta.2", "", false), null);
    });

    it("appends to an existing DEBUG rather than replacing it", () => {
      assert.equal(prereleaseDebugNamespaces("1.3.11-beta.2", "express:*", false), "express:*,ciao:*");
    });

    it("leaves DEBUG alone when it already asks for ciao", () => {
      assert.equal(prereleaseDebugNamespaces("1.3.11-beta.2", "ciao:Responder", false), null);
    });
  });

  describe("under bonjour conformance testing", () => {
    it("enables ciao's namespaces on a stable build too", () => {
      assert.equal(prereleaseDebugNamespaces("1.3.11", undefined, true), "ciao:*");
    });

    it("still honours an explicit opt-out", () => {
      assert.equal(prereleaseDebugNamespaces("1.3.11", "", true), null);
    });
  });
});
