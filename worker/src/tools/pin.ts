import { timingSafeEqual } from "../security/timing";

const WORD_DIGITS: Record<string, string> = {
  zero: "0",
  oh: "0",
  o: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

export function extractPin(text: string | null | undefined): string | null {
  if (!text) return null;
  const compact = text.replace(/[^\d]/g, "");
  if (compact.length === 4) return compact;

  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  const spoken: string[] = [];
  for (const token of tokens) {
    if (/^\d$/.test(token)) spoken.push(token);
    else if (WORD_DIGITS[token]) spoken.push(WORD_DIGITS[token]);
  }
  if (spoken.length >= 4) return spoken.slice(-4).join("");
  return compact.length > 4 ? compact.slice(-4) : null;
}

export interface PinCheck {
  ok: boolean;
  reason: "ok" | "missing" | "mismatch";
  message: string;
}

export function verifyPin(
  provided: string | null | undefined,
  expected: string,
): PinCheck {
  const pin = (provided ?? "").trim();
  if (!pin) {
    return {
      ok: false,
      reason: "missing",
      message:
        "Mutating action blocked. A 4-digit verbal confirmation PIN is required before rollback or scale.",
    };
  }
  if (!/^\d{4}$/.test(pin) || !timingSafeEqual(pin, expected)) {
    return {
      ok: false,
      reason: "mismatch",
      message:
        "Mutating action blocked. The confirmation PIN did not match. Ask the caller to repeat the 4-digit PIN.",
    };
  }
  return {
    ok: true,
    reason: "ok",
    message: "PIN accepted.",
  };
}

export function redactPin(args: Record<string, unknown>): Record<string, unknown> {
  if (!("pin" in args)) return args;
  return { ...args, pin: args.pin ? "****" : "" };
}
