import contract from "./contract-schema.json" with { type: "json" };

type Shape = "string" | "number" | "boolean" | "null" | "void" | "unknown" | "binary" |
{ ref: string; } | { literal: unknown; } | { array: Shape; } | { tuple: Shape[]; } |
{ union: Shape[]; } | { all: Shape[]; } |
{ object: Record<string, { shape: Shape; optional?: boolean; }>; additional?: Shape; };
// The generator checks this table and every reference; JSON imports otherwise
// widen string literals and synthesize optional union members in TypeScript.
const shapes = contract.types as unknown as Record<string, Shape>;
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

/** Only schema paths are returned, never argument values, prompts or credentials. */
function inspect(shape: Shape, value: unknown, path: string, depth: number, budget: { left: number; }): string | null {
  if (depth > 64 || --budget.left < 0) return `${path}: validation limit exceeded`;
  if (typeof shape === "string") {
    if (shape === "unknown") return null;
    if (shape === "void") return value === undefined || value === null ? null : `${path}: expected empty result`;
    if (shape === "null") return value === null ? null : `${path}: expected null`;
    if (shape === "binary") return value instanceof Uint8Array || value instanceof ArrayBuffer ? null : `${path}: expected bytes`;
    return typeof value === shape && (shape !== "number" || Number.isFinite(value))
      ? null : `${path}: expected ${shape}`;
  }
  if ("ref" in shape) {
    const target = shapes[shape.ref];
    return target ? inspect(target, value, path, depth + 1, budget) : `${path}: unknown wire type`;
  }
  if ("literal" in shape) return value === shape.literal ? null : `${path}: unexpected discriminator`;
  if ("union" in shape) {
    for (const branch of shape.union) if (!inspect(branch, value, path, depth + 1, budget)) return null;
    return `${path}: no matching wire variant`;
  }
  if ("all" in shape) {
    for (const branch of shape.all) {
      const error = inspect(branch, value, path, depth + 1, budget);
      if (error) return error;
    }
    return null;
  }
  if ("array" in shape || "tuple" in shape) {
    if (!Array.isArray(value)) return `${path}: expected array`;
    if ("tuple" in shape && value.length !== shape.tuple.length) return `${path}: incorrect tuple length`;
    for (let i = 0;i < value.length;i++) {
      const child = "array" in shape ? shape.array : shape.tuple[i]!;
      const error = inspect(child, value[i], `${path}[${i}]`, depth + 1, budget);
      if (error) return error;
    }
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${path}: expected object`;
  const record = value as Record<string, unknown>;
  for (const [key, property] of Object.entries(shape.object)) {
    if (!own(record, key) || record[key] === undefined) {
      if (property.optional) continue;
      return `${path}.${key}: required field missing`;
    }
    const error = inspect(property.shape, record[key], `${path}.${key}`, depth + 1, budget);
    if (error) return error;
  }
  if (shape.additional) {
    for (const key of Object.keys(record)) {
      // JSON serialization omits undefined object members.
      if (own(shape.object, key) || record[key] === undefined) continue;
      const error = inspect(shape.additional, record[key], `${path}[*]`, depth + 1, budget);
      if (error) return error;
    }
  }
  return null;
}

export function wireMismatch(type: string, value: unknown): string | null {
  const shape = shapes[type];
  return shape ? inspect(shape, value, type, 0, { left: 10_000_000 }) : `Unknown wire type: ${type}`;
}

export function commandMismatch(command: string, value: unknown, direction: "CommandArgs" | "CommandResults") {
  const table = shapes[direction];
  if (!table || typeof table === "string" || !("object" in table)) return "Missing IPC command schema";
  const shape = table.object[command]?.shape;
  if (!shape) return "Unknown IPC command";
  return inspect(shape, value, command, 0, { left: 10_000_000 });
}
