export type FetchImpl = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export const unboundFetch: FetchImpl = (input, init) => fetch(input, init);

export function resolveFetch(fetchImpl?: FetchImpl): FetchImpl {
  return fetchImpl ?? unboundFetch;
}
