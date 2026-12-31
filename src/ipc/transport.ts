import { invoke as nativeInvoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import type { CommandArgs, CommandName, CommandResults, EngineEvent } from "./generated.ts";
import { IpcCommandError, ipcError } from "./errors.ts";
import { commandMismatch, wireMismatch } from "./validation.ts";
import manifest from "./command-manifest.json" with { type: "json" };

type Parameters<C extends CommandName> = {} extends CommandArgs[C]
  ? [args?: CommandArgs[C], options?: InvokeOptions]
  : [args: CommandArgs[C], options?: InvokeOptions];

export function checkedResponse<C extends CommandName>(command: C, response: unknown): CommandResults[C] {
  const error = commandMismatch(command, response, "CommandResults");
  if (error) throw new IpcCommandError("invalid_response", error, false, command);
  return response as CommandResults[C];
}

/** One attempt only. A retryable error never authorizes replaying a mutation. */
export async function invoke<C extends CommandName>(command: C, ...parameters: Parameters<C>): Promise<CommandResults[C]> {
  const [args, options] = parameters;
  try {
    const description = manifest[command];
    if (!description.raw && args && typeof args === "object") {
      const allowed = new Set(description.args.map((arg) => arg.name));
      if (Object.keys(args).some((key) => !allowed.has(key))) {
        throw new IpcCommandError("invalid_input", `${command}: unknown argument`, false, command);
      }
    }
    const error = commandMismatch(command, args ?? {}, "CommandArgs");
    if (error) throw new IpcCommandError("invalid_input", error, false, command);
    return checkedResponse(command, await nativeInvoke(command, args as InvokeArgs | undefined, options));
  } catch (error) {
    throw ipcError(error, command);
  }
}

export function engineEvent(payload: unknown): EngineEvent {
  const error = wireMismatch("EngineEvent", payload);
  if (error) throw new IpcCommandError("invalid_response", error);
  return payload as EngineEvent;
}

/** Apply native result validation/error normalization to matching preview endpoints. */
export function previewTransport<T extends object>(backend: T): T {
  return new Proxy(backend, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || typeof property !== "string") return value;
      const command = property.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase());
      if (!Object.prototype.hasOwnProperty.call(manifest, command)) return value;
      return async (...args: unknown[]) => {
        try {
          return checkedResponse(command as CommandName, await Reflect.apply(value, target, args));
        } catch (error) { throw ipcError(error, command); }
      };
    },
  });
}
