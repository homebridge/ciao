// name equality checks according to RFC 1035 3.1

// This pattern has no g flag, as one with it goes on where it last matched the next time it is tested.
const capital = /[A-Z]/;
// A run of ASCII characters, written as anything but the characters past them.
const asciiRun = /[^\u0080-\uffff]+/g;

/**
 * Lowers the letters "A" to "Z" of a name and no others: names compare without regard to the case of those alone (RFC 6762 16). Most names hold no capital and are
 * handed back as they are.
 */
export function dnsLowerCase(value: string): string {
  return capital.test(value)? value.replace(asciiRun, run => run.toLowerCase()): value;
}
