export const ERR_INTERFACE_NOT_FOUND = "ERR_INTERFACE_NOT_FOUND";
export const ERR_MALFORMED_PACKET = "ERR_MALFORMED_PACKET";
export const ERR_NAME_LIMIT_EXCEEDED = "ERR_NAME_LIMIT_EXCEEDED";

export class InterfaceNotFoundError extends Error {

  constructor(message: string) {
    super(message);
    this.name = ERR_INTERFACE_NOT_FOUND;
  }

}

/**
 * Thrown for something a received packet holds that cannot be read, such as a name whose pointer leads ahead. What that costs, a record or its whole packet, is for the
 * reader that catches it to say. It is no assertion error: an assertion states what ciao itself has to hold to and reads its own stack as it is made, while what another
 * host sends is no fault of ciao's and is refused as part of reading the network.
 */
export class MalformedPacketError extends Error {

  constructor(message: string) {
    super(message);
    this.name = ERR_MALFORMED_PACKET;
  }

}

/**
 * Thrown when a name in a received packet goes beyond the limits a valid name has. It ends the reading of the packet, instead of costing just the record the name is in.
 * Whether a name keeps to the limits depends on the labels and the pointers that led to it, so it is not remembered as one that cannot be read, and each later record
 * could have the same name read again by another way.
 */
export class NameLimitExceededError extends Error {

  constructor(message: string) {
    super(message);
    this.name = ERR_NAME_LIMIT_EXCEEDED;
  }

}

/**
 * The message of a caught value: the message of an Error, and the text of anything else, as a throw may carry any value.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error? error.message: String(error);
}

/**
 * The stack trace of a caught value, for a log line: the stack of an Error, its message where it holds no stack, and the text of anything else.
 */
export function errorStack(error: unknown): string {
  return error instanceof Error? error.stack ?? error.message: String(error);
}

/**
 * A caught value as an Error, for a callback, a rejection or a result that carries one: an Error as it is, and anything else as an Error with its text for a
 * message.
 */
export function toError(error: unknown): Error {
  return error instanceof Error? error: new Error(String(error));
}
