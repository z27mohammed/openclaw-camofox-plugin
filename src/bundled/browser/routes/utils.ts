// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
import { normalizeOptionalString, parseBooleanValue } from "openclaw/plugin-sdk/string-coerce-runtime";

const ROUTE_BOOLEAN_OPTIONS = { truthy: ["true", "1", "yes"], falsy: ["false", "0", "no"] };

export function toStringOrEmpty(value: unknown): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? (normalizeOptionalString(String(value)) ?? "")
    : "";
}

export function toBoolean(value: unknown): boolean | undefined {
  return parseBooleanValue(
    typeof value === "number" ? String(value) : value,
    ROUTE_BOOLEAN_OPTIONS,
  );
}

export function toStringArray(value: unknown): string[] | undefined {
  const strings = Array.isArray(value) ? value.map(toStringOrEmpty).filter(Boolean) : [];
  return strings.length ? strings : undefined;
}