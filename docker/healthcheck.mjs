// The image's HEALTHCHECK: GET /healthz on the console's own port must answer {"ok":true}.

const port = process.env.CI_AGENT_SYNC_PORT || "18802";

async function problem() {
  if (!/^[0-9]{1,5}$/u.test(port)) return "CI_AGENT_SYNC_PORT is not a port number";
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(5_000) });
    const body = await response.text();
    return response.status === 200 && body === '{"ok":true}' ? undefined : `/healthz answered ${response.status}`;
  } catch (error) {
    return `/healthz did not answer: ${error?.cause?.code ?? error?.name ?? "error"}`;
  }
}

const found = await problem();
if (found) {
  console.error(found);
  process.exitCode = 1;
}
