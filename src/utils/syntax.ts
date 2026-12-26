// Zero-dependency, XSS-safe lightweight syntax highlighter for Markdown code
// blocks and Git Diff lines. Strictly escapes every raw character before
// wrapping tokens in `<span class="tok-*">` elements.

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const EXT_TO_LANG: Record<string, string> = {
  ts: "ts",
  tsx: "ts",
  mts: "ts",
  cts: "ts",
  js: "js",
  jsx: "js",
  mjs: "js",
  cjs: "js",
  rs: "rust",
  py: "python",
  go: "go",
  java: "java",
  kt: "java",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "css",
  html: "html",
  xml: "html",
  svg: "html",
  sql: "sql",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  md: "markdown",
  diff: "diff",
  patch: "diff",
};

export function detectLanguageFromPath(filePath: string): string {
  const base = filePath.split("/").pop() ?? filePath;
  const dot = base.lastIndexOf(".");
  if (dot < 0) return "text";
  const ext = base.slice(dot + 1).toLowerCase();
  return EXT_TO_LANG[ext] ?? "text";
}

function normalizeLang(lang: string): string {
  const l = lang.trim().toLowerCase();
  if (["ts", "tsx", "typescript", "js", "jsx", "javascript", "mjs", "cjs"].includes(l)) return "js";
  if (["rs", "rust"].includes(l)) return "rust";
  if (["py", "python"].includes(l)) return "python";
  if (["go", "golang"].includes(l)) return "go";
  if (["c", "cpp", "c++", "h", "hpp", "java", "kotlin", "kt", "swift", "cs", "csharp"].includes(l)) return "c";
  if (["sh", "bash", "zsh", "shell"].includes(l)) return "bash";
  if (["json", "jsonc"].includes(l)) return "json";
  if (["css", "scss", "less"].includes(l)) return "css";
  if (["html", "xml", "svg"].includes(l)) return "html";
  if (["sql"].includes(l)) return "sql";
  if (["yaml", "yml", "toml", "ini"].includes(l)) return "config";
  return "text";
}

const KEYWORDS: Record<string, Set<string>> = {
  js: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue",
    "default", "delete", "do", "else", "enum", "export", "extends", "false",
    "finally", "for", "from", "function", "if", "implements", "import", "in",
    "instanceof", "interface", "let", "new", "null", "of", "private", "protected",
    "public", "readonly", "return", "static", "super", "switch", "this", "throw",
    "true", "try", "type", "typeof", "undefined", "var", "void", "while", "yield", "as",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else",
    "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop",
    "match", "mod", "move", "mut", "pub", "ref", "return", "self", "Self", "static",
    "struct", "super", "trait", "true", "type", "unsafe", "use", "where", "while",
    "Some", "None", "Ok", "Err",
  ]),
  python: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue", "def",
    "del", "elif", "else", "except", "False", "finally", "for", "from", "global",
    "if", "import", "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass",
    "raise", "return", "True", "try", "while", "with", "yield", "self",
  ]),
  go: new Set([
    "break", "case", "chan", "const", "continue", "default", "defer", "else",
    "fallthrough", "false", "for", "func", "go", "goto", "if", "import", "interface",
    "map", "nil", "package", "range", "return", "select", "struct", "switch", "true",
    "type", "var",
  ]),
  c: new Set([
    "auto", "bool", "break", "case", "catch", "char", "class", "const", "continue",
    "default", "delete", "do", "double", "else", "enum", "extern", "false", "final",
    "float", "for", "if", "import", "inline", "int", "interface", "let", "long",
    "namespace", "new", "null", "nullptr", "override", "package", "private",
    "protected", "public", "return", "short", "signed", "sizeof", "static", "struct",
    "switch", "template", "this", "throw", "true", "try", "typedef", "typename",
    "unsigned", "using", "val", "var", "virtual", "void", "volatile", "while",
  ]),
  bash: new Set([
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "case",
    "esac", "function", "return", "local", "export", "readonly", "set", "unset",
    "true", "false", "exit", "echo", "cd", "git", "cargo", "pnpm", "npm", "node",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
    "CREATE", "TABLE", "INDEX", "DROP", "ALTER", "JOIN", "LEFT", "RIGHT", "INNER",
    "OUTER", "ON", "GROUP", "BY", "ORDER", "ASC", "DESC", "LIMIT", "OFFSET", "AS",
    "AND", "OR", "NOT", "NULL", "IS", "IN", "PRIMARY", "KEY", "FOREIGN", "REFERENCES",
    "DISTINCT", "HAVING", "UNION", "ALL", "CASE", "WHEN", "THEN", "ELSE", "END",
  ]),
};

function wrap(cls: string, text: string): string {
  return `<span class="${cls}">${escapeHtml(text)}</span>`;
}

