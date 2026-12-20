// Production aliases that also end in .vercel.app.
const PRODUCTION_VERCEL_HOSTS = ["gingercuisine.vercel.app", "gingercuisine-app.vercel.app"];

// Hosted smoke tests place real orders, so they may only target a Vercel
// preview address. Anything else, production included, is refused.
export function assertStagingUrl(raw: string | undefined): string {
  if (!raw) {
    throw new Error("STAGING_URL is not set. Refusing to run hosted smoke tests.");
  }
  let host: string;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    throw new Error("STAGING_URL is not a valid URL. Refusing to run.");
  }
  if (!host.endsWith(".vercel.app") || PRODUCTION_VERCEL_HOSTS.includes(host)) {
    throw new Error(
      `STAGING_URL host "${host}" is not a staging address (a *.vercel.app preview). Refusing to run.`,
    );
  }
  return raw;
}
