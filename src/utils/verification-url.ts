/**
 * Validate that a URL is safe to navigate a popup to.
 * Prevents XSS via `javascript:` URLs or other non-https schemes.
 */
export function isValidVerificationUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}
