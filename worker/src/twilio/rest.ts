import type { AppConfig } from "../config";
import { resolveFetch, type FetchImpl } from "../fetch";

function basicAuth(config: AppConfig): string {
  return btoa(`${config.twilioAccountSid}:${config.twilioAuthToken}`);
}

export function twilioConfigured(config: AppConfig): boolean {
  return Boolean(
    config.twilioAccountSid && config.twilioAuthToken && config.twilioPhoneNumber,
  );
}

export async function placeOutboundCall(options: {
  config: AppConfig;
  to: string;
  incidentId: string;
  fetchImpl?: FetchImpl;
}): Promise<{ sid: string }> {
  const { config, to, incidentId } = options;
  const doFetch = resolveFetch(options.fetchImpl);
  if (!twilioConfigured(config)) {
    throw new Error("Twilio credentials are not configured.");
  }
  const body = new URLSearchParams({
    To: to,
    From: config.twilioPhoneNumber,
    Url: `${config.publicBaseUrl}/twilio/inbound?incidentId=${encodeURIComponent(incidentId)}`,
    StatusCallback: `${config.publicBaseUrl}/twilio/status?incidentId=${encodeURIComponent(incidentId)}`,
    StatusCallbackEvent: "initiated ringing answered completed",
    StatusCallbackMethod: "POST",
    TimeLimit: String(config.maxCallDurationSec),
    Timeout: "20",
  });

  const response = await doFetch(
    `https://api.twilio.com/2010-04-01/Accounts/${config.twilioAccountSid}/Calls.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth(config)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    },
  );
  const payload = (await response.json()) as { sid?: string; message?: string };
  if (!response.ok || !payload.sid) {
    throw new Error(payload.message || `Twilio call failed with HTTP ${response.status}`);
  }
  return { sid: payload.sid };
}

export async function sendSms(options: {
  config: AppConfig;
  to: string;
  body: string;
  fetchImpl?: FetchImpl;
}): Promise<{ sid: string } | { skipped: true; reason: string }> {
  const { config, to, body } = options;
  const doFetch = resolveFetch(options.fetchImpl);
  if (!config.postmortemSmsEnabled) {
    return { skipped: true, reason: "POSTMORTEM_SMS_ENABLED is false" };
  }
  if (!twilioConfigured(config)) {
    return { skipped: true, reason: "Twilio credentials are not configured" };
  }
  const form = new URLSearchParams({
    To: to,
    From: config.twilioPhoneNumber,
    Body: body.slice(0, 1400),
  });
  const response = await doFetch(
    `https://api.twilio.com/2010-04-01/Accounts/${config.twilioAccountSid}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth(config)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form,
    },
  );
  const payload = (await response.json()) as { sid?: string; message?: string };
  if (!response.ok || !payload.sid) {
    throw new Error(payload.message || `Twilio SMS failed with HTTP ${response.status}`);
  }
  return { sid: payload.sid };
}

export async function hangupCall(
  config: AppConfig,
  callSid: string,
  fetchImpl?: FetchImpl,
): Promise<void> {
  if (!twilioConfigured(config) || !callSid) return;
  const body = new URLSearchParams({ Status: "completed" });
  const doFetch = resolveFetch(fetchImpl);
  await doFetch(
    `https://api.twilio.com/2010-04-01/Accounts/${config.twilioAccountSid}/Calls/${callSid}.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth(config)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    },
  );
}
