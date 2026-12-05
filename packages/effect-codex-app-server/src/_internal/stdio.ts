import * as NodeUtil from "node:util";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Scope from "effect/Scope";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as CodexError from "../errors.ts";
import {
  appendBoundedCodexDiagnostic,
  CODEX_APP_SERVER_STDERR_MAX_CHARS,
  sanitizeCodexDiagnosticText,
} from "./diagnostics.ts";

const encoder = new TextEncoder();

export const makeChildStdio = (
  handle: Pick<ChildProcessSpawner.ChildProcessHandle, "stdin" | "stdout">,
  stderrDrained: Effect.Effect<void>,
) =>
  Stdio.make({
    args: Effect.succeed([]),
    // Finish stderr separately from the protocol's exit-status deadline.
    stdin: handle.stdout.pipe(Stream.onEnd(stderrDrained)),
    stdout: () =>
      Sink.mapInput(handle.stdin, (chunk: string | Uint8Array) =>
        typeof chunk === "string" ? encoder.encode(chunk) : chunk,
      ),
    stderr: () => Sink.drain,
  });

export const makeInMemoryStdio = Effect.fn("makeInMemoryStdio")(function* () {
  const input = yield* Queue.unbounded<Uint8Array, Cause.Done<void>>();
  const output = yield* Queue.unbounded<string>();
  const decoder = new TextDecoder();

  return {
    stdio: Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.fromQueue(input),
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Queue.offer(
            output,
            typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }),
          ),
        ),
      stderr: () => Sink.drain,
    }),
    input,
    output,
  };
});

const STDERR_TAIL_MAX_CHARS = 8_192;
const STDERR_EXCERPT_MAX_CHARS = 512;
// `Error: …`, `TypeError: …`, `Error [ERR_MODULE_NOT_FOUND]: …`, `error: …`, `ERROR: …`, `fatal: …`
const ERROR_LINE_PATTERN = /^(?:[a-z]*error|fatal)(?: ?\[[^\]]+\])?:\s*\S/i;
const EXIT_SUMMARY_PATTERN = /\b(?:exit status|exit code|exited with code)\s+\d+\.?$/i;
// Rust panics and aborts end with `note: run with \`RUST_BACKTRACE=1\` …` after the cause.
const TRAILING_NOTE_PATTERN = /^note:\s/i;

export const appendStderrTail = (current: string, chunk: string): string => {
  const next = `${current}${chunk}`;
  return next.length <= STDERR_TAIL_MAX_CHARS
    ? next
    : next.slice(-STDERR_TAIL_MAX_CHARS).replace(/^[\uDC00-\uDFFF]/, "");
};

// Node launchers print the actionable error between a source excerpt and stack frames.
export const stderrExcerpt = (tail: string): string | undefined => {
  const lines = NodeUtil.stripVTControlCharacters(tail)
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

export const makeStderrTail = Effect.fn("makeStderrTail")(function* (
  stderr: ChildProcessSpawner.ChildProcessHandle["stderr"],
) {
  const tail = yield* Ref.make("");
  const drain = yield* stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) => Ref.update(tail, (current) => appendStderrTail(current, chunk))),
    Effect.ignore,
    Effect.forkScoped,
  );
  return {
    read: Ref.get(tail),
    awaitDrained: Fiber.join(drain).pipe(Effect.timeout("250 millis"), Effect.ignore),
  };
});

type ChildProcessTerminationHandle = Pick<
  ChildProcessSpawner.ChildProcessHandle,
  "exitCode" | "pid"
>;

export interface CodexAppServerStderrDiagnostics {
  readonly stderr: string;
  readonly stderrTruncated: boolean;
}

export interface CodexAppServerStderrCapture {
  readonly snapshot: Effect.Effect<CodexAppServerStderrDiagnostics>;
  readonly completion: Effect.Effect<void>;
}

const CODEX_APP_SERVER_STDERR_DRAIN_TIMEOUT = "500 millis" as const;
const OMITTED_STDERR_LINE = "[stderr line omitted: exceeds diagnostic limit]";

interface ForwardedStderrState {
  readonly remainder: string;
  readonly omitted: boolean;
}

function takeSanitizedStderrLines(
  state: ForwardedStderrState,
  chunk: string,
): { readonly state: ForwardedStderrState; readonly chunks: ReadonlyArray<string> } {
  let remainder = state.remainder;
  let omitted = state.omitted;
  const chunks: Array<string> = [];
  const segments = chunk.split("\n");

  for (const [index, segment] of segments.entries()) {
    const complete = index < segments.length - 1;
    if (!complete) {
      if (!omitted) {
        const next = remainder + segment;
        if (next.length > CODEX_APP_SERVER_STDERR_MAX_CHARS) {
          remainder = "";
          omitted = true;
        } else {
          remainder = next;
        }
      }
      continue;
    }

    const line = remainder + segment;
    chunks.push(
      `${omitted || line.length > CODEX_APP_SERVER_STDERR_MAX_CHARS ? OMITTED_STDERR_LINE : sanitizeCodexDiagnosticText(line)}\n`,
    );
    remainder = "";
    omitted = false;
  }

  return { state: { remainder, omitted }, chunks };
}

