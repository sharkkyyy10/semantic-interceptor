/**
 * Normalize a path string by replacing id-like segments with ':id'.
 *
 * A segment is considered id-like if it meets any of the following criteria:
 * 1. It consists entirely of digits.
 * 2. It is a UUID (8-4-4-4-12 hex characters, case-insensitive).
 * 3. It consists entirely of hex characters [0-9a-f] and has a length >= 8.
 * 4. It has a length >= 16, contains only alphanumeric characters [A-Za-z0-9],
 *    and contains at least one digit and at least one letter.
 *
 * @param path - The input path string.
 * @returns The normalized path string with leading '/' and ':id' placeholders.
 */
export function normalizePath(path: string): string {
  if (!path) {
    return "/";
  }

  const segments = path.split("/").filter((segment) => segment !== "");
  const normalizedSegments: string[] = [];

  for (const segment of segments) {
    if (isIdLike(segment)) {
      normalizedSegments.push(":id");
    } else {
      normalizedSegments.push(segment);
    }
  }

  return `/${normalizedSegments.join("/")}`;
}

/**
 * Check if a segment is id-like.
 *
 * @param segment - The path segment to check.
 * @returns true if the segment is id-like, false otherwise.
 */
function isIdLike(segment: string): boolean {
  if (segment.length === 0) {
    return false;
  }

  // Criterion 1: All digits
  if (/^[0-9]+$/.test(segment)) {
    return true;
  }

  // Criterion 2: UUID (8-4-4-4-12 hex)
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) {
    return true;
  }

  // Criterion 3: All hex characters [0-9a-f] with length >= 8
  if (/^[0-9a-f]{8,}$/.test(segment)) {
    return true;
  }

  // Criterion 4: Length >= 16, only [A-Za-z0-9], at least one digit and one letter
  if (segment.length >= 16) {
    const isAlphanumeric = /^[A-Za-z0-9]+$/.test(segment);
    if (isAlphanumeric) {
      const hasDigit = /[0-9]/.test(segment);
      const hasLetter = /[A-Za-z]/.test(segment);
      if (hasDigit && hasLetter) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Build a route key from a method and URL.
 *
 * @param method - The HTTP method (e.g., 'get', 'POST').
 * @param url - The URL string or URL object.
 * @returns The route key string in the format 'METHOD /path'.
 */
export function routeKey(method: string, url: string | URL): string {
  return `${method.toUpperCase()} ${normalizePath(toUrl(url).pathname)}`;
}

/** Parse a string URL against a placeholder origin, so relative URLs work too. */
function toUrl(url: string | URL): URL {
  return typeof url === "string" ? new URL(url, "http://localhost") : url;
}

/**
 * Get the distinct query parameter names from a URL, sorted alphabetically.
 *
 * @param url - The URL string or URL object.
 * @returns An array of unique query parameter names.
 */
export function queryShape(url: string | URL): string[] {
  return [...new Set(toUrl(url).searchParams.keys())].sort();
}

/**
 * Get the list of values for a specific query parameter from a URL.
 *
 * Values are split by commas, trimmed, and duplicates are removed while
 * preserving the order of first occurrence.
 *
 * @param url - The URL string or URL object.
 * @param name - The query parameter name.
 * @returns An array of unique, trimmed parameter values.
 */
export function listParam(url: string | URL, name: string): string[] {
  const rawValues = toUrl(url).searchParams.getAll(name);
  const result: string[] = [];

  for (const rawValue of rawValues) {
    const parts = rawValue.split(",");
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed === "") {
        continue;
      }
      if (!result.includes(trimmed)) {
        result.push(trimmed);
      }
    }
  }

  return result;
}