// Unified single-pass regex per language family for fast O(n) tokenization
const CODE_TOKEN_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|--[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(@[A-Za-z_]\w*|#\[[^\]]+\])|\b(0x[0-9a-fA-F_]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|\b([A-Za-z_]\w*)\b/g;

const HTML_TOKEN_RE =
  /(<!--[\s\S]*?-->)|(<\/?[A-Za-z][\w:-]*)|(\s+[A-Za-z_:][\w:.-]*(?==))|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;

const CSS_TOKEN_RE =
  /(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[a-z-]+|--[a-zA-Z0-9_-]+)|([#.]?[a-zA-Z_-][\w-]*(?=\s*:))|(\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|ms|s|deg|ch)?\b|#[0-9a-fA-F]{3,8}\b)/g;

const CONFIG_TOKEN_RE =
  /(#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|^(\s*\[[^\]]+\])|^(\s*[\w.-]+(?=\s*[:=]))|\b(true|false|null|\d+(?:\.\d+)?)\b/gm;

const MAX_HIGHLIGHT_CHARS = 65_536;

export function highlightCodeHtml(code: string, rawLang: string): string {
  if (!code) return "";
  if (code.length > MAX_HIGHLIGHT_CHARS) return escapeHtml(code);
  const lang = normalizeLang(rawLang);
  if (lang === "text") return escapeHtml(code);

  if (lang === "html") {
    return highlightWithRegex(code, HTML_TOKEN_RE, (m) => {
      if (m[1]) return wrap("tok-com", m[1]);
      if (m[2]) return wrap("tok-kw", m[2]);
      if (m[3]) return wrap("tok-attr", m[3]);
      if (m[4]) return wrap("tok-str", m[4]);
      return escapeHtml(m[0]);
    });
  }

  if (lang === "css") {
    return highlightWithRegex(code, CSS_TOKEN_RE, (m) => {
      if (m[1]) return wrap("tok-com", m[1]);
      if (m[2]) return wrap("tok-str", m[2]);
      if (m[3]) return wrap("tok-attr", m[3]);
      if (m[4]) return wrap("tok-fn", m[4]);
      if (m[5]) return wrap("tok-num", m[5]);
      return escapeHtml(m[0]);
    });
  }

  if (lang === "config") {
    return highlightWithRegex(code, CONFIG_TOKEN_RE, (m) => {
      if (m[1]) return wrap("tok-com", m[1]);
      if (m[2]) return wrap("tok-str", m[2]);
      if (m[3]) return wrap("tok-type", m[3]);
      if (m[4]) return wrap("tok-attr", m[4]);
      if (m[5]) return wrap(m[5] === "true" || m[5] === "false" || m[5] === "null" ? "tok-kw" : "tok-num", m[5]);
      return escapeHtml(m[0]);
    });
  }

  if (lang === "json") {
    const jsonRe = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|\b(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g;
    return highlightWithRegex(code, jsonRe, (m) => {
      if (m[1]) return m[2] ? wrap("tok-attr", m[1]) + escapeHtml(m[2]) : wrap("tok-str", m[1]);
      if (m[3]) return wrap("tok-kw", m[3]);
      if (m[4]) return wrap("tok-num", m[4]);
      return escapeHtml(m[0]);
    });
  }

  const kwSet = KEYWORDS[lang];
  const usesHashComment = lang === "python" || lang === "bash";
  const usesDashComment = lang === "sql";

  return highlightWithRegex(code, CODE_TOKEN_RE, (m, index, src) => {
    if (m[1]) {
      const comment = m[1];
      if (comment.startsWith("#") && !usesHashComment) {
        return escapeHtml(comment);
      }
      if (comment.startsWith("--") && !usesDashComment) {
        return escapeHtml(comment);
      }
      return wrap("tok-com", comment);
    }
    if (m[2]) {
      // Avoid coloring Rust lifetimes like `'a` as strings
      if (lang === "rust" && m[2].startsWith("'") && m[2].length > 4 && !m[2].startsWith("'\\")) {
        return escapeHtml(m[2]);
      }
      return wrap("tok-str", m[2]);
    }
    if (m[3]) return wrap("tok-attr", m[3]);
    if (m[4]) return wrap("tok-num", m[4]);
    if (m[5]) {
      const word = m[5];
      if (kwSet && (kwSet.has(word) || (lang === "sql" && kwSet.has(word.toUpperCase())))) {
        return wrap("tok-kw", word);
      }
      const nextChar = src[index + word.length];
      if (nextChar === "(") return wrap("tok-fn", word);
      if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) return wrap("tok-type", word);
      return escapeHtml(word);
    }
    return escapeHtml(m[0]);
  });
}

function highlightWithRegex(
  src: string,
  re: RegExp,
  render: (match: RegExpExecArray, index: number, full: string) => string
): string {
  re.lastIndex = 0;
  let out = "";
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(src)) !== null) {
    if (match.index > last) {
      out += escapeHtml(src.slice(last, match.index));
    }
    out += render(match, match.index, src);
    last = match.index + match[0].length;
    if (match[0].length === 0) re.lastIndex++;
  }
  if (last < src.length) {
    out += escapeHtml(src.slice(last));
  }
  return out;
}
