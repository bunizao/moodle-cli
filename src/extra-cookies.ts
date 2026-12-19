let extraCookies: Array<{ name: string; value: string }> = [];

export function setExtraCookies(cookies: Array<{ name: string; value: string }>): void {
  extraCookies = cookies.filter(cookie => cookie.name && cookie.value);
}

export function extraCookiePairs(): Array<{ name: string; value: string }> {
  return extraCookies;
}

export function parseExtraCookies(value: unknown): Array<{ name: string; value: string }> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => typeof v === "string" && v.length > 0)
      .map(([name, v]) => ({ name, value: String(v) }));
  }
  if (typeof value === "string") {
    return value
      .split(";")
      .map(part => part.trim())
      .filter(Boolean)
      .map(part => {
        const index = part.indexOf("=");
        return index > 0 ? { name: part.slice(0, index).trim(), value: part.slice(index + 1).trim() } : null;
      })
      .filter((pair): pair is { name: string; value: string } => pair !== null);
  }
  return [];
}
