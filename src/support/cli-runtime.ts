import type { Command, OptionValueSource } from "commander";

/** An option given to `openclaw browser` applies to its subcommands too. */
export function inheritOptionFromParent<T = unknown>(
  command: Command | undefined,
  name: string,
  requiredSource?: OptionValueSource,
): T | undefined {
  const own = command?.getOptionValueSource(name);
  if (!command || (own && own !== "default")) {
    return undefined;
  }
  for (const ancestor of [command.parent, command.parent?.parent]) {
    const source = ancestor?.getOptionValueSource(name);
    if (ancestor && source && source !== "default") {
      return !requiredSource || source === requiredSource
        ? (ancestor.getOptionValue(name) as T)
        : undefined;
    }
  }
  return undefined;
}

export async function runCommandWithRuntime(
  _runtime: unknown,
  action: () => Promise<void>,
  onError: (error: unknown) => void,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    onError(error);
  }
}