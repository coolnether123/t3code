import {
  TodayCard as TodayCardSchema,
  type BodyRequest,
  type BodySnapshot,
  type TodayAction,
  type TodayCard,
  type TodayMode,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { BodyPaths, bodyStore } from "./todayBody.ts";

export const TODAY_CACHE_STALE_MS = 60_000;

export interface TodayItemIdentity {
  readonly id: string;
  readonly version: number;
}

export interface TodayReadInput {
  readonly mode: TodayMode;
  readonly action?: TodayAction | undefined;
  readonly id?: string | undefined;
  readonly version?: number | undefined;
  readonly items?: ReadonlyArray<TodayItemIdentity> | undefined;
  readonly refresh?: boolean | undefined;
}

export interface TodayRpcRawResult {
  readonly rows: string;
  readonly prompt?: string | undefined;
  readonly title?: string | undefined;
  readonly model?: string | undefined;
}

export interface TodayReadResult extends TodayRpcRawResult {
  readonly fetchedAt: number;
}

export interface TodayCardsResult {
  readonly rows: ReadonlyArray<TodayCard>;
  readonly fetchedAt: number;
}

export interface TodayBodyResult {
  readonly body: BodySnapshot | undefined;
  readonly fetchedAt: number;
}

export class TodayError extends Schema.TaggedError<TodayError>()("TodayError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}

export interface TodayRunner {
  readonly runRpc: (
    payload: Omit<TodayReadInput, "refresh">,
  ) => Effect.Effect<TodayRpcRawResult, TodayError>;
  readonly runBody: (request: BodyRequest) => Effect.Effect<BodySnapshot | undefined, TodayError>;
  readonly runTick?: () => Effect.Effect<void, TodayError>;
}

export class TodayService extends Context.Service<
  TodayService,
  {
    readonly read: (input: TodayReadInput) => Effect.Effect<TodayReadResult, TodayError>;
    readonly readCards: (
      mode: TodayMode,
      options?: { readonly refresh?: boolean | undefined },
    ) => Effect.Effect<TodayCardsResult, TodayError>;
    readonly readBody: (
      request: BodyRequest,
      options?: { readonly refresh?: boolean | undefined },
    ) => Effect.Effect<TodayBodyResult, TodayError>;
    readonly warm: Effect.Effect<void>;
    readonly startWatch: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/today/TodayService") {}

const encodeInput = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeRpcOutput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      rows: Schema.String,
      prompt: Schema.optional(Schema.String),
      title: Schema.optional(Schema.String),
      model: Schema.optional(Schema.String),
    }),
  ),
);
const decodeCards = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(TodayCardSchema)),
);
const decodePaths = Schema.decodeUnknownEffect(BodyPaths);

// The supervisor supplies the same private home across immutable releases.
// Only a local operator can configure the adapter. RPC input never selects a script.
const loadSettings = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "win32") return;
  const env = yield* HostProcess.Environment;
  if (!env.T3CODE_HOME) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(env.T3CODE_HOME, "today.json")).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            OTIS_TODAY_SCRIPT: Schema.String,
            body: Schema.optional(Schema.Unknown),
          }),
        ),
      ),
    ),
    Effect.orElseSucceed(() => undefined),
  );
});

const resolveTodayScript = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "win32") return;
  const env = yield* HostProcess.Environment;
  if (env.OTIS_TODAY_SCRIPT) return env.OTIS_TODAY_SCRIPT;
  const config = yield* loadSettings;
  const path = yield* Path.Path;
  if (config && path.isAbsolute(config.OTIS_TODAY_SCRIPT))
    return path.normalize(config.OTIS_TODAY_SCRIPT);
});

const isTodayError = Schema.is(TodayError);
const toTodayError = (message: string) => (cause: unknown) =>
  isTodayError(cause) ? cause : new TodayError({ message, cause });

interface CachedModeSnapshot {
  readonly rows: string;
  readonly fetchedAt: number;
}

interface CachedBodySnapshot {
  readonly body: BodySnapshot | undefined;
  readonly fetchedAt: number;
}

