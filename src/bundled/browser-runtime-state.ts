// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
export function browserLoginForTab(_targetId: string): undefined {
  return undefined;
}