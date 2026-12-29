import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import type { CallerHistoryItem, CallerProfile } from "../types";

export class CallerMemory extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS profile (
          phone TEXT PRIMARY KEY,
          last_incident_id TEXT,
          last_service TEXT,
          last_summary TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          incident_id TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          service TEXT NOT NULL,
          summary TEXT NOT NULL,
          outcome TEXT NOT NULL
        );
      `);
    });
  }

  async getProfile(phone: string): Promise<CallerProfile> {
    const profile = this.ctx.storage.sql
      .exec<{
        phone: string;
        last_incident_id: string | null;
        last_service: string | null;
        last_summary: string | null;
      }>("SELECT phone, last_incident_id, last_service, last_summary FROM profile WHERE phone = ?", phone)
      .toArray()[0];
    const history = this.ctx.storage.sql
      .exec<{
        incident_id: string;
        started_at: number;
        ended_at: number | null;
        service: string;
        summary: string;
        outcome: string;
      }>(
        "SELECT incident_id, started_at, ended_at, service, summary, outcome FROM history ORDER BY started_at DESC LIMIT 10",
      )
      .toArray()
      .map(
        (row): CallerHistoryItem => ({
          incidentId: row.incident_id,
          startedAt: row.started_at,
          endedAt: row.ended_at,
          service: row.service,
          summary: row.summary,
          outcome: row.outcome,
        }),
      );
    return {
      phone,
      lastIncidentId: profile?.last_incident_id ?? history[0]?.incidentId ?? null,
      lastService: profile?.last_service ?? history[0]?.service ?? null,
      lastSummary: profile?.last_summary ?? history[0]?.summary ?? null,
      history,
    };
  }

  async recordIncident(item: CallerHistoryItem): Promise<CallerProfile> {
    const existing = this.ctx.storage.sql
      .exec<{ id: number }>("SELECT id FROM history WHERE incident_id = ? ORDER BY id DESC LIMIT 1", item.incidentId)
      .toArray()[0];
    if (existing) {
      this.ctx.storage.sql.exec(
        `UPDATE history
         SET started_at = ?, ended_at = ?, service = ?, summary = ?, outcome = ?
         WHERE id = ?`,
        item.startedAt,
        item.endedAt,
        item.service,
        item.summary,
        item.outcome,
        existing.id,
      );
    } else {
      this.ctx.storage.sql.exec(
        `INSERT INTO history (incident_id, started_at, ended_at, service, summary, outcome)
         VALUES (?, ?, ?, ?, ?, ?)`,
        item.incidentId,
        item.startedAt,
        item.endedAt,
        item.service,
        item.summary,
        item.outcome,
      );
    }
    const phone = this.ctx.id.name ?? "unknown";
    this.ctx.storage.sql.exec(
      `INSERT INTO profile (phone, last_incident_id, last_service, last_summary, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(phone) DO UPDATE SET
         last_incident_id = excluded.last_incident_id,
         last_service = excluded.last_service,
         last_summary = excluded.last_summary,
         updated_at = excluded.updated_at`,
      phone,
      item.incidentId,
      item.service,
      item.summary,
      Date.now(),
    );
    return this.getProfile(phone);
  }
}
