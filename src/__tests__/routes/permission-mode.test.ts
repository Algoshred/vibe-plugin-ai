/**
 * BOFF-25846: Autonomy / Permission-Mode Enforcement & Remote Full-Auto Gate Tests
 *
 * Verifies:
 *  - Local vs remote `fullAuto` enforcement via HostServices.denyNonLocalMutation
 *  - Operator opt-in via VIBE_ALLOW_REMOTE_FULL_AUTO and compat env
 *  - Fail-closed fallback when HostServices.denyNonLocalMutation is absent or throws
 *  - Rejection (HTTP 400) of invalid or unsupported permissionMode values
 *    (never silently downgrading `plan` to unrestricted execution)
 *  - Exposure of `supportedPermissionModes` and `supportedPermissionModesByMode`
 *    on `/providers`, `/sessions/providers`, `/capabilities`, `/capabilities/:provider`
 *  - Enforcement across POST /sessions, POST /sessions/:id/send,
 *    PUT /sessions/:id/config, POST /sessions/:id/stream, POST /dispatch/send
 */
import { afterEach, describe, expect, it } from "bun:test";
import { createMockStorage } from "../helpers/mock-storage.js";
import { SessionDatabase } from "../../db/sessions.js";
import { LogDatabase } from "../../db/logs.js";
import { DispatchedPromptDatabase } from "../../db/dispatched-prompts.js";
import { PromptDatabase } from "../../db/prompts.js";
import { ContextDatabase } from "../../db/contexts.js";
import { QueueDatabase } from "../../db/queue.js";
import { createSessionRoutes } from "../../routes/sessions.js";
import { createStreamRoutes } from "../../routes/stream.js";
import { createDispatchRoutes } from "../../routes/dispatch.js";
import {
  REMOTE_FULL_AUTO_COMPAT_ENV,
  REMOTE_FULL_AUTO_ENV,
  checkRemoteFullAutoGate,
} from "../../routes/permission-guard.js";
import { createPlugin } from "../../index.js";
import type { PermissionMode, ProviderMode } from "../../provider.js";

function makeProvider(opts: {
  name: string;
  mode: ProviderMode;
  supportedModes: ProviderMode[];
  supportedPermissionModesByMode: Partial<
    Record<ProviderMode, PermissionMode[]>
  >;
  sentPrompts?: Array<{ sessionId: string; prompt: string }>;
  configured?: Array<{ sessionId: string; config: Record<string, unknown> }>;
}) {
  let currentMode = opts.mode;
  return {
    name: opts.name,
    getMode: () => currentMode,
    setMode: (m: ProviderMode) => {
      currentMode = m;
    },
    getSupportedModes: () => [...opts.supportedModes],
    getSupportedPermissionModes: (mode?: ProviderMode) =>
      opts.supportedPermissionModesByMode[mode ?? currentMode] ?? [],
    getCapabilities: () => ({
      streaming: currentMode === "sdk",
      vision: false,
      fileAttachments: false,
      toolUse: currentMode === "cli",
      mcpSupport: false,
      voiceMode: false,
      cancelSupport: false,
      modelListing: false,
      supportedPermissionModes:
        opts.supportedPermissionModesByMode[currentMode] ?? [],
    }),
    createSession: async () => ({ id: "ok" }),
    configureSession: async (
      sessionId: string,
      config: Record<string, unknown>,
    ) => {
      opts.configured?.push({ sessionId, config });
    },
    sendPrompt: async (sessionId: string, prompt: string) => {
      opts.sentPrompts?.push({ sessionId, prompt });
      return { content: "ok", model: "test", outputTokens: 2, durationMs: 1 };
    },
  };
}

afterEach(() => {
  delete process.env[REMOTE_FULL_AUTO_ENV];
  delete process.env[REMOTE_FULL_AUTO_COMPAT_ENV];
});

