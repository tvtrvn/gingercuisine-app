export const PRODUCTION_DB_NAME = "gingercuisine";

// A pasted newline, space or control character must not disguise a name.
function withoutInvisibleChars(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code > 32 && code !== 127 && !/\s/.test(ch)) out += ch;
  }
  return out;
}

// Database name of a mongodb:// or mongodb+srv:// URL, or null if there is none.
export function dbNameFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  const match = /^mongodb(?:\+srv)?:\/\/([^?]*)/.exec(withoutInvisibleChars(url));
  if (!match) return null;
  const beforeQuery = match[1].replace(/\/+$/, "");
  const slash = beforeQuery.lastIndexOf("/");
  if (slash === -1) return null;
  const name = beforeQuery.slice(slash + 1);
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    // keep the raw segment
  }
  return withoutInvisibleChars(decoded) || null;
}

// A Vercel Preview deployment must never open the production database.
// Messages name the database only, never the URL or credentials.
export function assertPreviewNotOnProductionDb(
  vercelEnv: string | undefined,
  databaseUrl: string | undefined,
): void {
  if (vercelEnv !== "preview") return;
  const name = dbNameFromUrl(databaseUrl);
  if (name?.toLowerCase() === PRODUCTION_DB_NAME) {
    throw new Error(
      `Refusing to start: this Preview deployment is configured with the production database "${PRODUCTION_DB_NAME}". Give Preview its own DATABASE_URL.`,
    );
  }
}

// The e2e reset wipes data, so it may only run against a database named *_e2e.
export function assertE2eDatabase(url: string | undefined): void {
  const name = dbNameFromUrl(url);
  if (!name?.endsWith("_e2e")) {
    // Nothing parsed from the URL is echoed: a malformed URL can put part of
    // the password where the name should be.
    throw new Error(
      'Refusing to wipe: TEST_DATABASE_URL must name a database ending in "_e2e".',
    );
  }
}
