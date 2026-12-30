/**
 * Works out which debug namespaces a beta version turns on for itself.
 *
 * A beta turns ciao's own debug output on, so a bug report comes with the log it needs and nobody has to ask for one. A `DEBUG` of `-ciao:*` is the way to decline
 * it, by itself or after the names of others, and it works whatever loaded the `debug` package first: it holds the word "ciao", so it is left alone here, and
 * `debug` turns off a name that a `-` stands ahead of.
 *
 * An empty value declines the output as well, but only where ciao is the first to load `debug`, which deletes an empty `DEBUG` from the environment as it loads.
 * From then on the value reads as one that was never set.
 *
 * @param version - The version of the running package.
 * @param debugEnv - The raw `DEBUG` environment variable, undefined when unset.
 * @param conformanceTesting - Whether `BCT` is set (Bonjour Conformance Test), which has any version act as a beta does.
 * @returns The namespaces to pass to `debug`'s `enable`, or null to leave it alone.
 */
export function prereleaseDebugNamespaces(
  version: string,
  debugEnv: string | undefined,
  conformanceTesting: boolean,
): string | null {
  if (!version.includes("beta") && !conformanceTesting) {
    return null;
  }

  // Nothing is configured, so ours is turned on.
  if (debugEnv === undefined) {
    return "ciao:*";
  }

  // The variable is set and holds nothing, which declines the output.
  if (debugEnv === "") {
    return null;
  }

  // The setting says of ours whether it is on or off, so it is left alone.
  if (debugEnv.includes("ciao")) {
    return null;
  }

  return `${debugEnv},ciao:*`;
}
