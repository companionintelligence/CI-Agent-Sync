// Start the API. It listens on 127.0.0.1 unless HOST says otherwise; data and the audit log
// live in data/ (git-ignored).
//
//   PORT=5181 MAX_ACCOUNTS=100 ITEM_QUOTA=1000 npm run dev
//   HOST=0.0.0.0 ALLOWED_HOSTS=api.example.test:443 npm run dev   (behind a TLS reverse proxy only)

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "./server.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function whole(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1) {
    console.error(`${name} must be a whole number above 0`);
    process.exit(2);
  }
  return value;
}

const host = process.env.HOST ?? "127.0.0.1";
const port = whole("PORT", 5181);
const limits = { maxAccounts: whole("MAX_ACCOUNTS", 100), quota: whole("ITEM_QUOTA", 1000) };
const allowedHosts = (process.env.ALLOWED_HOSTS ?? "").split(",").map((item) => item.trim()).filter(Boolean);

const server = createServer({ dataDir: join(ROOT, "data"), limits, allowedHosts });
server.listen(port, host, () => {
  console.log(`API on http://${host.includes(":") ? `[${host}]` : host}:${port}/ (data in data/store.json, audit lines in data/audit.jsonl)`);
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
    console.warn("Listening beyond this machine. Keys travel in the Authorization header: put TLS in front, and list its host name in ALLOWED_HOSTS.");
  }
});
