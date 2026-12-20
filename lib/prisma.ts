import { PrismaClient } from "@prisma/client";
import { assertPreviewNotOnProductionDb } from "./dbGuard";

const globalForPrisma = globalThis as unknown as {
    prisma?: PrismaClient;
};

assertPreviewNotOnProductionDb(
    process.env.VERCEL_ENV,
    process.env.DATABASE_URL,
);

export const prisma =
    globalForPrisma.prisma ??
    new PrismaClient({
    log: ["warn", "error"],
    });

if (process.env.NODE_ENV !== "production") {
    globalForPrisma.prisma = prisma;
}

