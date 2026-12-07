import {
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type ProviderDriverKind,
  type RuntimeMode,
  type TurnId,
  type ServerSettings as ServerSettingsContract,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Option from "effect/Option";
import * as ServerSettings from "../serverSettings.ts";
import { modelSelectionAllowsFullComputerControl } from "../provider/CodexComputerControl.ts";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { causeErrorTag, routineSpan } from "@t3tools/shared/observability";

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerDriverKind?: ProviderDriverKind | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly workingDirectory?: string | undefined;
  /**
   * When false, the credential is minted without the "preview" capability so
   * the user's choice to withhold agent browser access holds everywhere the
   * token is honored. Defaults to full access.
   */
  readonly browserToolsAvailable?: boolean;
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly subagent?: boolean;
  readonly otisCallerMcpServer?: string | undefined;
}

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
}

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpThreadInvocationScope | undefined>;
  readonly verifyOtisCaller: (
    threadId: ThreadId,
    token: Redacted.Redacted<string>,
  ) => Effect.Effect<
    | (McpInvocationContext.McpThreadInvocationScope & { readonly otisCallerBridge: string })
    | undefined
  >;
  readonly touch: (
    threadId: ThreadId,
    modelSelection?: ModelSelection,
    parentTurnId?: TurnId,
  ) => Effect.Effect<void>;
  readonly revokeOtisCaller: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("t3/mcp/McpSessionRegistry") {}

interface AliveMark {
  readonly wallMs: number;
  readonly monotonicMs: number;
}

interface CredentialRecord {
  readonly tokenHash: string;
  readonly otisCaller?: { readonly bridge: string; readonly hash: Uint8Array };
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly lastAlive: AliveMark;
  /** Set when a request finds the token idle; only `touch` clears it, whatever the clocks do. */
  readonly expired: boolean;
}

interface RegistryState {
  readonly records: ReadonlyMap<string, CredentialRecord>;
}

export interface McpSessionRegistryOptions {
  readonly livenessWindowMs?: number;
  /** Drives both the wall and monotonic readings. */
  readonly now?: () => number;
}

export interface McpCapabilitySettings {
  readonly enableAgentBrowserAccess: boolean;
}

const isDesktopBackedCodexInstance = (
  settings: Pick<ServerSettingsContract, "providerInstances">,
  providerInstanceId: ProviderInstanceId,
): boolean => {
  const instance = settings.providerInstances[providerInstanceId];
  if (instance) {
    const config = instance.config;
    return (
      instance.driver === "codex" &&
      config !== null &&
      typeof config === "object" &&
      !Array.isArray(config) &&
      (config as { readonly useDesktopAppDaemon?: unknown }).useDesktopAppDaemon === true
    );
  }
  return false;
};

/** Single source of truth for which T3 MCP toolkits a provider session receives. */
export const resolveMcpCapabilities = (
  settings: McpCapabilitySettings,
  threadId: ThreadId,
  modelSelection?: ModelSelection,
  providerDriverKind?: ProviderDriverKind,
  providerInstanceId?: ProviderInstanceId,
  desktopBackedCodex = false,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): ReadonlySet<McpInvocationContext.McpCapability> =>
  new Set([
    ...(modelSelectionAllowsFullComputerControl(
      modelSelection,
      providerDriverKind,
      providerInstanceId,
      desktopBackedCodex,
      platform,
    )
      ? (["computer"] as const)
      : []),
    ...(settings.enableAgentBrowserAccess ? (["preview"] as const) : []),
  ]);

/**
 * `/mcp` is outside environment auth, so idle tokens stop authenticating.
 * Keep expired records until explicit revocation: a trusted provider turn can
 * refresh the token its subprocess still holds; MCP requests cannot.
 */
const DEFAULT_LIVENESS_WINDOW_MS = 24 * 60 * 60 * 1_000;

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const tokenFromBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

// The larger elapsed reading wins: stepping the wall clock back cannot extend a token,
// and wall time that passes while the host sleeps still counts.
const idleMs = (since: AliveMark, now: AliveMark): number =>
  Math.max(now.wallMs - since.wallMs, now.monotonicMs - since.monotonicMs);

const getHttpMcpEndpointHost = (address: NetAddress.IpAddress): string =>
  NetAddress.isUnspecified(address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address));