function flushSanitizedStderrLine(state: ForwardedStderrState): string | undefined {
  if (state.omitted) return OMITTED_STDERR_LINE;
  return state.remainder.length > 0 ? sanitizeCodexDiagnosticText(state.remainder) : undefined;
}

export const captureChildStderr = Effect.fn("effect-codex-app-server/stdio.captureChildStderr")(
  function* (
    stderr: Stream.Stream<Uint8Array, unknown>,
    onChunk?: (chunk: string) => Effect.Effect<void, never>,
  ): Effect.fn.Return<CodexAppServerStderrCapture, never, Scope.Scope> {
    const state = yield* Ref.make<CodexAppServerStderrDiagnostics>({
      stderr: "",
      stderrTruncated: false,
    });
    const completed = yield* Deferred.make<void>();
    const forwardedState = yield* Ref.make<ForwardedStderrState>({
      remainder: "",
      omitted: false,
    });
    const forwardChunk = (chunk: string) =>
      onChunk
        ? Ref.modify(forwardedState, (state) => {
            const next = takeSanitizedStderrLines(state, chunk);
            return [next.chunks, next.state] as const;
          }).pipe(Effect.flatMap((chunks) => Effect.forEach(chunks, onChunk, { discard: true })))
        : Effect.void;
    const finishForwarding = onChunk
      ? Ref.get(forwardedState).pipe(
          Effect.flatMap((state) => {
            const finalChunk = flushSanitizedStderrLine(state);
            return finalChunk === undefined ? Effect.void : onChunk(finalChunk);
          }),
        )
      : Effect.void;
    yield* stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Ref.update(state, (current) => {
          const next = appendBoundedCodexDiagnostic(current.stderr, chunk);
          return {
            stderr: next.value,
            stderrTruncated: current.stderrTruncated || next.truncated,
          };
        }).pipe(Effect.andThen(forwardChunk(chunk))),
      ),
      Effect.ignore,
      Effect.ensuring(
        finishForwarding.pipe(
          Effect.andThen(Deferred.succeed(completed, undefined)),
          Effect.asVoid,
        ),
      ),
      Effect.forkScoped,
    );
    return {
      snapshot: Ref.get(state),
      completion: Deferred.await(completed),
    } satisfies CodexAppServerStderrCapture;
  },
);

export const readFinalChildStderr = (
  capture: CodexAppServerStderrCapture,
): Effect.Effect<CodexAppServerStderrDiagnostics> =>
  capture.completion.pipe(
    Effect.timeoutOption(CODEX_APP_SERVER_STDERR_DRAIN_TIMEOUT),
    Effect.andThen(capture.snapshot),
  );

export const makeTerminationError = (
  handle: ChildProcessTerminationHandle,
  context: { readonly method?: string; readonly requestId?: string } | Effect.Effect<string> = {},
  diagnostics: CodexAppServerStderrDiagnostics | Effect.Effect<CodexAppServerStderrDiagnostics> = {
    stderr: "",
    stderrTruncated: false,
  },
): Effect.Effect<CodexError.CodexAppServerError> =>
  Effect.matchEffect(handle.exitCode, {
    onFailure: (cause) =>
      Effect.succeed(
        new CodexError.CodexAppServerTransportError({
          operation: "read-process-exit-status",
          pid: handle.pid,
          cause,
        }),
      ),
    onSuccess: (code) =>
      (Effect.isEffect(context)
        ? context.pipe(
            Effect.map((tail) => ({
              stderr: stderrExcerpt(sanitizeCodexDiagnosticText(tail)) ?? "",
              stderrTruncated: false,
            })),
          )
        : Effect.isEffect(diagnostics)
          ? diagnostics
          : Effect.succeed(diagnostics)
      ).pipe(
        Effect.map(
          (snapshot) =>
            new CodexError.CodexAppServerProcessExitedError({
              code,
              pid: handle.pid,
              ...(snapshot.stderr.length > 0 ? snapshot : {}),
              ...(Effect.isEffect(context) || context.method === undefined
                ? {}
                : { method: context.method }),
              ...(Effect.isEffect(context) || context.requestId === undefined
                ? {}
                : { requestId: context.requestId }),
            }),
        ),
      ),
  });
