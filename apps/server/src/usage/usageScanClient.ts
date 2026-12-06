// @effect-diagnostics nodeBuiltinImport:off -- The server owns one usage scanner subprocess.
import * as NodeChildProcess from "node:child_process";
import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import type { CachedFile, CachedFileMeta, ScanCoverage } from "./usageScanCache.ts";
import { coverageKey } from "./usageScanStore.ts";
import { AntigravityDatabaseDecodeError } from "../provider/Drivers/antigravityUsageReader.ts";
import type { ScanOperations, ScanResponse } from "./usageScanWorker.ts";

export class UsageScanClient {
  private readonly filename: string;
  private child: NodeChildProcess.ChildProcess | undefined;
  private ready: Promise<void> | undefined;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  private entries = new Map<string, CachedFileMeta>();
  private coverages = new Map<string, ScanCoverage>();
  persistent = false;
  openError?: string | undefined;

  constructor(filename: string) {
    this.filename = filename;
  }

  private start() {
    const launcher = NodeSea.isSea()
      ? []
      : [
          NodeURL.fileURLToPath(
            new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
          ),
        ];
    const child = NodeChildProcess.spawn(
      process.execPath,
      [...launcher, "__usage-scan", this.filename],
      {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "advanced",
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      },
    );
    const failed = (error: Error) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.ready = undefined;
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
    };
    child.once("error", failed);
    child.once("exit", (code, signal) =>
      failed(new Error(`Usage scanner exited (${signal ?? code}).`)),
    );
    child.on("message", (reply: ScanResponse) => {
      const request = this.pending.get(reply.id);
      this.pending.delete(reply.id);
      if ("error" in reply) request?.reject(new Error(reply.error));
      else request?.resolve(reply.value);
    });
    this.child = child;
    return child;
  }

  private async request<M extends keyof ScanOperations>(
    method: M,
    ...args: Parameters<ScanOperations[M]>
  ): Promise<Awaited<ReturnType<ScanOperations[M]>>> {
    if (method !== "initialize" && method !== "warm" && method !== "weeklyPlanReadings")
      await this.ensureReady();
    const child = this.child ?? this.start();
    const id = this.nextId++;
    return new Promise<Awaited<ReturnType<ScanOperations[M]>>>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as Awaited<ReturnType<ScanOperations[M]>>),
        reject,
      });
      child.send({ id, method, args }, (error) => {
        if (!error) return;
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  private ensureReady() {
    this.ready ??= this.request("initialize")
      .then((result) => {
        this.entries = new Map(result.index);
        this.coverages = new Map(
          result.coverage.map((entry) => [coverageKey(entry.provider, entry.rootPath), entry]),
        );
        this.persistent = result.persistent;
        this.openError = result.openError;
      })
      .catch((error: unknown) => {
        this.ready = undefined;
        throw error;
      });
    return this.ready;
  }
  updateHistory(...args: Parameters<ScanOperations["updateHistory"]>) {
    return Effect.promise(() => this.request("updateHistory", ...args));
  }
  queryHistory(...args: Parameters<ScanOperations["queryHistory"]>) {
    return Effect.promise(() => this.request("queryHistory", ...args));
  }
  readonly weeklyPlanReadings = Effect.promise(() => this.request("weeklyPlanReadings"));
  readonly warm = Effect.promise(() => this.request("warm"));
  readonly readAntigravityDatabase = (
    ...args: Parameters<ScanOperations["readAntigravityDatabase"]>
  ) =>
    Effect.tryPromise({
      try: () => this.request("readAntigravityDatabase", ...args),
      catch: (cause) => new AntigravityDatabaseDecodeError({ path: args[0], cause }),
    });
  readonly initialize = Effect.promise(() => this.ensureReady());
  meta(path: string) {
    return this.entries.get(path);
  }
  index() {
    return this.entries;
  }
  coverageValues() {
    return [...this.coverages.values()];
  }
  coverage(provider: ScanCoverage["provider"], path: string) {
    return this.coverages.get(coverageKey(provider, path));
  }

  load(path: string) {
    return Effect.promise(async () => {
      const entry = await this.request("load", path);
      if (!entry) this.entries.delete(path);
      return entry;
    });
  }
  setMany(
    entries: readonly (readonly [string, CachedFile])[],
    replaceRecords = false,
    append = false,
  ) {
    return Effect.promise(async () => {
      const rows = await this.request("setMany", entries, replaceRecords, append);
      entries.forEach(([path], i) => this.entries.set(path, rows[i]!));
    });
  }
  set(path: string, entry: CachedFile, options?: { replaceRecords?: boolean; append?: boolean }) {
    return this.setMany([[path, entry]], options?.replaceRecords, options?.append);
  }
  delete(path: string) {
    return Effect.promise(async () => {
      await this.request("delete", path);
      this.entries.delete(path);
    });
  }
  prune(cutoff: number) {
    return Effect.promise(async () => {
      for (const path of await this.request("prune", cutoff)) this.entries.delete(path);
    });
  }
  setCoverage(entry: ScanCoverage) {
    return Effect.promise(async () => {
      await this.request("setCoverage", entry);
      this.coverages.set(coverageKey(entry.provider, entry.rootPath), entry);
    });
  }
  readFlag(key: string) {
    return Effect.promise(() => this.request("readFlag", key));
  }
  writeFlag(key: string, value: string) {
    return Effect.promise(() => this.request("writeFlag", key, value));
  }
  listTranscriptFilesBounded(...args: Parameters<ScanOperations["listTranscriptFilesBounded"]>) {
    return this.request("listTranscriptFilesBounded", ...args);
  }
  readTranscriptRecords(...args: Parameters<ScanOperations["readTranscriptRecords"]>) {
    return this.request("readTranscriptRecords", ...args);
  }
  readTranscriptPrefixFingerprint(path: string, length: number) {
    return this.request("readTranscriptPrefixFingerprint", path, length);
  }
  readonly release = Effect.promise(async () => {
    if (this.child) await this.request("release");
  });
  readonly close = Effect.promise(async () => {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      child.once("close", () => resolve());
      child.kill();
    });
  });
}