const makeWithOptions = Effect.fn("McpSessionRegistry.make")(function* (
  options: McpSessionRegistryOptions = {},
) {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const httpServer = yield* HttpServer.HttpServer;
  const state = yield* SynchronizedRef.make<RegistryState>({ records: new Map() });
  const { now } = options;
  const currentAliveMark: Effect.Effect<AliveMark> = now
    ? Effect.sync(() => {
        const timestamp = now();
        return { wallMs: timestamp, monotonicMs: timestamp };
      })
    : Effect.all({
        wallMs: Clock.currentTimeMillis,
        monotonicMs: Clock.monotonicTimeNanos.pipe(
          Effect.map((nanos) => Number(nanos / 1_000_000n)),
        ),
      });
  const livenessWindowMs = options.livenessWindowMs ?? DEFAULT_LIVENESS_WINDOW_MS;
  const endpoint = NetAddress.isInetAddress(httpServer.address)
    ? `http://${getHttpMcpEndpointHost(httpServer.address.address)}:${httpServer.address.port}/mcp`
    : "http://127.0.0.1/mcp";

  const digestToken = (token: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(token));
  const hashToken = (token: string) =>
    digestToken(token).pipe(Effect.map(bytesToHex), Effect.orDie);

  const mintOtisCaller = Effect.fn("McpSessionRegistry.mintOtisCaller")(function* () {
    const bytes = yield* random.randomBytes(32);
    const token = `t3oc1.${tokenFromBytes(bytes)}`;
    const hash = yield* digestToken(token);
    return { token: Redacted.make(token), hash };
  });

  const issue: McpSessionRegistryShape["issue"] = Effect.fn("McpSessionRegistry.issue")(
    function* (request) {
      const issuedAlive = yield* currentAliveMark;
      const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const settings = Option.isSome(settingsService)
        ? yield* settingsService.value.getSettings.pipe(Effect.catchCause(() => Effect.undefined))
        : undefined;
      const extraCapabilities = resolveMcpCapabilities(
        { enableAgentBrowserAccess: false },
        request.threadId,
        request.modelSelection,
        request.providerDriverKind,
        request.providerInstanceId,
        settings === undefined
          ? false
          : isDesktopBackedCodexInstance(settings, request.providerInstanceId),
        yield* HostProcess.Platform,
      );
      const providerSessionId = yield* random.uuidV4();
      const rawToken = yield* random.randomBytes(32).pipe(Effect.map(tokenFromBytes), Effect.orDie);
      const tokenHash = yield* hashToken(rawToken);
      const otisCaller =
        request.otisCallerMcpServer === undefined
          ? undefined
          : yield* mintOtisCaller().pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Could not issue an Otis caller credential").pipe(
                      Effect.annotateLogs({ errorTag: causeErrorTag(cause) }),
                      Effect.as(undefined),
                    ),
              ),
            );
      const browserToolsAvailable = request.browserToolsAvailable ?? true;
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: providerSessionId,
        thread: {
          threadId: ThreadId.make(request.threadId),
          providerSessionId,
          providerInstanceId: ProviderInstanceId.make(request.providerInstanceId),
          providerDriverKind: request.providerDriverKind,
          parentModelSelection: request.modelSelection,
          runtimeMode: request.runtimeMode,
          workingDirectory: request.workingDirectory,
          subagent: request.subagent === true,
        },
        client: undefined,
        capabilities: new Set<McpInvocationContext.McpCapability>([
          ...extraCapabilities,
          "orchestration",
          "worktree",
          "pull-requests",
          "issues",
          ...(request.capabilities ?? (browserToolsAvailable ? (["preview"] as const) : [])),
        ]),
        issuedAt: issuedAlive.wallMs,
      };
      yield* SynchronizedRef.update(state, ({ records }) => {
        const next = new Map(records);
        next.set(tokenHash, {
          tokenHash,
          scope,
          lastAlive: issuedAlive,
          expired: false,
          ...(otisCaller === undefined || request.otisCallerMcpServer === undefined
            ? {}
            : { otisCaller: { bridge: request.otisCallerMcpServer, hash: otisCaller.hash } }),
        });
        return { records: next };
      });
      return {
        config: {
          environmentId,
          threadId: scope.thread.threadId,
          providerSessionId,
          providerInstanceId: scope.thread.providerInstanceId,
          endpoint,
          authorizationHeader: `Bearer ${rawToken}`,
          browserToolsAvailable: scope.capabilities.has("preview"),
          capabilities: scope.capabilities,
          ...(otisCaller === undefined || request.otisCallerMcpServer === undefined
            ? {}
            : { otisCaller: { serverName: request.otisCallerMcpServer, token: otisCaller.token } }),
        },
      };
    },
  );

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fn("McpSessionRegistry.resolve", {
    attributes: routineSpan,
  })(function* (rawToken) {
    if (rawToken.length === 0) return undefined;
    const tokenHash = yield* hashToken(rawToken);
    const alive = yield* currentAliveMark;
    return yield* SynchronizedRef.modify(state, ({ records }) => {
      const record = records.get(tokenHash);
      if (!record || record.expired) return [undefined, { records }] as const;
      if (idleMs(record.lastAlive, alive) > livenessWindowMs) {
        const next = new Map(records);
        next.set(tokenHash, { ...record, expired: true });
        return [undefined, { records: next }] as const;
      }
      const next = new Map(records);
      next.set(tokenHash, { ...record, lastAlive: alive });
      return [record.scope, { records: next }] as const;
    });
  });

  const verifyOtisCaller: McpSessionRegistryShape["verifyOtisCaller"] = Effect.fn(
    "McpSessionRegistry.verifyOtisCaller",
  )(function* (threadId, token) {
    const value = Redacted.value(token);
    if (!/^t3oc1\.[A-Za-z0-9_-]{43}$/.test(value)) return undefined;
    const hash = yield* digestToken(value).pipe(Effect.orElseSucceed(() => undefined));
    if (hash === undefined) return undefined;
    const alive = yield* currentAliveMark;
    const { records } = yield* SynchronizedRef.get(state);
    for (const record of records.values()) {
      if (
        record.scope.thread.threadId === threadId &&
        !record.expired &&
        record.otisCaller !== undefined &&
        idleMs(record.lastAlive, alive) <= livenessWindowMs &&
        Mac.timingSafeEqual(record.otisCaller.hash, hash)
      ) {
        return { ...record.scope, otisCallerBridge: record.otisCaller.bridge };
      }
    }
    return undefined;
  });

  const revokeOtisCaller: McpSessionRegistryShape["revokeOtisCaller"] = (providerSessionId) =>
    SynchronizedRef.update(state, ({ records }) => {
      const next = new Map(records);
      for (const [hash, record] of records) {
        if (
          record.scope.thread.providerSessionId !== providerSessionId ||
          record.otisCaller === undefined
        )
          continue;
        const { otisCaller: _revoked, ...retained } = record;
        next.set(hash, retained);
      }
      return { records: next };
    });

  const touch: McpSessionRegistryShape["touch"] = Effect.fn("McpSessionRegistry.touch")(
    function* (threadId, modelSelection, parentTurnId) {
      const alive = yield* currentAliveMark;
      yield* SynchronizedRef.update(state, ({ records }) => {
        const next = new Map(records);
        for (const [tokenHash, record] of records) {
          if (record.scope.thread.threadId === threadId) {
            next.set(tokenHash, {
              ...record,
              lastAlive: alive,
              expired: false,
              scope: {
                ...record.scope,
                thread: {
                  ...record.scope.thread,
                  ...(modelSelection === undefined ? {} : { parentModelSelection: modelSelection }),
                  ...(parentTurnId === undefined ? {} : { parentTurnId }),
                },
              },
            });
          }
        }
        return { records: next };
      });
    },
  );

  const revokeWhere = (predicate: (record: CredentialRecord) => boolean) =>
    SynchronizedRef.update(state, ({ records }) => ({
      records: new Map(Array.from(records).filter(([, record]) => !predicate(record))),
    }));

  return McpSessionRegistry.of({
    issue,
    resolve,
    verifyOtisCaller,
    revokeOtisCaller,
    touch,
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(
      function* (providerSessionId) {
        yield* revokeWhere((record) => record.scope.thread.providerSessionId === providerSessionId);
      },
    ),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")(function* (threadId) {
      yield* revokeWhere((record) => record.scope.thread.threadId === threadId);
    }),
    revokeAll: SynchronizedRef.set(state, { records: new Map() }),
  });
});

let activeMcpSessionRegistry: McpSessionRegistryShape | undefined;

const make = Effect.acquireRelease(
  makeWithOptions().pipe(
    Effect.tap((registry) =>
      Effect.sync(() => {
        activeMcpSessionRegistry = registry;
      }),
    ),
  ),
  (registry) =>
    Effect.sync(() => {
      if (activeMcpSessionRegistry === registry) {
        activeMcpSessionRegistry = undefined;
      }
    }),
);

export const layer = Layer.effect(McpSessionRegistry, make);

export const issueActiveMcpCredential = (
  request: McpCredentialRequest,
): Effect.Effect<McpIssuedCredential | undefined> =>
  activeMcpSessionRegistry
    ? activeMcpSessionRegistry
        .revokeThread(request.threadId)
        .pipe(Effect.andThen(activeMcpSessionRegistry.issue(request)))
    : Effect.undefined;

export const touchActiveMcpThread = (
  threadId: ThreadId,
  modelSelection?: ModelSelection,
  parentTurnId?: TurnId,
): Effect.Effect<void> =>
  activeMcpSessionRegistry
    ? activeMcpSessionRegistry.touch(threadId, modelSelection, parentTurnId)
    : Effect.void;

export const __testing = {
  make: makeWithOptions,
};
