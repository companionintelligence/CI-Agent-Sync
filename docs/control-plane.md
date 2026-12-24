# Portable agent control plane

`agent-configs` is the declarative layer shared by ChatGPT, Hermes, OpenClaw,
Claude, Codex, OpenCode, Aider Desk, Pi, Antigravity, VS Code, Ollama, and local model
servers. It stores policy and reproducible recipes, not native app state.

## Lifecycle

1. `agentctl inventory` discovers clients, apps, and config roots.
2. `agentctl doctor --json` checks command availability, config presence,
   secret-store presence, endpoint reachability, and workspace drift. It asks
   1Password only with `--1password`, since asking can bring up its unlock prompt.
3. `agentctl harness-smoke --live-local` checks each harness, the OpenClaw
   gateway when present, and sends a harmless local coding request.
4. `agentctl conformance --json` produces the current harness/provider
   convergence matrix without printing credentials.
5. `agentctl readiness --json --from-1password` combines the agent store,
   Companion Hub, Companion Memory, and Tailscale fleet gates into one
   machine-readable readiness report. Add `--deploy` to include Cloudflare.
   Set `CI_FLEET_QA_URL` to add the CI-Engineering fleet-qa readiness gate;
   the probe is GET-only and does not start a suite or a run.
6. `agentctl report --json --from-1password --deploy` writes a portable,
   redacted evidence bundle containing readiness, conformance, harness smoke,
   and the operator contract. It never copies native app state or credentials.
   It goes to a new folder under `local/reports/`, or to `--output PATH`, read
   from the folder you run it in. An existing folder needs `--force`, which
   replaces the bundle's own five files there and leaves everything else.
7. `agentctl platform preflight --json` performs a read-only platform-wide
   check of repository drift, local service reachability, 1Password auth,
   Tailscale inventory, provider/model fingerprints, and Marketplace promotion
   status. It does not start a suite, mutate a node, or print credentials.
8. `agentctl platform evidence --strict` saves the preflight and a manifest
   with repository commits, input hashes, and an artifact checksum under the
   ignored `local/evidence/` directory. Treat this as the release bundle
   envelope; attach fresh Fleet QA and Portal evidence separately. With
   `--output PATH`, a `preflight.json` or `manifest.json` that is not from an
   earlier evidence bundle is replaced only with `--force`.
9. `agentctl ledger plan|approve|complete|cancel|list` records a short-lived,
   explicit approval before a downstream mutation. The ledger never performs
   the mutation itself. Its rules are in [ledger.md](ledger.md).
10. `agentctl profile list|show NAME --json` exposes the same CEO,
   engineering, and marketing policy bundles to any harness without copying
   native app state or credentials.
11. `agentctl hub smoke --json --strict --from-1password` runs the read-only
   Companion Hub control room: health, registration, qa-read surfaces,
   inference inventory, MCP tool discovery, and local CLI status.
12. `agentctl backup` creates a timestamped redacted recovery bundle.
13. `agentctl memory smoke`, `agentctl fleet smoke`, and `agentctl deploy doctor`
   verify the local Memory origin, Tailscale Hub targets, and Cloudflare/Hub
   deployment identity without performing a write.
14. `agentctl render` generates portable VS Code, workspace, and Aider Desk
   artifacts under ignored `local/rendered/`, or under `--output PATH`. It marks
   the folder it writes. It writes into a new or empty folder, a folder it
   marked, or a folder that an earlier render wrote before the marker existed,
   recognised by its manifest and by holding only render's entries. A file
   browser's `.DS_Store`, `Thumbs.db` or `desktop.ini` does not count. In such a
   folder it replaces only the files and folders it writes and keeps the rest.
   Any other folder needs `--force`: with `--agent all` it deletes everything in
   the folder first, and with one agent it replaces `manifest.json` and the files
   render writes in that agent's folder. Such a folder stays yours: render leaves
   `.agent-sync-render-forced.json` in it, and the next render there needs
   `--force` again. `--force` never replaces the file-system root or a folder that
   holds the home folder or this checkout.
15. `agentctl sync` distributes only the reviewed manifest into clean target
   repositories. Applying a sync creates a local rollback backup first, in a new
   folder for each run. Sync
   refuses a target where `.agent-configs` or a destination path is a symbolic
   link or has a file where a folder belongs, and writes nothing to it.

## Three separate stores

- **Tracked policy:** providers, fallback chains, MCP recipes, capability
  bundles, skills, plugins, workflows, and redacted snapshots.
- **Portable secrets:** 1Password CLI items referenced by `op://` paths. The
  macOS Keychain/Linux Secret Service copies are migration fallbacks only, and
  each client's native OAuth store remains local. Values never enter Git or
  command output.
- **Native state:** sessions, transcripts, model caches, device state, and app
  databases. These remain on the machine that owns them.

## MCP bundles

Bundles in `integrations/capability-bundles.yaml` keep the same reviewed
capabilities available across clients without making every client powerful by
default. `core` is read-oriented; `development` adds engineering helpers;
`marketing` connects Brand Studio, CI-Common, CI-Engineering, and Metricool;
`mobile` is high-risk and must be selected deliberately.

Every remote service still needs a local endpoint and native credential. A
registered MCP server is not proof that transport, authentication, and tools
are working.

Companion Hub credentials are intentionally split by blast radius:

- `companion-hub` is an `mcp` key for MCP handshake and tools.
- `companion-hub-qa` is a `qa:read` key for pool, routing, app-status, and
  install-queue observability.
- `companion-hub-inference` is an `inference` key for model inventory and
  harmless OpenAI-compatible coding probes.
- `companion-hub-fleet-qa` is a `qa:read` JSON map of per-node Hub local keys
  used by CI-Engineering's fleet-qa pool-routing evidence path. It is not a
  replacement for the Hub MCP, QA, or inference keys.

Full/admin credentials stay out of the default portable profile. Any write
workflow must name its target, show the read-only preflight, state rollback,
obtain confirmation immediately before the mutation, and re-run the control
room afterward.

## Recovery

If a client breaks, stop the client, run `agentctl backup`, fix the smallest
native config, and run `agentctl doctor` followed by `agentctl test`. For
OpenClaw, preserve the gateway identity and use the app's reset-remote-tunnel
flow only when the gateway reports a persisted-device-identity or tunnel
ownership error. Never replace identity or session databases with a portable
snapshot.
