import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DNSLabelCoder } from "../coder/DNSLabelCoder.ts";
import { escapeLabel, splitLabels, splitRelativeName, wireLength } from "./dns-labels.ts";

// Names in presentation form, the raw labels each splits into, and the presentation form those labels escape back into, which is the name itself for
// every spelling the escape produces and the canonical spelling for an escape of another character.
const names: [string, string[], string][] = [
  ["My Device._hap._tcp.local.", ["My Device", "_hap", "_tcp", "local", ""], "My Device._hap._tcp.local."],
  ["Mr\\. Coffee._hap._tcp.local.", ["Mr. Coffee", "_hap", "_tcp", "local", ""], "Mr\\. Coffee._hap._tcp.local."],
  ["Foo\\\\Bar._hap._tcp.local.", ["Foo\\Bar", "_hap", "_tcp", "local", ""], "Foo\\\\Bar._hap._tcp.local."],
  ["A\\.B\\\\C.local.", ["A.B\\C", "local", ""], "A\\.B\\\\C.local."],
  ["\\.start.local.", [".start", "local", ""], "\\.start.local."],
  ["end\\..local.", ["end.", "local", ""], "end\\..local."],
  ["a\\Xb.local.", ["aXb", "local", ""], "aXb.local."],
];

describe("dns-labels", () => {
  describe("splitLabels", () => {
    for (const [ name, labels, escaped ] of names) {
      it(`should split ${name} into its raw labels and escape them back`, () => {
        assert.deepEqual(splitLabels(name), labels);
        assert.equal(splitLabels(name).map(escapeLabel).join("."), escaped);
      });
    }

    it("should refuse a name ending with an escaped dot", () => {
      assert.throws(() => splitLabels("a\\."), /escaped dot/);
    });
  });

  describe("splitRelativeName", () => {
    for (const [ name, labels ] of [
      ["foo\\", ["foo"]],
      ["a\\.", ["a."]],
      ["a\\\\", ["a\\"]],
      ["a.b", ["a", "b"]],
      ["a.", ["a", ""]],
    ] satisfies [string, string[]][]) {
      it(`should split ${name} into the raw labels ${JSON.stringify(labels)}`, () => {
        assert.deepEqual(splitRelativeName(name), labels);
      });
    }
  });

  describe("escapeLabel", () => {
    it("should escape each dot and backslash and leave any other label as it is", () => {
      assert.equal(escapeLabel("Mr. Coffee"), "Mr\\. Coffee");
      assert.equal(escapeLabel("a\\b.c"), "a\\\\b\\.c");
      assert.equal(escapeLabel("Living Room"), "Living Room");
    });
  });

  describe("wireLength", () => {
    for (const name of names.map(([name]) => name)) {
      it(`should equal the coder's uncompressed length for ${name}`, () => {
        assert.equal(wireLength(splitLabels(name)), new DNSLabelCoder().getUncompressedNameLength(name));
      });
    }
  });
});
