// Lets index.ts reach the runtime only if something loaded it.
type LoadedRuntime = {
  startRuntime: () => void;
  stopRuntime: () => Promise<void>;
  closeSessionTabs: (sessionKey: string) => Promise<void>;
};

export const lifecycle: { runtime?: LoadedRuntime } = {};