export const makeWithRunner = Effect.fn("TodayService.makeWithRunner")(function* (
  runner: TodayRunner,
  options?: { readonly staleMs?: number | undefined },
) {
  const staleMs = options?.staleMs ?? TODAY_CACHE_STALE_MS;
  const serviceScope = yield* Effect.scope;

  const modeCache = new Map<TodayMode, CachedModeSnapshot>();
  const modeGeneration = new Map<TodayMode, number>();
  const modeInFlight = new Map<TodayMode, Deferred.Deferred<CachedModeSnapshot, TodayError>>();

  let bodyCache: CachedBodySnapshot | undefined;
  let bodyGeneration = 0;
  let bodyInFlight: Deferred.Deferred<CachedBodySnapshot, TodayError> | undefined;

  const nextModeGeneration = (mode: TodayMode) => {
    const next = (modeGeneration.get(mode) ?? 0) + 1;
    modeGeneration.set(mode, next);
    return next;
  };

  const refreshMode = Effect.fn("TodayService.refreshMode")(function* (mode: TodayMode) {
    const existing = modeInFlight.get(mode);
    if (existing) {
      return yield* Deferred.await(existing);
    }
    const deferred = yield* Deferred.make<CachedModeSnapshot, TodayError>();
    modeInFlight.set(mode, deferred);
    const startedGeneration = modeGeneration.get(mode) ?? 0;

    const exit = yield* Effect.exit(
      Effect.gen(function* () {
        const raw = yield* runner.runRpc({ mode });
        const fetchedAt = yield* Clock.currentTimeMillis;
        const snapshot: CachedModeSnapshot = { rows: raw.rows, fetchedAt };
        if ((modeGeneration.get(mode) ?? 0) === startedGeneration) {
          modeCache.set(mode, snapshot);
        }
        return snapshot;
      }),
    );
    modeInFlight.delete(mode);
    yield* Deferred.done(deferred, exit);
    return yield* exit;
  });

  const refreshBody = Effect.fn("TodayService.refreshBody")(function* () {
    if (bodyInFlight) {
      return yield* Deferred.await(bodyInFlight);
    }
    const deferred = yield* Deferred.make<CachedBodySnapshot, TodayError>();
    bodyInFlight = deferred;
    const startedGeneration = bodyGeneration;

    const exit = yield* Effect.exit(
      Effect.gen(function* () {
        const body = yield* runner.runBody({ kind: "read" });
        const fetchedAt = yield* Clock.currentTimeMillis;
        const snapshot: CachedBodySnapshot = { body, fetchedAt };
        if (bodyGeneration === startedGeneration) {
          bodyCache = snapshot;
        }
        return snapshot;
      }),
    );
    bodyInFlight = undefined;
    yield* Deferred.done(deferred, exit);
    return yield* exit;
  });

  const forkBackground = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.catch((error) => Effect.logWarning("Today background refresh failed", { error })),
      Effect.asVoid,
      Effect.forkIn(serviceScope),
      Effect.asVoid,
    );

  const read: TodayService["Service"]["read"] = Effect.fn("TodayService.read")(function* (input) {
    if (input.action) {
      const { refresh: _ignored, ...rpcPayload } = input;
      nextModeGeneration(input.mode);
      const raw = yield* runner.runRpc(rpcPayload);
      const fetchedAt = yield* Clock.currentTimeMillis;
      modeCache.set(input.mode, { rows: raw.rows, fetchedAt });
      return { ...raw, fetchedAt };
    }

    const cached = modeCache.get(input.mode);
    if (cached && !input.refresh) {
      const now = yield* Clock.currentTimeMillis;
      if (now - cached.fetchedAt >= staleMs && !modeInFlight.has(input.mode)) {
        yield* forkBackground(refreshMode(input.mode));
      }
      return cached;
    }

    return yield* refreshMode(input.mode);
  });

  const readCards: TodayService["Service"]["readCards"] = Effect.fn("TodayService.readCards")(
    function* (mode, opts) {
      const result = yield* read({ mode, refresh: opts?.refresh });
      const rows = yield* decodeCards(result.rows).pipe(
        Effect.mapError(toTodayError("Failed to decode Today cards.")),
      );
      return { rows, fetchedAt: result.fetchedAt };
    },
  );

  const readBody: TodayService["Service"]["readBody"] = Effect.fn("TodayService.readBody")(
    function* (request, opts) {
      if (request.kind !== "read") {
        bodyGeneration += 1;
        const body = yield* runner.runBody(request);
        const fetchedAt = yield* Clock.currentTimeMillis;
        const snapshot: CachedBodySnapshot = { body, fetchedAt };
        bodyCache = snapshot;
        return snapshot;
      }

      if (bodyCache && !opts?.refresh) {
        const now = yield* Clock.currentTimeMillis;
        if (now - bodyCache.fetchedAt >= staleMs && !bodyInFlight) {
          yield* forkBackground(refreshBody());
        }
        return bodyCache;
      }

      return yield* refreshBody();
    },
  );

  const warm = Effect.all(
    [
      refreshMode("Personal").pipe(
        Effect.catch((error) =>
          Effect.logWarning("Today Personal warm failed", { error: error.message }),
        ),
      ),
      refreshMode("Work").pipe(
        Effect.catch((error) =>
          Effect.logWarning("Today Work warm failed", { error: error.message }),
        ),
      ),
      refreshBody().pipe(
        Effect.catch((error) =>
          Effect.logWarning("Today Body warm failed", { error: error.message }),
        ),
      ),
    ],
    { concurrency: "unbounded" },
  ).pipe(Effect.asVoid, Effect.withSpan("TodayService.warm"));

  const startWatch = Effect.gen(function* () {
    yield* warm.pipe(Effect.forkScoped);
    if (!runner.runTick) return;
    yield* runner.runTick().pipe(
      Effect.catch((error) =>
        Effect.logWarning("Today sync could not complete", { error: error.message }),
      ),
      Effect.tap(() => warm),
      Effect.repeat(Schedule.spaced("30 minutes")),
      Effect.forkScoped,
    );
  });

  return TodayService.of({
    read,
    readCards,
    readBody,
    warm,
    startWatch,
  });
});

