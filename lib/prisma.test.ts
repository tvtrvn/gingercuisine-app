import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Covers the call site: lib/prisma.ts must run the preview guard before it
// builds the client. The URLs point at nothing; no connection is opened.
const originalEnv = { ...process.env };
const globalWithPrisma = globalThis as unknown as { prisma?: unknown };

beforeEach(() => {
  vi.resetModules();
  delete globalWithPrisma.prisma;
});

afterEach(() => {
  process.env = { ...originalEnv };
  delete globalWithPrisma.prisma;
});

describe("lib/prisma on a Preview deployment", () => {
  it("refuses to load with the production database", async () => {
    process.env.VERCEL_ENV = "preview";
    process.env.DATABASE_URL = "mongodb://127.0.0.1:1/gingercuisine";
    await expect(import("./prisma")).rejects.toThrow(/production database/);
  });

  it("loads with its own database", async () => {
    process.env.VERCEL_ENV = "preview";
    process.env.DATABASE_URL = "mongodb://127.0.0.1:1/gingercuisine_staging";
    const mod = await import("./prisma");
    expect(mod.prisma).toBeDefined();
  });
});
