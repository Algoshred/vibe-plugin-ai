/**
 * Unit tests for vibe-plugin-ai:
 * - BOFF-17621: permanent erasure of sessions, logs, dispatched prompts, queue items,
 *   attachments (disk + metadata), prompt templates, and contexts with failure-aware retries.
 * - BOFF-17622: AI session export beyond 10,000 records with full pagination/reconciliation.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionDatabase } from "../../db/sessions.js";
import { LogDatabase } from "../../db/logs.js";
import { DispatchedPromptDatabase } from "../../db/dispatched-prompts.js";
import { FileDatabase } from "../../db/files.js";
import { QueueDatabase } from "../../db/queue.js";
import { PromptDatabase } from "../../db/prompts.js";
import { ContextDatabase } from "../../db/contexts.js";
import type { StorageProvider } from "../../db/storage-provider-types.js";
import { createSessionRoutes } from "../../routes/sessions.js";
import { createPromptRoutes } from "../../routes/prompts.js";
import { createContextRoutes } from "../../routes/contexts.js";
import { createFileRoutes } from "../../routes/files.js";
import { createExportRoutes } from "../../routes/export.js";

class InMemoryStorage implements StorageProvider {
  readonly data = new Map<string, string>();
  failDeleteNamespace: string | null = null;

  private k(ns: string, key: string): string {
    return `${ns}::${key}`;
  }

  async get(ns: string, key: string): Promise<string | null> {
    return this.data.get(this.k(ns, key)) ?? null;
  }

  async set(ns: string, key: string, value: string): Promise<void> {
    this.data.set(this.k(ns, key), value);
  }

  async delete(ns: string, key: string): Promise<boolean> {
    if (this.failDeleteNamespace === ns) {
      throw new Error(`Simulated storage delete failure in ${ns}`);
    }
    return this.data.delete(this.k(ns, key));
  }

  async list(
    ns: string,
  ): Promise<
    Array<{ key: string; value: string; createdAt: string; updatedAt: string }>
  > {
    const prefix = `${ns}::`;
    const now = new Date().toISOString();
    const out: Array<{
      key: string;
      value: string;
      createdAt: string;
      updatedAt: string;
    }> = [];
    for (const [k, v] of this.data.entries()) {
      if (k.startsWith(prefix)) {
        out.push({
          key: k.slice(prefix.length),
          value: v,
          createdAt: now,
          updatedAt: now,
        });
      }
    }
    return out;
  }

  async deleteAll(ns: string): Promise<number> {
    const prefix = `${ns}::`;
    let count = 0;
    for (const k of Array.from(this.data.keys())) {
      if (k.startsWith(prefix)) {
        this.data.delete(k);
        count++;
      }
    }
    return count;
  }

  keysIn(ns: string): string[] {
    const prefix = `${ns}::`;
    return Array.from(this.data.keys())
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length));
  }
}

const tempDirs: string[] = [];
const prevDataDir = process.env["VIBECONTROLS_DATA_DIR"];

function makeTempDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibe-ai-erasure-"));
  tempDirs.push(dir);
  process.env["VIBECONTROLS_DATA_DIR"] = dir;
  return dir;
}

afterEach(() => {
  if (prevDataDir === undefined) {
    delete process.env["VIBECONTROLS_DATA_DIR"];
  } else {
    process.env["VIBECONTROLS_DATA_DIR"] = prevDataDir;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("BOFF-17621: permanent erasure of local AI sessions, prompts, contexts, and files", () => {
  it("purges session record, logs, dispatched prompts, queue items, file metadata, and disk attachments", async () => {
    const dataDir = makeTempDataDir();
    const storage = new InMemoryStorage();
    const sessionDb = new SessionDatabase(storage);
    const logDb = new LogDatabase(storage);
    const dispatchDb = new DispatchedPromptDatabase(storage);
    const fileDb = new FileDatabase(storage);
    const queueDb = new QueueDatabase(storage);

    const session = await sessionDb.create({
      name: "sensitive-session",
      agentType: "claude",
    });
    const otherSession = await sessionDb.create({
      name: "keep-me",
      agentType: "claude",
    });

    logDb.append({
      sessionId: session.id,
      type: "input",
      content: "secret user prompt",
    });
    logDb.append({
      sessionId: session.id,
      type: "output",
      content: "secret assistant answer",
    });
    logDb.append({
      sessionId: otherSession.id,
      type: "input",
      content: "other session prompt",
    });

    const dispatched = dispatchDb.create({
      sessionId: session.id,
      content: "dispatched secret prompt copy",
    });
    queueDb.enqueue({
      dispatchedPromptId: dispatched.id,
      sessionId: session.id,
    });

    const sessionFilesDir = join(dataDir, "ai-files", session.id);
    mkdirSync(sessionFilesDir, { recursive: true });
    const attachmentPath = join(sessionFilesDir, "notes.txt");
    writeFileSync(attachmentPath, "sensitive attachment bytes");
    fileDb.add({
      sessionId: session.id,
      filename: "notes.txt",
      mimeType: "text/plain",
      size: 26,
      path: attachmentPath,
    });

    const app = createSessionRoutes({
      sessionDb,
      logDb,
      dispatchDb,
      fileDb,
      queueDb,
      getAIProvider: () => undefined,
      listAIProviders: () => [],
    });

    const res = await app.handle(
      new Request(`http://localhost/sessions/${session.id}`, {
        method: "DELETE",
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      purged: boolean;
      logsDeleted: number;
      dispatchedPromptsDeleted: number;
      filesDeleted: number;
      queueItemsDeleted: number;
    };
    expect(body.success).toBe(true);
    expect(body.purged).toBe(true);
    expect(body.logsDeleted).toBe(2);
    expect(body.dispatchedPromptsDeleted).toBe(1);
    expect(body.filesDeleted).toBe(1);
    expect(body.queueItemsDeleted).toBe(1);

    // Every backing store & disk file for the deleted session must be gone
    expect(sessionDb.getById(session.id)).toBeNull();
    expect(storage.keysIn("ai:sessions")).toEqual([otherSession.id]);
    expect(storage.keysIn("ai:logs")).toHaveLength(1);
    expect(storage.keysIn("ai:dispatched")).toHaveLength(0);
    expect(storage.keysIn("ai:files")).toHaveLength(0);
    expect(storage.keysIn("ai:queue")).toHaveLength(0);
    expect(existsSync(attachmentPath)).toBe(false);
    expect(existsSync(sessionFilesDir)).toBe(false);
  });

  it("retains session on storage deletion failure so caller can safely retry", async () => {
    makeTempDataDir();
    const storage = new InMemoryStorage();
    const sessionDb = new SessionDatabase(storage);
    const logDb = new LogDatabase(storage);

    const session = await sessionDb.create({
      name: "retry-session",
      agentType: "claude",
    });
    logDb.append({
      sessionId: session.id,
      type: "input",
      content: "must be erased",
    });

    const app = createSessionRoutes({
      sessionDb,
      logDb,
      getAIProvider: () => undefined,
      listAIProviders: () => [],
    });

    // Fail log deletion first: session record must remain so retry can finish erasure
    storage.failDeleteNamespace = "ai:logs";
    const failRes = await app.handle(
      new Request(`http://localhost/sessions/${session.id}`, {
        method: "DELETE",
      }),
    );
    expect(failRes.status).toBe(500);
    expect(sessionDb.getById(session.id)).not.toBeNull();
    expect(storage.keysIn("ai:logs")).toHaveLength(1);

    // Recover and retry: everything is erased
    storage.failDeleteNamespace = null;
    const retryRes = await app.handle(
      new Request(`http://localhost/sessions/${session.id}`, {
        method: "DELETE",
      }),
    );
    expect(retryRes.status).toBe(200);
    expect(sessionDb.getById(session.id)).toBeNull();
    expect(storage.keysIn("ai:logs")).toHaveLength(0);
    expect(storage.keysIn("ai:sessions")).toHaveLength(0);
  });

  it("bulk-delete purges all requested sessions and their logs", async () => {
    makeTempDataDir();
    const storage = new InMemoryStorage();
    const sessionDb = new SessionDatabase(storage);
    const logDb = new LogDatabase(storage);

    const s1 = await sessionDb.create({ name: "s1", agentType: "claude" });
    const s2 = await sessionDb.create({ name: "s2", agentType: "claude" });
    logDb.append({ sessionId: s1.id, type: "input", content: "c1" });
    logDb.append({ sessionId: s2.id, type: "input", content: "c2" });

    const app = createSessionRoutes({
      sessionDb,
      logDb,
      getAIProvider: () => undefined,
      listAIProviders: () => [],
    });

    const res = await app.handle(
      new Request("http://localhost/sessions/bulk-delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: [s1.id, s2.id] }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { deleted: number; failed: number };
    expect(body.deleted).toBe(2);
    expect(body.failed).toBe(0);
    expect(storage.keysIn("ai:sessions")).toHaveLength(0);
    expect(storage.keysIn("ai:logs")).toHaveLength(0);
  });

  it("permanently erases prompt templates, contexts, and individual file attachments", async () => {
    const dataDir = makeTempDataDir();
    const storage = new InMemoryStorage();
    const promptDb = new PromptDatabase(storage);
    const contextDb = new ContextDatabase(storage);
    const sessionDb = new SessionDatabase(storage);
    const fileDb = new FileDatabase(storage);

    const prompt = promptDb.create({
      name: "secret-template",
      content: "Never retain this template content after delete",
    });
    const ctx = contextDb.create({
      name: "secret-context",
      type: "plain_text",
      content: "Never retain this context content after delete",
    });

    const promptApp = createPromptRoutes(promptDb);
    const contextApp = createContextRoutes(contextDb);
    const fileApp = createFileRoutes({ sessionDb, fileDb });

    const delPromptRes = await promptApp.handle(
      new Request(`http://localhost/prompts/${prompt.id}`, {
        method: "DELETE",
      }),
    );
    expect(delPromptRes.status).toBe(200);
    expect(storage.keysIn("ai:prompts")).toHaveLength(0);
    expect(promptDb.store.all()).toHaveLength(0);

    const delCtxRes = await contextApp.handle(
      new Request(`http://localhost/contexts/${ctx.id}`, {
        method: "DELETE",
      }),
    );
    expect(delCtxRes.status).toBe(200);
    expect(storage.keysIn("ai:contexts")).toHaveLength(0);
    expect(contextDb.store.all()).toHaveLength(0);

    const session = await sessionDb.create({
      name: "f-s",
      agentType: "claude",
    });
    const dir = join(dataDir, "ai-files", session.id);
    mkdirSync(dir, { recursive: true });
    const fp = join(dir, "doc.txt");
    writeFileSync(fp, "hello");
    const rec = fileDb.add({
      sessionId: session.id,
      filename: "doc.txt",
      mimeType: "text/plain",
      size: 5,
      path: fp,
    });

    const delFileRes = await fileApp.handle(
      new Request(`http://localhost/sessions/${session.id}/files/${rec.id}`, {
        method: "DELETE",
      }),
    );
    expect(delFileRes.status).toBe(200);
    expect(existsSync(fp)).toBe(false);
    expect(storage.keysIn("ai:files")).toHaveLength(0);
  });
});

describe("BOFF-17622: AI session export handles >10,000 log records without silent truncation", () => {
  it("exports all 10,500 synthetic log records by default and supports explicit pagination", async () => {
    const storage = new InMemoryStorage();
    const sessionDb = new SessionDatabase(storage);
    const logDb = new LogDatabase(storage);

    const session = await sessionDb.create({
      name: "large-session",
      agentType: "claude",
    });

    const totalRecords = 10_500;
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    for (let i = 0; i < totalRecords; i++) {
      const id = `log-${String(i).padStart(5, "0")}`;
      logDb.store.put({
        id,
        sessionId: session.id,
        type: i % 2 === 0 ? "input" : "output",
        content: `entry-${i}`,
        tokenCount: 1,
        model: "claude-sonnet",
        durationMs: 1,
        agentMetadata: {},
        createdAt: new Date(baseMs + i).toISOString(),
      });
    }

    const app = createExportRoutes({ sessionDb, logDb });

    // 1. Default unbounded export must return ALL 10,500 records reconciling with logStats
    const fullRes = await app.handle(
      new Request(`http://localhost/sessions/${session.id}/export`),
    );
    expect(fullRes.status).toBe(200);
    const fullBody = (await fullRes.json()) as {
      logs: Array<{ id: string }>;
      logStats: { totalLogs: number };
      hasMore: boolean;
      nextOffset: number | null;
      pagination: {
        total: number;
        returned: number;
        offset: number;
        limit: number | null;
        hasMore: boolean;
        nextOffset: number | null;
      };
    };
    expect(fullBody.logStats.totalLogs).toBe(totalRecords);
    expect(fullBody.logs).toHaveLength(totalRecords);
    expect(fullBody.hasMore).toBe(false);
    expect(fullBody.nextOffset).toBeNull();
    expect(fullBody.pagination).toEqual({
      total: totalRecords,
      returned: totalRecords,
      offset: 0,
      limit: null,
      hasMore: false,
      nextOffset: null,
    });
    expect(fullBody.logs[0]?.id).toBe("log-00000");
    expect(fullBody.logs[totalRecords - 1]?.id).toBe("log-10499");

    // 2. Explicit paginated JSON export exposes hasMore & nextOffset and walks all 10,500 records
    const collectedIds: string[] = [];
    let offset: number | null = 0;
    let pages = 0;
    while (offset !== null) {
      const pageRes = await app.handle(
        new Request(
          `http://localhost/sessions/${session.id}/export?limit=4000&offset=${offset}`,
        ),
      );
      expect(pageRes.status).toBe(200);
      const page = (await pageRes.json()) as {
        logs: Array<{ id: string }>;
        hasMore: boolean;
        nextOffset: number | null;
      };
      collectedIds.push(...page.logs.map((l) => l.id));
      offset = page.nextOffset;
      pages++;
    }
    expect(pages).toBe(3);
    expect(collectedIds).toHaveLength(totalRecords);
    expect(collectedIds[totalRecords - 1]).toBe("log-10499");

    // 3. Paginated Markdown export includes truncation headers and footer notice
    const mdRes = await app.handle(
      new Request(
        `http://localhost/sessions/${session.id}/export?format=markdown&limit=100&offset=0`,
      ),
    );
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("x-total-logs")).toBe(String(totalRecords));
    expect(mdRes.headers.get("x-returned-logs")).toBe("100");
    expect(mdRes.headers.get("x-has-more")).toBe("true");
    expect(mdRes.headers.get("x-next-offset")).toBe("100");
    const mdText = await mdRes.text();
    expect(mdText).toContain("Truncated page export");
  });
});
