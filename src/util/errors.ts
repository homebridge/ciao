export const ERR_INTERFACE_NOT_FOUND = "ERR_INTERFACE_NOT_FOUND";
export const ERR_NAME_LIMIT_EXCEEDED = "ERR_NAME_LIMIT_EXCEEDED";

export class InterfaceNotFoundError extends Error {

  constructor(message: string) {
    super(message);
    this.name = ERR_INTERFACE_NOT_FOUND;
  }

}

/**
 * Thrown when a name in a received packet goes beyond the limits a valid name has.
 * Such a packet is dropped as a whole, instead of skipping just the record the name is in.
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