const makeLive = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;

  const provideHost = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >,
  ): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Environment, env),
    );

  const runner: TodayRunner = {
    runRpc: (payload) =>
      provideHost(
        Effect.gen(function* () {
          const script = yield* resolveTodayScript;
          if (!script) {
            return { rows: "[]" };
          }
          const inputText = yield* encodeInput(payload).pipe(
            Effect.mapError(toTodayError("Failed to encode Today RPC input.")),
          );
          const output = yield* spawner
            .string(
              ChildProcess.make("C:/Python313/python.exe", ["-B", script, "rpc"], {
                env,
                windowsHide: true,
                stdin: Stream.make(new TextEncoder().encode(inputText)),
                stderr: "ignore",
              }),
            )
            .pipe(
              Effect.timeout("2 minutes"),
              Effect.mapError(toTodayError("Today RPC subprocess failed.")),
            );
          return yield* decodeRpcOutput(output).pipe(
            Effect.mapError(toTodayError("Failed to decode Today RPC output.")),
          );
        }),
      ),
    runBody: (request) =>
      provideHost(
        Effect.gen(function* () {
          const config = yield* loadSettings;
          if (!config?.body) return undefined;
          const paths = yield* decodePaths(config.body).pipe(
            Effect.mapError(toTodayError("Invalid Today Body configuration.")),
          );
          return yield* bodyStore(paths, request).pipe(
            Effect.mapError(toTodayError("Failed to access Today Body store.")),
          );
        }),
      ),
    runTick: () =>
      provideHost(
        Effect.gen(function* () {
          const script = yield* resolveTodayScript;
          if (!script) return;
          const command = ChildProcess.make("C:/Python313/python.exe", ["-B", script, "tick"], {
            env,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            windowsHide: true,
          });
          const code = yield* spawner
            .exitCode(command)
            .pipe(
              Effect.timeout("25 minutes"),
              Effect.mapError(toTodayError("Today sync tick failed.")),
            );
          if (Number(code) !== 0) {
            yield* Effect.logWarning("Today sync did not complete");
          }
        }),
      ),
  };

  return yield* makeWithRunner(runner);
});

export const layer = Layer.effect(TodayService, makeLive);

export const layerWithRunner = (
  runner: TodayRunner,
  options?: { readonly staleMs?: number | undefined },
) => Layer.effect(TodayService, makeWithRunner(runner, options));

export const layerEmpty = layerWithRunner({
  runRpc: () => Effect.succeed({ rows: "[]" }),
  runBody: () => Effect.undefined,
});
