/** Core cancels CLI reads through this; without it Ctrl+C still ends the process. */
export function getAsyncWorkSignal(): AbortSignal | undefined {
  return undefined;
}