export const K8S_TIMEOUT_MS = 4000;
export const K8S_RETRY_LIMIT = 1;

export function isRetryableK8sError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = "status" in error ? Number((error as { status?: number }).status) : 0;
  if (status === 429 || status >= 500) return true;
  const name = "name" in error ? String((error as { name?: string }).name) : "";
  const message = error instanceof Error ? error.message : String(error);
  return name === "AbortError" || /timeout|aborted|network|fetch failed/i.test(message);
}

export function friendlyK8sError(error: unknown): string {
  if (isRetryableK8sError(error) || (error instanceof Error && /timeout|aborted/i.test(error.message))) {
    return "The cluster API is slow or unavailable right now. Try that check again in a moment.";
  }
  return error instanceof Error ? error.message : "The cluster API request failed.";
}

export async function withTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs = K8S_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
