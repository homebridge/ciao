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

    // An empty string is falsy, as undefined is, so the two have to be told apart by comparison: a DEBUG that is not set turns the output on.
    it("treats an explicitly empty DEBUG as an opt-out", () => {
      assert.equal(prereleaseDebugNamespaces("1.3.11-beta.2", "", false), null);
    });

    it("appends to an existing DEBUG rather than replacing it", () => {
      assert.equal(prereleaseDebugNamespaces("1.3.11-beta.2", "express:*", false), "express:*,ciao:*");
    });

    it("leaves DEBUG alone when it already asks for ciao", () => {
      assert.equal(prereleaseDebugNamespaces("1.3.11-beta.2", "ciao:Responder", false), null);
    });

    for (const debugEnv of [ "-ciao:*", "express:*,-ciao:*" ]) {
      it("leaves DEBUG alone when it declines the output with " + debugEnv, () => {
        assert.equal(prereleaseDebugNamespaces("1.3.11-beta.2", debugEnv, false), null);
      });
    }
  });

  describe("under bonjour conformance testing", () => {
    it("enables ciao's namespaces on a stable build too", () => {
      assert.equal(prereleaseDebugNamespaces("1.3.11", undefined, true), "ciao:*");
    });

    it("still honors an explicit opt-out", () => {
      assert.equal(prereleaseDebugNamespaces("1.3.11", "", true), null);
    });

    for (const debugEnv of [ "-ciao:*", "express:*,-ciao:*" ]) {
      it("leaves DEBUG alone on any version when it declines the output with " + debugEnv, () => {
        assert.deepEqual([ "1.3.11", "1.3.11-beta.2" ].map(version => prereleaseDebugNamespaces(version, debugEnv, true)), [ null, null ]);
      });
    }
  });
});
