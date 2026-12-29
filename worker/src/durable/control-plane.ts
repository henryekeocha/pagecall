import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import {
  createHealthySandbox,
  type SandboxCluster,
} from "../k8s/sandbox";
import { evaluateRateLimit, pruneWindow, type RateLimitResult } from "../security/rate-limit";

export class ControlPlane extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS kv (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS rate_events (
          bucket TEXT NOT NULL,
          ts INTEGER NOT NULL
        );
      `);
    });
  }

  private getKv(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key)
      .toArray();
    return rows[0]?.value ?? null;
  }

  private putKv(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  async getCurrentIncidentId(): Promise<string | null> {
    return this.getKv("currentIncidentId");
  }

  async setCurrentIncidentId(incidentId: string | null): Promise<void> {
    if (!incidentId) {
      this.ctx.storage.sql.exec("DELETE FROM kv WHERE key = ?", "currentIncidentId");
      return;
    }
    this.putKv("currentIncidentId", incidentId);
  }

  async getSandbox(namespace: string, deployment: string): Promise<SandboxCluster> {
    const raw = this.getKv("sandbox");
    if (!raw) {
      const created = createHealthySandbox(namespace, deployment);
      this.putKv("sandbox", JSON.stringify(created));
      return created;
    }
    return JSON.parse(raw) as SandboxCluster;
  }

  async setSandbox(cluster: SandboxCluster): Promise<void> {
    this.putKv("sandbox", JSON.stringify(cluster));
  }

  async getIdleClusterCache(): Promise<string> {
    return this.getKv("idleClusterCache") ?? "";
  }

  async setIdleClusterCache(cluster: unknown, deploys: unknown): Promise<void> {
    this.putKv("idleClusterCache", JSON.stringify({ ts: Date.now(), cluster, deploys }));
  }

  async checkRateLimit(
    bucket: string,
    limit: number,
    windowMs = 60 * 60 * 1000,
  ): Promise<RateLimitResult> {
    const now = Date.now();
    const rows = this.ctx.storage.sql
      .exec<{ ts: number }>("SELECT ts FROM rate_events WHERE bucket = ?", bucket)
      .toArray();
    const timestamps = pruneWindow(
      rows.map((row) => row.ts),
      now,
      windowMs,
    );
    this.ctx.storage.sql.exec("DELETE FROM rate_events WHERE bucket = ? AND ts < ?", bucket, now - windowMs);
    const result = evaluateRateLimit(timestamps, now, limit, windowMs);
    if (result.allowed) {
      this.ctx.storage.sql.exec(
        "INSERT INTO rate_events (bucket, ts) VALUES (?, ?)",
        bucket,
        now,
      );
    }
    return result;
  }
}
