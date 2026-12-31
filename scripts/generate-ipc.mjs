import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("..", import.meta.url));
const check = process.argv.includes("--check");
const result = spawnSync("cargo", [
  "run", "--locked", "-p", "ollie-desktop", "--features", "bindings", "--example", "ipc_bindings",
  "--", ...(check ? ["--check"] : []),
], { cwd: root, stdio: "inherit" });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

// Rust/serde is interpreted by ts-rs. This pass only turns its TypeScript JSON
// shapes into a small runtime validator table; unsupported syntax fails closed.
const source = ts.createSourceFile("generated.ts",
  readFileSync(new URL("../src/ipc/generated.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest, true);

function shape(node) {
  const primitives = new Map([
    [ts.SyntaxKind.StringKeyword, "string"], [ts.SyntaxKind.NumberKeyword, "number"],
    [ts.SyntaxKind.BooleanKeyword, "boolean"], [ts.SyntaxKind.UnknownKeyword, "unknown"],
    [ts.SyntaxKind.VoidKeyword, "void"], [ts.SyntaxKind.UndefinedKeyword, "void"],
  ]);
  if (primitives.has(node.kind)) return primitives.get(node.kind);
  if (ts.isParenthesizedTypeNode(node)) return shape(node.type);
  if (ts.isUnionTypeNode(node)) return { union: node.types.map(shape) };
  if (ts.isIntersectionTypeNode(node)) return { all: node.types.map(shape) };
  if (ts.isArrayTypeNode(node)) return { array: shape(node.elementType) };
  if (ts.isTupleTypeNode(node)) return { tuple: node.elements.map(shape) };
  if (ts.isLiteralTypeNode(node)) {
    const literal = node.literal;
    if (ts.isStringLiteral(literal)) return { literal: literal.text };
    if (ts.isNumericLiteral(literal)) return { literal: Number(literal.text) };
    if (literal.kind === ts.SyntaxKind.NullKeyword) return "null";
    if (literal.kind === ts.SyntaxKind.TrueKeyword) return { literal: true };
    if (literal.kind === ts.SyntaxKind.FalseKeyword) return { literal: false };
  }
  if (ts.isTypeReferenceNode(node)) {
    const name = node.typeName.getText(source);
    if (["Array", "ReadonlyArray"].includes(name)) return { array: shape(node.typeArguments[0]) };
    if (["Uint8Array", "ArrayBuffer"].includes(name)) return "binary";
    if (name === "Record" && node.typeArguments[0].kind === ts.SyntaxKind.StringKeyword) {
      return { object: {}, additional: shape(node.typeArguments[1]) };
    }
    if (!node.typeArguments?.length) return { ref: name };
  }
  if (ts.isMappedTypeNode(node) && node.typeParameter.constraint.kind === ts.SyntaxKind.StringKeyword) {
    return { object: {}, additional: shape(node.type) };
  }
  if (ts.isTypeLiteralNode(node) || ts.isInterfaceDeclaration(node)) {
    const object = {};
    let additional;
    for (const member of node.members) {
      if (ts.isPropertySignature(member)) {
        const name = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
          ? member.name.text : undefined;
        if (!name || !member.type) throw new Error("Unsupported IPC property");
        object[name] = { shape: shape(member.type), ...(member.questionToken ? { optional: true } : {}) };
      } else if (ts.isIndexSignatureDeclaration(member)) {
        additional = shape(member.type);
      } else throw new Error("Unsupported IPC member: " + member.getText(source));
    }
    const own = { object, ...(additional ? { additional } : {}) };
    if (node.heritageClauses?.length) throw new Error("Unexpected generated interface inheritance");
    return own;
  }
  throw new Error("Unsupported generated IPC type: " + node.getText(source));
}

const types = {};
for (const node of source.statements) {
  if (ts.isTypeAliasDeclaration(node) && node.name.text !== "CommandName") types[node.name.text] = shape(node.type);
  if (ts.isInterfaceDeclaration(node) && node.name.text !== "PreviewApi") types[node.name.text] = shape(node);
}
function checkReferences(value) {
  if (!value || typeof value !== "object") return;
  if (value.ref && !types[value.ref]) throw new Error("Unknown generated IPC reference: " + value.ref);
  for (const child of Object.values(value)) checkReferences(child);
}
checkReferences(types);
const content = JSON.stringify({ version: 1, types }, null, 2) + "\n";
const file = new URL("../src/ipc/contract-schema.json", import.meta.url);
if (check) {
  if (readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== content) throw new Error("IPC runtime schema is stale. Run pnpm generate:ipc.");
} else writeFileSync(file, content);
console.log(`${check ? "Checked" : "Generated"} runtime schemas for ${Object.keys(types).length} wire types.`);
