import type { IpcError, IpcErrorCode } from "./generated.ts";
import { wireMismatch } from "./validation.ts";

export class IpcCommandError extends Error {
  readonly code: IpcErrorCode;
  readonly retryable: boolean;
  readonly command?: string;

  constructor(code: IpcErrorCode, message: string, retryable = false, command?: string) {
    super(message);
    this.name = "IpcCommandError";
    this.code = code;
    this.retryable = retryable;
    this.command = command;
  }
  override toString() { return this.message; }
}

export function ipcError(error: unknown, command?: string): IpcCommandError {
  if (error instanceof IpcCommandError) return error;
  if (error && typeof error === "object" && "code" in error) {
    if (!wireMismatch("IpcError", error)) {
      const wire = error as IpcError;
      return new IpcCommandError(wire.code, wire.message, wire.retryable, command);
    }
    return new IpcCommandError("invalid_response", "Malformed IPC error envelope", false, command);
  }
  // Legacy hosts and third-party plugins may still reject with strings.
  // Their wording is never used to infer cancellation or permission grants.
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "Unexpected IPC failure";
  return new IpcCommandError("unknown", message, false, command);
}

export const isCancelled = (error: unknown) => ipcError(error).code === "cancelled";
export const errorMessage = (error: unknown) => ipcError(error).message;
