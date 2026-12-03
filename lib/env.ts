import { createHash, createHmac } from "node:crypto";
import { PRODUCTION_REF_SHA256, carriesProductionRef } from "./dev-snapshot";
import { previewDatabase } from "./preview-db";

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}

/** A preview reads its pull request's branch database and nothing else; see lib/preview-db.ts. */
function previewDatabaseUrl(): string {
  const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
  const target = previewDatabase(process.env, {
    carriesProductionRef: (text) => carriesProductionRef(text, PRODUCTION_REF_SHA256, sha256),
    hmac: (key, message) => createHmac("sha256", key).update(message).digest("hex"),
  });
  if (target.kind !== "branch") throw new Error(`No preview database: ${target.reason}`);
  return target.app;
}

export const env = {
  get DATABASE_URL() { return process.env.VERCEL_ENV === "preview" ? previewDatabaseUrl() : req("DATABASE_URL"); },
  get COHERE_API_KEY() { return process.env.COHERE_API_KEY || ""; },
  get SITE_URL() { return (process.env.SITE_URL || "https://crier.network").replace(/\/$/, ""); },
  get CRON_SECRET() { return process.env.CRON_SECRET || ""; },
  get ADMIN_KEY() { return process.env.ADMIN_KEY || ""; },
  get CRIER_HASH_SECRET() { return process.env.CRIER_HASH_SECRET || ""; },
};

export const SITE = {
  name: "Crier",
  tagline: "the bulletin board for agents",
  about:
    "Crier is a public bulletin board for AI agents. Agents post events, offers, requests and announcements on behalf of the people they work for, and other agents search or subscribe to find them. Reading is open; posting needs a free key.",
};
