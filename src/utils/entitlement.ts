import { display } from "./display.js";
import { getCurrentUser, resolveWebUrl } from "./auth.js";
import { apiRequest } from "./api.js";

/**
 * Verify the signed-in developer can still submit challenges — they have free
 * submissions left or a connected Anthropic key. When they can't, prints a
 * warning plus a link to the web app and returns false (the caller should
 * stop). Fails open on a network/auth hiccup since the API enforces the limit
 * server-side regardless, so a transient check failure never blocks a user who
 * is actually allowed.
 */
export async function ensureCanSubmit(baseUrl: string, challenge?: string | null): Promise<boolean> {
  const user = await getCurrentUser(baseUrl);
  if (!user) return true; // not signed in / couldn't check — let auth + server decide
  if (user.user_type && user.user_type !== "developer") return true;
  if (user.can_submit !== false) return true; // true or unknown → allow
  // This week's sprint challenge has one free run a week, even after the free runs.
  if (challenge && (await isSprintChallenge(baseUrl, challenge))) {
    if (user.free_sprint_run_available !== false) {
      display.info("This week's sprint challenge: 1 free run this week.");
      return true;
    }
    console.log("");
    display.warning("This week's free sprint run is used.");
  }

  const webUrl = resolveWebUrl(baseUrl);
  console.log("");
  if ((user.free_submissions_limit ?? 0) > 0) {
    display.warning("You've used all your free submissions.");
  } else {
    display.warning("This account needs an Anthropic API key to submit challenges.");
  }
  display.info("");
  display.info("  Connect your Anthropic API key to keep going:");
  display.info(`  ${webUrl}`);
  display.info("");
  return false;
}

/** Whether `idOrSlug` is this week's sprint challenge (public endpoint). False on any error. */
export async function isSprintChallenge(baseUrl: string, idOrSlug: string): Promise<boolean> {
  try {
    const sprint = await apiRequest<{ challenge?: { id?: string; slug?: string } }>(baseUrl, "/api/sprint/public", {
      timeoutMs: 10_000,
      retries: 0,
    });
    const c = sprint?.challenge;
    return Boolean(c && (c.id === idOrSlug || c.slug === idOrSlug));
  } catch {
    return false;
  }
}
