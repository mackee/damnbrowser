/** The cookies a page sets for itself. They are not sent with requests. */
export class CookieJar {
  readonly #cookies = new Map<string, string>();

  /** Applies one document.cookie assignment. */
  set(line: string, now = Date.now()): void {
    const [pair, ...attributes] = line.split(";").map((part) => part.trim());
    const [, name = "", value] = /^(?:(.*?)\s*=)?\s*(.*)$/s.exec(pair!)! as unknown as [string, string | undefined, string];
    if (name + value === "") return;
    if (expired(attributes, now)) this.#cookies.delete(name);
    else this.#cookies.set(name, value);
  }

  /** The value of document.cookie. */
  toString(): string {
    return [...this.#cookies].map(([name, value]) => (name === "" ? value : `${name}=${value}`)).join("; ");
  }
}

/** Max-Age wins over Expires, as in RFC 6265. */
function expired(attributes: string[], now: number): boolean {
  let expires: number | undefined;
  let maxAge: number | undefined;
  for (const attribute of attributes) {
    const at = attribute.indexOf("=");
    const [key, value] = [attribute.slice(0, at), attribute.slice(at + 1)];
    if (/^max-age$/i.test(key) && /^-?\d+$/.test(value)) maxAge = Number(value);
    if (/^expires$/i.test(key) && !Number.isNaN(Date.parse(value))) expires = Date.parse(value);
  }
  if (maxAge !== undefined) return maxAge <= 0;
  return expires !== undefined && expires <= now;
}
