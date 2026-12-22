import type { CallerHistoryItem, CallerProfile } from "../types";

export class MemoryCallerStore {
  private readonly profiles = new Map<string, CallerProfile>();

  get(phone: string): CallerProfile {
    return (
      this.profiles.get(phone) ?? {
        phone,
        lastIncidentId: null,
        lastService: null,
        lastSummary: null,
        history: [],
      }
    );
  }

  record(phone: string, item: CallerHistoryItem): CallerProfile {
    const current = this.get(phone);
    const history = [item, ...current.history.filter((entry) => entry.incidentId !== item.incidentId)];
    const next: CallerProfile = {
      phone,
      lastIncidentId: item.incidentId,
      lastService: item.service,
      lastSummary: item.summary,
      history,
    };
    this.profiles.set(phone, next);
    return next;
  }
}
