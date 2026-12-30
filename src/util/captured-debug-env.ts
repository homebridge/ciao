/**
 * The value of `DEBUG` as it stood before ciao loaded the `debug` package.
 *
 * As it loads, `debug` deletes an empty `DEBUG` from the environment, and from then on nothing in the process tells it from one that was never set. An empty value
 * declines the debug output of a beta version (see `prerelease-debug.ts`), so it has to be read ahead of that. `src/index.ts` therefore imports this module before
 * `debug`, and the import-order test in `captured-debug-env.test.ts` holds the order, as nothing else would show that it changed.
 *
 * Where another module loaded `debug` before ciao, an empty value is gone already and reads as undefined here.
 */
export const capturedDebugEnv: string | undefined = process.env.DEBUG;
