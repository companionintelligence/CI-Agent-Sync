// Start the companion on 127.0.0.1 and read the owner's commands from this terminal.
//
//   npm run dev                                       then type: pair, devices, revoke <id>
//   PUBLIC_ORIGIN=https://laptop.example.ts.net npm run dev   (behind an HTTPS reverse proxy)
//
// It never listens beyond this machine: a phone reaches it through `adb reverse tcp:5180
// tcp:5180` (USB) or a reverse proxy you run, such as `tailscale serve`.

import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LIMITS } from "./pairing.ts";
import { createCompanion } from "./server.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.PORT ?? 5180);
const publicOrigin = process.env.PUBLIC_ORIGIN;
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error("PORT must be a port number");
  process.exit(2);
}
if (publicOrigin !== undefined && !/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/u.test(publicOrigin)) {
  console.error("PUBLIC_ORIGIN must be an https origin with no path, such as https://laptop.example.ts.net");
  process.exit(2);
}

const companion = createCompanion({ dataDir: join(ROOT, "data"), publicDir: join(ROOT, "public"), limits: LIMITS, publicOrigin });
companion.server.listen(port, "127.0.0.1", () => {
  console.log(`Companion on http://127.0.0.1:${port}/ (loopback only${publicOrigin ? `; also answering as ${publicOrigin}` : ""}).`);
  console.log("Type pair to show a pairing code, devices to list phones, revoke <id> to unpair one.");
});

createInterface({ input: process.stdin }).on("line", (line) => {
  for (const out of companion.owner(line)) console.log(out);
});
