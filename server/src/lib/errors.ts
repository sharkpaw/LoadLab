/** A user-facing error; the message and details are returned to the client as they are. */
export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) {
    super(message);
  }
}
