/**
 * The name of the module at url. The engine resolves relative imports as file
 * paths, which drops the empty segments that URLs can have, so they are filled.
 * moduleURL in damnbrowser.go turns the name back into the URL.
 */
export function moduleName(url: string): string {
  const [scheme, rest] = url.split(/:\/\/(.*)/s);
  if (rest === undefined) return url;
  return `${scheme}:/${rest.split("/").map((segment) => segment || "%-").join("/")}`;
}
