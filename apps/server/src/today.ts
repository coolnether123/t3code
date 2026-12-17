import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

const encodeInput = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      rows: Schema.String,
      prompt: Schema.optional(Schema.String),
      title: Schema.optional(Schema.String),
      model: Schema.optional(Schema.String),
    }),
  ),
);

// The supervisor supplies the same private home across immutable releases.
// Only a local operator can configure the adapter. RPC input never selects a script.
const todayScript = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "win32") return;
  const env = yield* HostProcess.Environment;
  if (env.OTIS_TODAY_SCRIPT) return env.OTIS_TODAY_SCRIPT;
  if (!env.T3CODE_HOME) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* fs.readFileString(path.join(env.T3CODE_HOME, "today.json")).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ OTIS_TODAY_SCRIPT: Schema.String })),
      ),
    ),
    Effect.orElseSucceed(() => undefined),
  );
  if (config && path.isAbsolute(config.OTIS_TODAY_SCRIPT))
    return path.normalize(config.OTIS_TODAY_SCRIPT);
});

export const readToday = Effect.fn("readToday")(function* (input: unknown) {
  const env = yield* HostProcess.Environment;
  const script = yield* todayScript;
  if (!script) {
    return { rows: "[]" } as { rows: string; prompt?: string; title?: string; model?: string };
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const inputText = yield* encodeInput(input);
  const output = yield* spawner
    .string(
      ChildProcess.make("C:/Python313/python.exe", ["-B", script, "rpc"], {
        env,
        windowsHide: true,
        stdin: Stream.make(new TextEncoder().encode(inputText)),
        stderr: "ignore",
      }),
    )
    .pipe(Effect.timeout("2 minutes"));
  return yield* decode(output);
});

// One loop per PC server, independent of the number of browser and phone connections.
export const startTodayWatch = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const script = yield* todayScript;
  if (!script) return;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make("C:/Python313/python.exe", ["-B", script, "tick"], {
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    windowsHide: true,
  });
  yield* spawner.exitCode(command).pipe(
    Effect.timeout("25 minutes"),
    Effect.flatMap((code) =>
      Number(code) === 0 ? Effect.void : Effect.logWarning("Today sync did not complete"),
    ),
    Effect.catch(() => Effect.logWarning("Today sync could not start")),
    Effect.repeat(Schedule.spaced("30 minutes")),
    Effect.forkScoped,
  );
});
