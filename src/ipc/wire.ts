import type { JsonValue, QueueEntry as WireQueueEntry, SendMessageInput as WireMessage } from "./generated.ts";
import type { QueueEntry, SendMessageInput } from "./types.ts";

/** Opaque tool details are not necessarily objects. Check before inspecting them. */
export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The preview crosses the same JSON serialization boundary as native IPC. */
export function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/** Null and omission are equivalent only for these non-patch input fields.
 * Preserve explicit null for model/effort/speed patches and credential pins. */
export function messageFromWire(input: WireMessage): SendMessageInput {
  return {
    ...input,
    agentId: input.agentId ?? undefined,
    executionMode: input.executionMode ?? undefined,
    projectReadVersion: input.projectReadVersion ?? undefined,
    editFromSeq: input.editFromSeq ?? undefined,
    ollieSkill: input.ollieSkill ?? undefined,
    attachments: input.attachments ?? [],
  };
}

export function queueFromWire(entry: WireQueueEntry): QueueEntry {
  return { ...entry, input: messageFromWire(entry.input) };
}
