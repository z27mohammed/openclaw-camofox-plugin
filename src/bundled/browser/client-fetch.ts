// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
import { dispatchLocal } from "../../firefox/runtime.js";

type FetchInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

/** Upstream talks to a control server here; this plugin calls its in-process routes instead. */
export async function fetchBrowserJson<T>(url: string, init: FetchInit = {}): Promise<T> {
  const parsed = new URL(url, "http://local.invalid");
  if (parsed.host !== "local.invalid") {
    throw new Error("Remote browser control URLs are not supported on Firefox.");
  }
  return (await dispatchLocal({
    method: (init.method ?? "GET") as "GET" | "POST" | "DELETE",
    path: parsed.pathname,
    query: Object.fromEntries(parsed.searchParams),
    body: init.body === undefined ? undefined : JSON.parse(init.body),
    signal: init.signal,
    timeoutMs: init.timeoutMs,
  })) as T;
}