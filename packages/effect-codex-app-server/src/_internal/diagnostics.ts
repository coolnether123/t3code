const ANSI_ESCAPE_CHAR = String.fromCharCode(27);
const ANSI_ESCAPE_REGEX = new RegExp(
  `(?:${ANSI_ESCAPE_CHAR}\\[|${String.fromCharCode(155)})[0-9;]*[A-Za-z]`,
  "g",
);
const CONTROL_CHARACTER_REGEX = new RegExp(
  String.raw`[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]`,
  "g",
);

export const CODEX_APP_SERVER_STDERR_MAX_CHARS = 8_192;

const AUTHORIZATION_KEY_PATTERN = String.raw`(?:["'])?\b(?:proxy[-_ ]?authorization|authorization)\b(?:["'])?`;

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    new RegExp(`(${AUTHORIZATION_KEY_PATTERN}\\s*[:=]\\s*)"(?:\\\\.|[^"\\\\\\r\\n])*"`, "giu"),
    '$1"[REDACTED]"',
  ],
  [
    new RegExp(`(${AUTHORIZATION_KEY_PATTERN}\\s*[:=]\\s*)'(?:\\\\.|[^'\\\\\\r\\n])*'`, "giu"),
    "$1'[REDACTED]'",
  ],
  [
    new RegExp(`(${AUTHORIZATION_KEY_PATTERN}\\s*[:=]\\s*)([^"'\\r\\n][^\\r\\n]*)`, "giu"),
    "$1[REDACTED]",
  ],
  [
    /((?:["'])?\b(?:[a-z0-9]+[-_])*(?:api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|token|cookie|set[-_]?cookie|password|passwd|secret|credential)\b(?:["'])?\s*[:=]\s*)"[^"]*"/giu,
    '$1"[REDACTED]"',
  ],
  [
    /((?:["'])?\b(?:[a-z0-9]+[-_])*(?:api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|token|cookie|set[-_]?cookie|password|passwd|secret|credential)\b(?:["'])?\s*[:=]\s*)'[^']*'/giu,
    "$1'[REDACTED]'",
  ],
  [
    /((?:["'])?\b(?:[a-z0-9]+[-_])*(?:api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|token|cookie|set[-_]?cookie|password|passwd|secret|credential)\b(?:["'])?\s*[:=]\s*)([^"'\s,;][^\s,;]*)/giu,
    "$1[REDACTED]",
  ],
  [/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]"],
];

export function sanitizeCodexDiagnosticText(value: string): string {
  let sanitized = value
    .replace(ANSI_ESCAPE_REGEX, "")
    .replaceAll(String.fromCharCode(0), "")
    .replace(CONTROL_CHARACTER_REGEX, "");

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }

  return sanitized;
}

export function appendBoundedCodexDiagnostic(
  current: string,
  chunk: string,
): { readonly value: string; readonly truncated: boolean } {
  const sanitized = sanitizeCodexDiagnosticText(current + chunk);
  if (sanitized.length <= CODEX_APP_SERVER_STDERR_MAX_CHARS) {
    return { value: sanitized, truncated: false };
  }
  return {
    value: sanitized.slice(0, CODEX_APP_SERVER_STDERR_MAX_CHARS),
    truncated: true,
  };
}

const STDERR_EXCERPT_MAX_CHARS = 512;
// `Error: …`, `TypeError: …`, `Error [ERR_MODULE_NOT_FOUND]: …`, `error: …`, `ERROR: …`, `fatal: …`
const ERROR_LINE_PATTERN = /^(?:[a-z]*error|fatal)(?: ?\[[^\]]+\])?:\s*\S/i;
const EXIT_SUMMARY_PATTERN = /\b(?:exit status|exit code|exited with code)\s+\d+\.?$/i;
// Rust panics and aborts end with `note: run with \`RUST_BACKTRACE=1\` …` after the cause.
const TRAILING_NOTE_PATTERN = /^note:\s/i;

// Node launchers print the actionable error between a source excerpt and stack frames.
export const codexStderrExcerpt = (tail: string): string | undefined => {
  const lines = sanitizeCodexDiagnosticText(tail)
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, " "))
    .filter((line) => line.length > 0);
  const errorIndex = lines.findLastIndex((candidate) => ERROR_LINE_PATTERN.test(candidate));
  const causeIndex = lines.findLastIndex((candidate) => !TRAILING_NOTE_PATTERN.test(candidate));
  const endsWithNote = causeIndex !== -1 && causeIndex < lines.length - 1;
  const lineIndex =
    errorIndex === -1 || EXIT_SUMMARY_PATTERN.test(lines.at(-1) ?? "")
      ? endsWithNote
        ? causeIndex
        : lines.length - 1
      : errorIndex;
  const line = lines[lineIndex];
  if (line === undefined) {
    return undefined;
  }
  // Wrappers can print the actual failure before their generic exit-status summary,
  // and a Rust panic prints its location on the line before its message.
  const contextLines = EXIT_SUMMARY_PATTERN.test(line)
    ? 2
    : lineIndex === causeIndex && endsWithNote
      ? 1
      : 0;
  const excerpt = lines.slice(Math.max(0, lineIndex - contextLines), lineIndex + 1).join(" | ");
  if (excerpt.length <= STDERR_EXCERPT_MAX_CHARS) {
    return excerpt;
  }
  return excerpt !== line
    ? `…${excerpt.slice(-(STDERR_EXCERPT_MAX_CHARS - 1)).replace(/^[\uDC00-\uDFFF]/, "")}`
    : `${excerpt.slice(0, STDERR_EXCERPT_MAX_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
};