describe("BOFF-25846: checkRemoteFullAutoGate", () => {
  it("allows local requests when hostServices.denyNonLocalMutation returns null", async () => {
    const calls: string[] = [];
    const denied = await checkRemoteFullAutoGate({
      denyNonLocalMutation: async (env) => {
        calls.push(env);
        return null;
      },
    });
    expect(denied).toBeNull();
    expect(calls).toEqual([REMOTE_FULL_AUTO_ENV]);
  });

  it("denies remote requests when hostServices.denyNonLocalMutation denies both env keys", async () => {
    const calls: string[] = [];
    const denied = await checkRemoteFullAutoGate({
      denyNonLocalMutation: async (env) => {
        calls.push(env);
        return `Denied: set ${env}=1`;
      },
    });
    expect(denied).toContain(REMOTE_FULL_AUTO_ENV);
    expect(calls).toEqual([REMOTE_FULL_AUTO_ENV, REMOTE_FULL_AUTO_COMPAT_ENV]);
  });

  it("allows remote requests if compatibility env key is permitted by hostServices", async () => {
    const denied = await checkRemoteFullAutoGate({
      denyNonLocalMutation: async (env) =>
        env === REMOTE_FULL_AUTO_COMPAT_ENV ? null : `Denied: ${env}`,
    });
    expect(denied).toBeNull();
  });

  it("fails closed when hostServices.denyNonLocalMutation throws", async () => {
    const denied = await checkRemoteFullAutoGate({
      denyNonLocalMutation: async () => {
        throw new Error("ALS unavailable");
      },
    });
    expect(denied).toContain(REMOTE_FULL_AUTO_ENV);
  });

  it("fails closed when hostServices.denyNonLocalMutation is absent unless VIBE_ALLOW_REMOTE_FULL_AUTO=true", async () => {
    expect(await checkRemoteFullAutoGate(undefined)).toContain(
      REMOTE_FULL_AUTO_ENV,
    );

    process.env[REMOTE_FULL_AUTO_ENV] = "true";
    expect(await checkRemoteFullAutoGate(undefined)).toBeNull();
    delete process.env[REMOTE_FULL_AUTO_ENV];

    process.env[REMOTE_FULL_AUTO_COMPAT_ENV] = "1";
    expect(await checkRemoteFullAutoGate(undefined)).toBeNull();
    delete process.env[REMOTE_FULL_AUTO_COMPAT_ENV];

    // Persisted security config fallback also works on older agents
    expect(
      await checkRemoteFullAutoGate({
        getConfig: async (key) =>
          key === "security:vibe_allow_remote_full_auto" ? "true" : undefined,
      }),
    ).toBeNull();
  });
});

