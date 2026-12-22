import { timingSafeEqual } from "../security/timing";

function bytesToBase64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function hmacSha1Base64(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload),
  );
  return bytesToBase64(signature);
}

export function buildSignaturePayload(
  url: string,
  params: Record<string, string>,
): string {
  const keys = Object.keys(params).sort();
  let payload = url;
  for (const key of keys) {
    payload += key + params[key];
  }
  return payload;
}

export async function computeTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
): Promise<string> {
  return hmacSha1Base64(authToken, buildSignaturePayload(url, params));
}

export async function validateTwilioSignature(options: {
  authToken: string;
  signature: string | null;
  url: string;
  params: Record<string, string>;
}): Promise<boolean> {
  if (!options.signature || !options.authToken) return false;
  const expected = await computeTwilioSignature(
    options.authToken,
    options.url,
    options.params,
  );
  return timingSafeEqual(expected, options.signature);
}

export async function validateTwilioSignatureWithFallback(options: {
  authToken: string;
  signature: string | null;
  urls: string[];
  params: Record<string, string>;
}): Promise<boolean> {
  for (const url of options.urls) {
    if (
      await validateTwilioSignature({
        authToken: options.authToken,
        signature: options.signature,
        url,
        params: options.params,
      })
    ) {
      return true;
    }
  }
  return false;
}

export function formDataToParams(form: FormData): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") params[key] = value;
  }
  return params;
}

export function websocketSignatureUrls(requestUrl: string): string[] {
  const httpsUrl = new URL(requestUrl);
  const wssUrl = new URL(requestUrl);
  wssUrl.protocol = httpsUrl.protocol === "http:" ? "ws:" : "wss:";
  const urls = [wssUrl.toString(), httpsUrl.toString()];
  if (!wssUrl.pathname.endsWith("/")) {
    const withSlash = new URL(wssUrl.toString());
    withSlash.pathname += "/";
    urls.push(withSlash.toString());
  }
  return urls;
}
