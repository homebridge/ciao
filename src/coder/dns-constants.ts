/* The values a DNS packet carries on the wire: its kind, its codes, and the types and classes of its questions and records.
 *
 * They are kept in a module that imports nothing, because every record module reads them while it loads. DNSPacket imports the records, so a record module that
 * read them from there would close a cycle at load time, and could run before they are set.
 */

export const OpCode = { // RFC 6895 2.2.
  QUERY: 0,
  // incomplete list
} as const;

export type OpCode = typeof OpCode[keyof typeof OpCode];

export const RCode = { // RFC 6895 2.3.
  NoError: 0,
  // incomplete list
} as const;

export type RCode = typeof RCode[keyof typeof RCode];

export const RType = { // RFC 1035 3.2.2.
  A: 1,
  CNAME: 5,
  PTR: 12,
  TXT: 16,
  AAAA: 28, // RFC 3596 2.1.
  SRV: 33, // RFC 2782
  OPT: 41, // RFC 6891
  NSEC: 47, // RFC 4034 4.
  // incomplete list
} as const;

export type RType = typeof RType[keyof typeof RType];

export const QType = { // RFC 1035 3.2.2. 3.2.3.
  A: 1,
  CNAME: 5,
  PTR: 12,
  TXT: 16,
  AAAA: 28, // RFC 3596 2.1.
  SRV: 33, // RFC 2782
  // OPT: 41, // RFC 6891
  NSEC: 47, // RFC 4034 4.
  ANY: 255,
  // incomplete list
} as const;

export type QType = typeof QType[keyof typeof QType];

export const RClass = { // RFC 1035 3.2.4.
  IN: 1, // the internet
  // incomplete list
} as const;

export type RClass = typeof RClass[keyof typeof RClass];

export const QClass = { // RFC 1035 3.2.4. 3.2.5.
  IN: 1, // the internet
  ANY: 255,
  // incomplete list
} as const;

export type QClass = typeof QClass[keyof typeof QClass];

export const PacketType = {
  QUERY: 0,
  RESPONSE: 1, // 16th bit set
} as const;

export type PacketType = typeof PacketType[keyof typeof PacketType];
