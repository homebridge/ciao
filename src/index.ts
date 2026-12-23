// ⚠️ MUST stay above the `debug` import: loading `debug` deletes an empty DEBUG from
// the environment, so the value has to be read before that happens. Pinned by the
// import-order test in util/captured-debug-env.test.ts (homebridge/ciao#72).
import { capturedDebugEnv } from "./util/captured-debug-env.ts";
import createDebug from "debug";
import { prereleaseDebugNamespaces } from "./util/prerelease-debug.ts";

// The built package is a CommonJS module and reads its version here. The source runs as an ES module, which has no `require` of its own, and reports no version.
// Under `node -e` and in the REPL, Node defines a global `require` that reads the path from the working directory, so importing the source from the root fails there.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const version: string = typeof require === "undefined" ? "" : require("../package.json").version;
// enable debug output if beta version or running bonjour conformance testing,
// unless DEBUG is explicitly set to empty to decline it
const prereleaseNamespaces = prereleaseDebugNamespaces(version, capturedDebugEnv, !!process.env.BCT);
if (prereleaseNamespaces) {
  createDebug.enable(prereleaseNamespaces);
}

import "./coder/records/index.ts";
import type { ResponderOptions } from "./Responder.ts";
import { Responder } from "./Responder.ts";

export * from "./CiaoService.ts";
export * from "./Responder.ts";
export type { MDNSServerOptions } from "./MDNSServer.ts";
export { Protocol } from "./Protocol.ts";

function printInitInfo() {
  const debug = createDebug("ciao:init");
  debug("Loading ciao v" + version + "...");
}
printInitInfo();

/**
 * This method is used to get a responder for the provided (optional) set of options.
 *
 * Ciao tries to create as few Responder instances as possible.
 * Thus, it will share the same Responder instance for the same set of options.
 *
 * @param options - If specified, the options will be passed to the underlying mdns server.
 * @returns A Responder instance for the given options. Might be shared with others using the same options.
 */
export function getResponder(options?: ResponderOptions): Responder {
  return Responder.getResponder(options);
}

export default  {
  getResponder: getResponder,
};
