import type { IncidentSnapshot } from "../types";

export interface WarRoomConfig {
  k8sMode: "live" | "sandbox";
  namespace: string;
  deployment: string;
  twilioConfigured: boolean;
  smsEnabled: boolean;
  maxCallDurationSec: number;
  llmProvider: string;
  signatureValidation: boolean;
}

async function parse<T>(response: Response): Promise<T> {
  const data = (await response.json()) as T & { error?: string };
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

export async function fetchCurrent(): Promise<IncidentSnapshot> {
  return parse<IncidentSnapshot>(await fetch("/api/incidents/current"));
}

export async function fetchConfig(): Promise<WarRoomConfig> {
  return parse<WarRoomConfig>(await fetch("/api/config"));
}

export async function injectFault(): Promise<IncidentSnapshot> {
  return parse<IncidentSnapshot>(
    await fetch("/api/incidents/inject", { method: "POST" }),
  );
}

export async function resetHealthy(): Promise<IncidentSnapshot> {
  return parse<IncidentSnapshot>(
    await fetch("/api/incidents/reset", { method: "POST" }),
  );
}

export async function triggerCall(phoneNumber: string): Promise<IncidentSnapshot & { call?: unknown }> {
  return parse(
    await fetch("/api/incidents/call", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phoneNumber }),
    }),
  );
}

export function uiSocketUrl(incidentId: string): string {
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  return `${protocol}://${window.location.host}/ws/ui/${encodeURIComponent(incidentId)}`;
}

export function simSocketUrl(incidentId: string): string {
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  return `${protocol}://${window.location.host}/ws/sim/${encodeURIComponent(incidentId)}`;
}
