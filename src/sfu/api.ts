/** Where to connect, and through which backend. `kind` is unset for Cloudflare's. */
export interface Access {
  token: string;
  url: string;
  kind?: string;
}

/** How long a request may take before it counts as failed. */
export const API_TIMEOUT_MS = 10_000;

/** A request the server refused. `status` is 0 when it got no answer. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'ApiError';
  }

  /** Asking again cannot help: a wrong key, a bad body or a forbidden room. */
  get permanent(): boolean {
    return this.status === 400 || this.status === 401 || this.status === 403;
  }
}

/** POSTs to the room's API with its key. */
export async function postApi(apiUrl: string, apiKey: string, path: string, body: object): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${apiUrl.replace(/\/+$/, '')}/${path}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    throw new ApiError(
      controller.signal.aborted
        ? `The ${path} request got no answer within ${API_TIMEOUT_MS / 1000} s.`
        : `The ${path} request failed: ${error instanceof Error ? error.message : String(error)}`,
      0,
    );
  } finally {
    clearTimeout(timer);
  }
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(json?.error?.message ?? `The ${path} request failed (${response.status}).`, response.status, json?.error?.code);
  }
  return json;
}
