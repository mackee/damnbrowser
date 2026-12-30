/** Runs page code. What it throws is logged and does not stop the caller. */
export function report<T>(fn: () => T, thrown?: (error: unknown) => void): T | undefined {
  try {
    return fn();
  } catch (error) {
    console.error("page error:", describe(error));
    thrown?.(error);
    return undefined;
  }
}

/** SpiderMonkey's stacks leave out the message, so both are shown. */
export function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.stack?.includes(error.message) ? error.stack : `${error}\n${error.stack ?? ""}`;
}
