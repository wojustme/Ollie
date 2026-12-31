import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

let registered = false;
export function registerTestModules() {
  if (registered) return;
  registered = true;
  registerHooks({
    resolve(specifier, context, next) {
      try { return next(specifier, context); }
      catch (error) {
        if (context.parentURL && (specifier.startsWith("./") || specifier.startsWith("../"))) {
          for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
            const candidate = new URL(specifier + suffix, context.parentURL);
            if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
          }
        }
        throw error;
      }
    },
    load(url, context, next) {
      if (!url.endsWith(".tsx")) return next(url, context);
      return {
        format: "module", shortCircuit: true,
        source: ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
          compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        }).outputText,
      };
    },
  });
}

export function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export async function settle() {
  // Flush promise continuations without real clocks, network or model services.
  for (let i = 0; i < 12; i++) await Promise.resolve();
}
