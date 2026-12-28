// Safe workspace file-path detection and resolution for clickable code spans
// and tool summaries in ConversationPane.

const KNOWN_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts",
  "rs", "py", "go", "java", "kt", "swift", "c", "h", "cc", "cpp", "hpp", "cs",
  "css", "scss", "less", "html", "xml", "svg", "vue", "svelte",
  "json", "jsonc", "toml", "yaml", "yml", "ini", "env",
  "md", "mdx", "txt", "sql", "sh", "bash", "zsh", "fish",
  "rb", "php", "dart", "lua", "zig", "lock", "conf", "cfg",
]);

const KNOWN_BASENAMES = new Set([
  "Cargo.toml",
  "Cargo.lock",
  "package.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
  "Dockerfile",
  "Makefile",
  "README.md",
  "LICENSE",
]);

export interface FilePathRef {
  path: string;
  line?: number;
}

export function parseWorkspacePathRef(raw: string): FilePathRef | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 260) return null;
  if (/[\s"'<>|*?`$;]/.test(trimmed)) return null;
  if (/^[a-zA-Z]+:\/\//.test(trimmed)) return null;

  // Optional trailing :L42, :42, :42-60, :42:10 or an open-ended Ollie read (:42-EOF).
  const lineMatch = /^(.*?):L?(\d+)(?:[-:]\d+|-EOF)?$/.exec(trimmed);
  const rawPath = (lineMatch ? lineMatch[1]! : trimmed).replace(/^\.\//, "");
  const line = lineMatch ? Number(lineMatch[2]) : undefined;

  if (!rawPath || rawPath.startsWith("/") || rawPath.startsWith("-")) return null;
  const segments = rawPath.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) return null;

  const base = segments[segments.length - 1]!;
  if (KNOWN_BASENAMES.has(base)) {
    return { path: rawPath, line };
  }

  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  if (!KNOWN_EXTENSIONS.has(ext)) return null;

  // Require either a directory slash or a clear non-numeric stem so tokens like "v1.2.ts" / "node.js" stay sane
  if (segments.length === 1 && /^\d+$/.test(base.slice(0, dot))) return null;

  return { path: rawPath, line };
}

export function extractFileRefFromSummary(summary: string): FilePathRef | null {
  if (!summary) return null;
  const trimmed = summary.trim();
  const direct = parseWorkspacePathRef(trimmed);
  if (direct) return direct;
  // Scan whitespace/punctuation-delimited tokens in short tool summaries
  for (const token of trimmed.split(/[\s,()[\]"']+/).slice(0, 12)) {
    const parsed = parseWorkspacePathRef(token);
    if (parsed && parsed.path.includes("/")) return parsed;
  }
  return null;
}

export function joinWorkspacePath(root: string, rel: string): string {
  const cleanRoot = root.replace(/[\\/]+$/, "");
  const cleanRel = rel.replace(/^[/\\]+/, "");
  const sep = cleanRoot.includes("\\") && !cleanRoot.includes("/") ? "\\" : "/";
  return `${cleanRoot}${sep}${cleanRel.replaceAll("/", sep)}`;
}
