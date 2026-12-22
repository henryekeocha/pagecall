export function normalizePhone(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  const digits = trimmed.replace(/[^\d+]/g, "");
  if (digits.startsWith("+") && digits.length >= 8) return digits;
  const onlyDigits = trimmed.replace(/\D/g, "");
  if (onlyDigits.length === 10) return `+1${onlyDigits}`;
  if (onlyDigits.length === 11 && onlyDigits.startsWith("1")) return `+${onlyDigits}`;
  if (onlyDigits.length >= 8) return `+${onlyDigits}`;
  return null;
}

export function isAllowlisted(phone: string, allowlist: string[]): boolean {
  if (allowlist.length === 0) return true;
  const normalized = normalizePhone(phone);
  if (!normalized) return false;
  return allowlist.some((entry) => normalizePhone(entry) === normalized);
}

export function maskPhone(phone: string | null): string {
  if (!phone) return "unknown";
  if (phone.length < 6) return "***";
  return `${phone.slice(0, 3)}***${phone.slice(-2)}`;
}
