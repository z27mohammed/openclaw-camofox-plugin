// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
export async function requestBrowserLogin(_params: {
  listTabs: (profile: string) => Promise<unknown>;
  [option: string]: unknown;
}): Promise<{ targetId?: string }> {
  throw new Error(
    "requestLogin is not supported on Firefox. Ask the user to open the Browser panel in the Control UI, take control, sign in there, then continue on the same tab.",
  );
}