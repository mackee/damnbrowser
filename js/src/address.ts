import { URL } from "./intrinsics.js";

/** Names a URL in a log message without the parts that can hold secrets, such as form values in the query. */
export function address(url: string, base?: string): string {
  if (!URL.canParse(url, base)) return "an invalid URL";
  const { protocol, host, pathname } = new URL(url, base);
  return host ? `${protocol}//${host}${pathname}` : protocol;
}