describe("BOFF-25846: permissionMode enforcement & remote fullAuto gate on routes", () => {
  async function setupFixture(opts: {
    denyNonLocalMutation?: (envOverride: string) => Promise<string | null>;
  }) {
    const storage = createMockStorage();
    const sessionDb = new SessionDatabase(storage);
    const logDb = new LogDatabase(storage);
    const dispatchDb = new DispatchedPromptDatabase(storage);
    const promptDb = new PromptDatabase(storage);
    const contextDb = new ContextDatabase(storage);
    const queueDb = new QueueDatabase(storage);
    await Promise.all([
      sessionDb.hydrate(),
      logDb.hydrate(),
      dispatchDb.hydrate(),
      promptDb.hydrate(),
      contextDb.hydrate(),
      queueDb.hydrate(),
    ]);

    const sentPrompts: Array<{ sessionId: string; prompt: string }> = [];
    const configured: Array<{
      sessionId: string;
      config: Record<string, unknown>;
    }> = [];

    const claude = makeProvider({
      name: "claude",
      mode: "cli",
      supportedModes: ["sdk", "cli"],
      supportedPermissionModesByMode: {
        cli: ["plan", "acceptEdits", "fullAuto"],
        sdk: [],
      },
      sentPrompts,
      configured,
    });

    const noPlanCli = makeProvider({
      name: "noplan",
      mode: "cli",
      supportedModes: ["cli"],
      supportedPermissionModesByMode: {
        cli: ["acceptEdits", "fullAuto"],
      },
      sentPrompts,
    });

    const chatOnly = makeProvider({
      name: "openai-compat",
      mode: "sdk",
      supportedModes: ["sdk"],
      supportedPermissionModesByMode: {
        sdk: [],
      },
      sentPrompts,
    });

    const providers: Record<string, ReturnType<typeof makeProvider>> = {
      claude,
      noplan: noPlanCli,
      "openai-compat": chatOnly,
    };

    const listAIProviders = () =>
      Object.values(providers).map((p) => ({
        pluginName: p.name,
        name: p.name,
        displayName: p.name,
        isDefault: p.name === "claude",
        currentMode: p.getMode(),
        supportedModes: p.getSupportedModes(),
        supportedPermissionModes: p.getSupportedPermissionModes(p.getMode()),
        supportedPermissionModesByMode: {
          ...(p.getSupportedModes().includes("sdk")
            ? { sdk: p.getSupportedPermissionModes("sdk") }
            : {}),
          ...(p.getSupportedModes().includes("cli")
            ? { cli: p.getSupportedPermissionModes("cli") }
            : {}),
        },
        capabilities: p.getCapabilities(),
      }));

    const auditEvents: Array<{ event: string; payload?: unknown }> = [];
    const hostServices = {
      denyNonLocalMutation: opts.denyNonLocalMutation,
      audit: {
        emit: (event: string, payload?: Record<string, unknown>) => {
          auditEvents.push({ event, payload });
        },
      },
    };

    const sessionApp = createSessionRoutes({
      sessionDb,
      logDb,
      dispatchDb,
      queueDb,
      getAIProvider: (name) => providers[name],
      listAIProviders,
      hostServices,
    });

    const streamApp = createStreamRoutes({
      sessionDb,
      logDb,
      getAIProvider: (name) => providers[name],
      hostServices,
    });

    const dispatchApp = createDispatchRoutes({
      dispatchDb,
      promptDb,
      contextDb,
      sessionDb,
      logDb,
      queueDb,
      getAIProvider: (name) => providers[name],
      hostServices,
    });

    return {
      sessionApp,
      streamApp,
      dispatchApp,
      sessionDb,
      sentPrompts,
      configured,
      auditEvents,
    };
  }

  it("refuses remote fullAuto with 403 on POST /sessions, /send, /config, /stream, and /dispatch/send", async () => {
    let isLocal = false;
    const { sessionApp, streamApp, dispatchApp, sentPrompts, auditEvents } =
      await setupFixture({
        denyNonLocalMutation: async (env) =>
          isLocal || process.env[env] === "true"
            ? null
            : `Local-only. Set ${env}=true.`,
      });

    // 1. Remote POST /sessions with fullAuto -> 403
    const createDenied = await sessionApp.handle(
      new Request("http://localhost/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "remote-fullauto",
          agentType: "claude",
          config: { mode: "cli", permissionMode: "fullAuto" },
        }),
      }),
    );
    expect(createDenied.status).toBe(403);
    const createDeniedBody = (await createDenied.json()) as {
      code: string;
      message: string;
    };
    expect(createDeniedBody.code).toBe("REMOTE_FULL_AUTO_DENIED");
    expect(createDeniedBody.message).toContain(REMOTE_FULL_AUTO_ENV);

    // 2. Create normal session remotely (acceptEdits is allowed)
    const createOk = await sessionApp.handle(
      new Request("http://localhost/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "remote-safe",
          agentType: "claude",
          config: { mode: "cli", permissionMode: "acceptEdits" },
        }),
      }),
    );
    expect(createOk.status).toBe(201);
    const session = (await createOk.json()) as { id: string };

    // 3. Remote POST /sessions/:id/send with permissionMode=fullAuto -> 403
    const sendDenied = await sessionApp.handle(
      new Request(`http://localhost/sessions/${session.id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: "run rm -rf",
          permissionMode: "fullAuto",
        }),
      }),
    );
    expect(sendDenied.status).toBe(403);
    expect(sentPrompts).toHaveLength(0);

    // 4. Remote PUT /sessions/:id/config with permissionMode=fullAuto -> 403
    const configDenied = await sessionApp.handle(
      new Request(`http://localhost/sessions/${session.id}/config`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config: { permissionMode: "fullAuto" } }),
      }),
    );
    expect(configDenied.status).toBe(403);

    // 5. Local caller creates a fullAuto session (allowed!)
    isLocal = true;
    const localCreate = await sessionApp.handle(
      new Request("http://localhost/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "local-fullauto",
          agentType: "claude",
          config: { mode: "cli", permissionMode: "fullAuto" },
        }),
      }),
    );
    expect(localCreate.status).toBe(201);
    const fullAutoSession = (await localCreate.json()) as { id: string };

    // Local send on fullAuto session succeeds
    const localSend = await sessionApp.handle(
      new Request(`http://localhost/sessions/${fullAutoSession.id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "local ok" }),
      }),
    );
    expect(localSend.status).toBe(200);
    expect(sentPrompts).toHaveLength(1);

    // 6. Remote caller tries to invoke the pre-existing fullAuto session via /send, /stream, /dispatch/send -> 403!
    isLocal = false;
    const remoteSendExisting = await sessionApp.handle(
      new Request(`http://localhost/sessions/${fullAutoSession.id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "hijack fullAuto" }),
      }),
    );
    expect(remoteSendExisting.status).toBe(403);

    const remoteStreamExisting = await streamApp.handle(
      new Request(`http://localhost/sessions/${fullAutoSession.id}/stream`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "hijack stream" }),
      }),
    );
    expect(remoteStreamExisting.status).toBe(403);

    const remoteDispatchExisting = await dispatchApp.handle(
      new Request("http://localhost/dispatch/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: fullAutoSession.id,
          content: "hijack dispatch",
        }),
      }),
    );
    expect(remoteDispatchExisting.status).toBe(403);
    expect(sentPrompts).toHaveLength(1);
    expect(auditEvents.length).toBeGreaterThanOrEqual(5);

    // 7. Operator sets VIBE_ALLOW_REMOTE_FULL_AUTO=true -> remote fullAuto succeeds
    process.env[REMOTE_FULL_AUTO_ENV] = "true";
    const remoteOptInSend = await sessionApp.handle(
      new Request(`http://localhost/sessions/${fullAutoSession.id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: "remote allowed",
          permissionMode: "fullAuto",
        }),
      }),
    );
    expect(remoteOptInSend.status).toBe(200);
    expect(sentPrompts).toHaveLength(2);
  });

  it("rejects unsupported or invalid permissionMode with 400 (never silently downgrades plan)", async () => {
    const { sessionApp, sentPrompts } = await setupFixture({
      denyNonLocalMutation: async () => null,
    });

    // 1. Provider that does not support `plan` rejects `plan` on POST /sessions
    const noPlanCreate = await sessionApp.handle(
      new Request("http://localhost/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "no-plan",
          agentType: "noplan",
          config: { mode: "cli", permissionMode: "plan" },
        }),
      }),
    );
    expect(noPlanCreate.status).toBe(400);
    const noPlanBody = (await noPlanCreate.json()) as {
      error: string;
      supportedPermissionModes: string[];
    };
    expect(noPlanBody.error).toContain(
      "does not support permissionMode 'plan'",
    );
    expect(noPlanBody.supportedPermissionModes).toEqual([
      "acceptEdits",
      "fullAuto",
    ]);

    // 2. Chat-only provider rejects `plan` and `fullAuto` with 400, while
    //    tolerating legacy NewSessionDialog default `acceptEdits` on create.
    const chatPlanCreate = await sessionApp.handle(
      new Request("http://localhost/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "chat-plan",
          agentType: "openai-compat",
          config: { mode: "sdk", permissionMode: "plan" },
        }),
      }),
    );
    expect(chatPlanCreate.status).toBe(400);

    const chatLegacyCreate = await sessionApp.handle(
      new Request("http://localhost/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "chat-default",
          agentType: "openai-compat",
          config: { mode: "sdk", permissionMode: "acceptEdits" },
        }),
      }),
    );
    expect(chatLegacyCreate.status).toBe(201);
    const chatSession = (await chatLegacyCreate.json()) as {
      id: string;
      config: Record<string, unknown>;
    };
    expect(chatSession.config.permissionMode).toBeUndefined();

    // 3. Explicit unsupported permissionMode on POST /sessions/:id/send -> 400
    const chatSendPlan = await sessionApp.handle(
      new Request(`http://localhost/sessions/${chatSession.id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "hi", permissionMode: "plan" }),
      }),
    );
    expect(chatSendPlan.status).toBe(400);

    // 4. Unknown/bogus permissionMode -> 400
    const bogusSend = await sessionApp.handle(
      new Request(`http://localhost/sessions/${chatSession.id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "hi", permissionMode: "yolo" }),
      }),
    );
    expect(bogusSend.status).toBe(400);
    expect(sentPrompts).toHaveLength(0);
  });

  it("exposes supportedPermissionModes via /providers, /sessions/providers, and /capabilities", async () => {
    const { sessionApp } = await setupFixture({
      denyNonLocalMutation: async () => null,
    });

    const providersRes = await sessionApp.handle(
      new Request("http://localhost/providers"),
    );
    expect(providersRes.status).toBe(200);
    const providersJson = (await providersRes.json()) as {
      providers: Array<{
        pluginName: string;
        supportedPermissionModes: PermissionMode[];
        supportedPermissionModesByMode: Record<string, PermissionMode[]>;
      }>;
    };
    const claudeEntry = providersJson.providers.find(
      (p) => p.pluginName === "claude",
    );
    expect(claudeEntry?.supportedPermissionModes).toEqual([
      "plan",
      "acceptEdits",
      "fullAuto",
    ]);
    expect(claudeEntry?.supportedPermissionModesByMode).toEqual({
      sdk: [],
      cli: ["plan", "acceptEdits", "fullAuto"],
    });

    const capsRes = await sessionApp.handle(
      new Request("http://localhost/capabilities"),
    );
    expect(capsRes.status).toBe(200);
    const capsJson = (await capsRes.json()) as {
      providers: Array<{
        name: string;
        supportedPermissionModes: PermissionMode[];
      }>;
    };
    expect(
      capsJson.providers.find((p) => p.name === "openai-compat")
        ?.supportedPermissionModes,
    ).toEqual([]);

    const singleCap = await sessionApp.handle(
      new Request("http://localhost/capabilities/noplan"),
    );
    expect(singleCap.status).toBe(200);
    const singleBody = (await singleCap.json()) as {
      supportedPermissionModes: PermissionMode[];
    };
    expect(singleBody.supportedPermissionModes).toEqual([
      "acceptEdits",
      "fullAuto",
    ]);

    const missingCap = await sessionApp.handle(
      new Request("http://localhost/capabilities/unknown-provider"),
    );
    expect(missingCap.status).toBe(404);
  });

  it("populates supportedPermissionModes from registered providers through createPlugin()", async () => {
    const storage = createMockStorage();
    const provider = makeProvider({
      name: "opencode",
      mode: "cli",
      supportedModes: ["sdk", "cli"],
      supportedPermissionModesByMode: {
        sdk: ["plan", "acceptEdits", "fullAuto"],
        cli: ["plan", "acceptEdits", "fullAuto"],
      },
    });
    const plugin = createPlugin({ name: "test", dataDir: "/tmp" }) as {
      createRoutes: (deps: unknown) => {
        handle: (req: Request) => Promise<Response>;
      };
    };
    const app = plugin.createRoutes({
      hostServices: {
        storage,
        serviceRegistry: {
          registerService: () => {},
          getProviderByName: (_type: string, name: string) =>
            name === "opencode" ? provider : undefined,
          listProvidersForType: () => [
            { pluginName: "opencode", isDefault: true },
          ],
        },
      },
    });

    const res = await app.handle(new Request("http://localhost/providers"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      providers: Array<{
        name: string;
        supportedPermissionModes: PermissionMode[];
        supportedPermissionModesByMode: Record<string, PermissionMode[]>;
      }>;
    };
    expect(body.providers).toHaveLength(1);
    expect(body.providers[0]?.supportedPermissionModes).toEqual([
      "plan",
      "acceptEdits",
      "fullAuto",
    ]);
    expect(body.providers[0]?.supportedPermissionModesByMode).toEqual({
      sdk: ["plan", "acceptEdits", "fullAuto"],
      cli: ["plan", "acceptEdits", "fullAuto"],
    });
  });
});
