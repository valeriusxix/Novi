/** An error to answer a client with. Its message is shown to them, so it must not carry anything internal. */
export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export type Log = (message: string) => void
