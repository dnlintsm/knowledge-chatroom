/**
 * Refuses a change that another site's page sent through the user's browser.
 *
 * Every route handler that changes something calls this first
 * (tests/unit/request-origin.spec.ts looks for ones that don't). It matters
 * without login too: a local app has no cookie to withhold, so any page the
 * user opens could otherwise post to it.
 *
 * Browsers say where a request comes from, and a page can't change what they
 * say. A request with neither header isn't from a browser: scripts and
 * pipelines go on to the usual checks.
 */

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The refusal to answer with, or null when the request may go on. */
export function refuseOtherSites(req: Request): Response | null {
  if (READS.has(req.method.toUpperCase()) || fromThisApp(req.headers)) return null;
  return Response.json(
    {
      error:
        "This change was sent from another site, so it was refused. If this is the app's own page, set APP_URL to the address it is opened at",
    },
    { status: 403 },
  );
}

function fromThisApp(headers: Headers): boolean {
  // Sent on https and localhost. "none" is the user's own doing, such as reloading a form's answer.
  const site = headers.get("sec-fetch-site");
  if (site) return site === "same-origin" || site === "none";
  const origin = headers.get("origin");
  if (!origin) return true;
  // A sandboxed page, such as a stored HTML file, says "null", which is no URL.
  if (!URL.canParse(origin)) return false;
  const { host, origin: from } = new URL(origin);
  const app = process.env.APP_URL;
  if (app && URL.canParse(app) && new URL(app).origin === from) return true;
  // Another site's page can't set either of these without a preflight, which nothing here allows.
  return host === headers.get("host") || host === headers.get("x-forwarded-host");
}
