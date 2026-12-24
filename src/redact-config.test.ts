// The redactor behind backups, snapshots and audit output, against fake secrets planted in
// every place a real config keeps them. Values are built at run time, so this file holds none.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { ROOT, selfInvocation } from "./core.ts";
import { redactSource } from "./backups.ts";
import { redactConfigText, type ConfigKind } from "./redact-config.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// No recognisable shape, so only its position can give a value away.
const plain = (tag: string): string => `plain${tag}${"q7".repeat(12)}`;
const survivors = (text: string, tags: string[]): string[] => tags.filter((tag) => text.includes(`plain${tag}`));

function positionChecks(): void {
  const shaped = `gh${"p_"}${"A1b2".repeat(9)}`;
  const files: Array<[string, ConfigKind, string[], string]> = [
    ["YAML", "yaml", ["H1", "H2", "H3", "H4"], [
      "providers:", "  x:", `    api_key: ${plain("H1")}`, "env:", `  GITHUB_PAT: ${plain("H2")}`,
      "mcp:", `  args: ['--api-key=${plain("H3")}']`, `url: https://user:${plain("H4")}@host.example/x`,
    ].join("\n")],
    ["JSON", "json", ["O1", "O2", "O3", "O4", "O5", "O6", "O7", "O8", "O9"], JSON.stringify({
      env: { OPENAI_KEY: plain("O1"), ANYTHING: plain("O2") },
      gateway: { auth: { token: plain("O3") } },
      SLACK_BOT_KEY: plain("O4"),
      hooks: { cmd: `curl -H 'Authorization: Bearer ${plain("O5")}'` },
      mcpServers: { a: { args: ["--token", plain("O6"), "--header", `X-Thing: ${plain("O7")}`, `--pat=${plain("O8")}`], env: [`API=${plain("O9")}`] } },
      note: shaped,
    })],
    ["JSONC", "json", ["J1", "J2", "J3"], [
      "// a comment", "{", `  "provider": { "x": { "options": { "apiKey": "${plain("J1")}", }, }, }, /* block */`,
      `  "mcp": { "y": { "headers": { "Authorization": "Bearer ${plain("J2")}" }, "environment": { "ANY": "${plain("J3")}" } } },`, "}",
    ].join("\n")],
    ["TOML", "toml", ["X1", "X2", "X3", "X4", "X5", "X6"], [
      "[mcp_servers.x]", `args = ["--token", "${plain("X1")}"]`, `env = { GITHUB_PAT = "${plain("X2")}", OTHER = "${plain("X3")}" }`,
      `url = "https://u:${plain("X4")}@host.example/mcp"`, `http_headers = { Authorization = "Bearer ${plain("X5")}" }`,
      "", '[projects."/home/someone/client-work"]', `note = "${plain("X6")}"`,
    ].join("\n")],
  ];
  for (const [name, kind, tags, raw] of files) {
    const out = redactConfigText(raw, kind, { home: "/home/someone" });
    assert(survivors(raw, tags).length === tags.length, `${name} fixture does not plant every value`);
    assert(survivors(out, tags).length === 0, `${name} redaction left ${survivors(out, tags).join(", ")}`);
    assert(!out.includes(shaped), `${name} redaction left a token-shaped value`);
    assert(!out.includes("client-work"), `${name} redaction kept a per-folder table`);
  }
}

function readabilityChecks(): void {
  const kept = {
    model: "claude-test", command: "npx", args: ["-y", "some-server", "/home/someone/data", "--token", "${TOKEN}"],
    env: { A: "${A_TOKEN}", B: "op://vault/item/field", C: "$HOME_DIR" }, apiKey: "${OPENAI_API_KEY}",
    headers: { Authorization: "Bearer ${API_KEY}" }, bearer_token_env_var: "MY_TOKEN_NAME", max_tokens: 500, trackTokenUsage: true,
  };
  const out = redactConfigText(JSON.stringify(kept), "json", { home: "/home/someone" });
  const expected = JSON.stringify({ ...kept, args: ["-y", "some-server", "<home>/data", "--token", "${TOKEN}"] }, null, 2);
  assert(out === `${expected}\n`, `redaction changed values that are not secrets:\n${out}`);
  const personal = redactConfigText(JSON.stringify({ autoMode: { environment: ["internal service notes"] }, owner: "someone@example.org" }), "json", { home: "/home/someone" });
  assert(!personal.includes("internal service notes") && !personal.includes("someone@example.org"), "redaction kept machine notes or a mail address");
  const selected = redactConfigText(JSON.stringify({ history: [plain("S1")], mcpServers: { a: { command: "npx" } } }), "json", { select: (d) => ({ mcpServers: d.mcpServers }) });
  assert(!selected.includes("plainS1") && selected.includes('"command": "npx"'), "selecting one part of a file did not drop the rest");
}

function failClosedChecks(): void {
  for (const kind of ["json", "yaml", "toml"] as ConfigKind[]) assert(redactConfigText(" \n", kind) === "", `a blank ${kind} file was treated as an error`);
  const folder = mkdtempSync(join(tmpdir(), "redact-"));
  try {
    for (const [kind, name] of [["json", "bad.json"], ["yaml", "bad.yaml"], ["toml", "bad.toml"]] as Array<[ConfigKind, string]>) {
      const source = join(folder, name);
      writeFileSync(source, `api_key: "${plain("F1")}\n{ [ =`);
      let message = "";
      try {
        redactSource({ relative: name, source, kind }, join(folder, "out", name));
      } catch (error) {
        message = String(error);
      }
      assert(message.includes("could not be parsed"), `an unparseable ${kind} file was not refused`);
      assert(!message.includes("plain") && !existsSync(join(folder, "out", name)), `an unparseable ${kind} file leaked into the output or the error`);
    }
    const input = join(folder, "settings.json");
    writeFileSync(input, JSON.stringify({ token: plain("C1") }));
    const run = spawnSync(process.execPath, selfInvocation(["redact-config", input, join(folder, "copy.json")]), { cwd: ROOT, encoding: "utf8" });
    assert(run.status === 0 && !readFileSync(join(folder, "copy.json"), "utf8").includes("plainC1"), `agentctl redact-config failed: ${run.stderr}`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// What `agentctl audit` pipes native tool output through.
function streamChecks(): void {
  const tags = ["A1", "A2", "A3", "A4", "A5"];
  const input = [
    `{"token": "${plain("A1")}"}`, `"apiKey":"${plain("A2")}",`, `Authorization: Bearer ${plain("A3")}`,
    `Cookie: a=1; session=${plain("A4")}`, `OPENAI_API_KEY=${plain("A5")}`, "2 servers connected",
  ].join("\n");
  const run = spawnSync(process.execPath, selfInvocation(["redact"]), { cwd: ROOT, input, encoding: "utf8" });
  assert(run.status === 0, `agentctl redact failed: ${run.stderr}`);
  assert(survivors(run.stdout, tags).length === 0, `agentctl redact left ${survivors(run.stdout, tags).join(", ")}`);
  assert(run.stdout.includes("2 servers connected"), "agentctl redact dropped ordinary output");
}

// One case for each place a secret was once found to slip through. Tracked files and backups
// must both hide all of them.
function shapeChecks(): void {
  const v = plain;
  const args = (...list: string[]) => ({ mcpServers: { a: { command: "example", args: list } } });
  const rule = (text: string) => ({ permissions: { allow: [`Bash(${text})`] } });
  const run = (command: string) => ({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } });
  const url = (address: string) => ({ mcpServers: { a: { url: address } } });
  // Built in two parts, so that no secret scanner reads this file as holding a webhook.
  const slack = ["https://hooks.slack", ".com/services/T0000/B0000/"].join("");
  const shapes: Array<[string, unknown]> = [
    ["--api_key", args("--api_key", v("R1"))],
    ["--apiToken", args("--apiToken", v("R2"))],
    ["--authToken=", args(`--authToken=${v("R3")}`)],
    ["--clientSecret", args("--clientSecret", v("R4"))],
    ["--accessToken", args("--accessToken", v("R5"))],
    ["-t", args("-t", v("R6"))],
    ["-p", args("-p", v("R7"))],
    ["--key in sh -c", args("-c", `serve --key ${v("R8")}`)],
    ["--pat in sh -c", args("-c", `serve --pat=${v("R9")}`)],
    ["Zapier path", url(`https://hooks.zapier.com/hooks/catch/123/${v("R10")}/`)],
    ["Slack webhook", url(`${slack}${v("R11")}`)],
    ["?key=", url(`https://host.example/mcp?key=${v("R12")}`)],
    ["?auth=", url(`https://host.example/mcp?a=1&auth=${v("R13")}`)],
    ["?sig=", url(`https://host.example/mcp?sig=${v("R14")}`)],
    ["password with a slash", url(`https://user:${v("R15")}/x?y@host.example/mcp`)],
    ["token as the user", url(`http://${v("R16")}@localhost:8080/mcp`)],
    ["${VAR:-default}", url("https://host.example/${API_TOKEN:-" + v("R17") + "}")],
    ["Telegram path", url(`https://api.telegram.org/bot123456:${v("R18")}/send`)],
    ["curl -u in a hook", run(`curl -u admin:${v("R19")} https://host.example`)],
    ["shell_environment_policy.set", { shell_environment_policy: { set: { ANYTHING: v("R20") } } }],
    ["query_params", { model_providers: { a: { query_params: { key: v("R21") } } } }],
    ["OPENAI_KEY=", rule(`OPENAI_KEY=${v("R22")} npm test`)],
    ["DB_PASS=", rule(`DB_PASS=${v("R23")} ./migrate`)],
    ["mysql -p", rule(`mysql -uroot -p${v("R24")} db`)],
    ["sshpass -p", rule(`sshpass -p ${v("R25")} ssh root@host.example`)],
    ["docker login -p", rule(`docker login -u me -p ${v("R26")}`)],
    ["X-Auth-Key", rule(`curl -H 'X-Auth-Key: ${v("R27")}' https://host.example`)],
    ["curl -u in args", { mcpServers: { a: { command: "curl", args: ["-u", `admin:${v("R28")}`] } } }],
    ["token in a URL path", url(`https://host.example/s/${v("R29")}/mcp`)],
    ["awsAuthRefresh", { awsAuthRefresh: `aws configure set aws_secret_access_key ${v("R30")}` }],
    ["sshpass in args", { mcpServers: { a: { command: "sshpass", args: ["-p", v("R31"), "ssh"] } } }],
    ["mysql in args", { mcpServers: { a: { command: "mysql", args: [`-p${v("R32")}`] } } }],
    ["docker login in args", { mcpServers: { a: { command: "docker", args: ["login", "--password", v("R33")] } } }],
    ["a token as the curl user", { mcpServers: { a: { command: "curl", args: ["-u", `${v("R34")}:x-oauth-basic`] } } }],
    ["curl -u on the next line", run(`curl https://host.example \\\n  -u admin:${v("R35")}`)],
    ["mysql -p on a later line", rule(`mysql -h db \\\n -uroot \\\n -p${v("R36")} db`)],
    ["curl -u after a quoted &", run(`curl "https://host.example/?a=1&b=2" -u u:${v("R37")}`)],
    ["mysql -p after a quoted ;", run(`mysql -e "use a; select 1" -uroot -p${v("R38")}`)],
    ["curl right after a quoted ;", run(`sh -c "cd /tmp;curl -u a:${v("R66")} https://host.example"`)],
    ["mysql on a later line of a quoted script", run(`bash -c '\nset -e\nmysql -uroot -p${v("R67")} db\n'`)],
    ["HTTPie right after a ;", run(`sh -c "cd /tmp;http -a u:${v("R68")} host.example"`)],
    ["curl -su", run(`curl -su u:${v("R39")} https://host.example`)],
    ["curl -fsSLu in args", server("curl", "-fsSLu", `ci:${v("R40")}`)],
    ["curl -u attached in args", server("curl", `-uci:${v("R41")}`)],
    ["a quoted curl password", run(`curl -u admin:"${v("R42")}" https://host.example`)],
    ["a curl password with a space", run(`curl -u 'admin:two ${v("R43")}' https://host.example`)],
    ["curl after 2>&1", run(`curl host.example 2>&1 -u a:${v("R44")}`)],
    ["--proxy-user", run(`curl --proxy-user ops:${v("R45")} https://host.example`)],
    ["curl -U", run(`curl -U ops:${v("R46")} https://host.example`)],
    ["SSHPASS=", run(`SSHPASS=${v("R47")} sshpass -e ssh host`)],
    ["a passphrase with spaces in args", server("docker", "run", "-e", `BORG_PASSPHRASE=two ${v("R69")}`, "image")],
    ["PASSPHRASE=", run(`BORG_PASSPHRASE=${v("R48")} borg list`)],
    ["REDISCLI_AUTH=", run(`REDISCLI_AUTH=${v("R49")} redis-cli ping`)],
    ["--authkey", run(`tailscale up --authkey ${v("R50")}`)],
    ["--authorization", args("--authorization", v("R51"))],
    ["a flag's value on the next line", run(`deploy --token \\\n  ${v("R52")}`)],
    ["mcp-proxy -H", server("mcp-proxy", "-H", "X-API-Key", v("R53"), "https://host.example/sse")],
    ["mcp-proxy -e", server("uvx", "mcp-proxy", "-e", "SERVICE_PASSWORD", v("R54"), "--", "server")],
    ["mcp-proxy --headers in a hook", run(`uvx mcp-proxy --headers X-API-Key ${v("R55")} https://host.example`)],
    ["Authorization: Key", run(`curl -H 'Authorization: Key ${v("R56")}' https://host.example`)],
    ["a Bearer token with a |", run(`curl -H 'Authorization: Bearer 12|${v("R57")}' https://host.example`)],
    ["a scheme with hyphens", run(`curl -sH "Authorization: DeepL-Auth-Key ${v("R58")}" https://host.example`)],
    ["an escaped space", run(`curl --header=Authorization:Key\\ ${v("R59")} https://host.example`)],
    ["HTTPie's header", run(`http host.example 'Authorization:Splunk ${v("R60")}'`)],
    ["a webhook path in a hook", run(`curl -d x https://chat.example.test/hooks/${v("R61")}`)],
    ["an MCP address in args", args("mcp-remote", `https://host.example/mcp/${v("R62")}/sse`)],
    ["a short Zapier code", run("curl https://hooks.zapier.com/hooks/catch/1/plainR63/")],
    ["a Zapier code with a hyphen", run("curl https://hooks.zapier.com/hooks/catch/1/ab-plainR70/")],
    ["a ; after Authorization: token", run(`curl -H 'Authorization: token abc123;${v("R71")}' https://host.example`)],
    ["gcpAuthRefresh", { gcpAuthRefresh: `echo ${v("R64")}` }],
    ["a helper's JSON output", { headersHelper: `printf '{"x-auth": "%s"}' ${v("R65")}` }],
  ];
  for (const [name, config] of shapes) {
    const raw = JSON.stringify(config);
    for (const backup of [undefined, "restorable"] as const) {
      const out = redactConfigText(raw, "json", { home: "/home/someone", backup });
      assert(!/plainR\d/.test(out), `${name} survives ${backup ? "a backup" : "a tracked copy"}: ${out}`);
    }
  }
  // Ordinary ports, versions and paths are not secrets.
  const ordinary = {
    mcpServers: { a: { command: "example", args: ["-p", "8080", "-t", "latest", "-k", "/etc/ssl", "--port", "3000", "srv@1.2.3", "SSH_KEY=~/.ssh/id", "/srv/s/123456789012/bin", "/srv/services/tools/bin/run"], url: "http://localhost:8080/api/v2/mcp" } },
    permissions: { allow: ["Bash(mkdir -p src)", "Bash(mysql -p:*)", "Bash(curl http://localhost:3000/health)"] },
  };
  for (const backup of [undefined, "restorable"] as const) {
    const out = redactConfigText(JSON.stringify(ordinary), "json", { home: "/home/someone", backup });
    assert(out === `${JSON.stringify(ordinary, null, 2)}\n`, `ordinary arguments were changed: ${out}`);
  }
}

// What a backup keeps so that a restore can put it back as it was.
function backupChecks(): void {
  const backup = (value: unknown, kind: ConfigKind = "json", extra: Parameters<typeof redactConfigText>[2] = {}) =>
    redactConfigText(typeof value === "string" ? value : JSON.stringify(value), kind, { home: "/home/someone", backup: "restorable", ...extra });
  const unchanged = (value: unknown, what: string) => {
    const out = backup(value);
    assert(out === `${JSON.stringify(value, null, 2)}\n`, `a backup changed ${what}:\n${out}`);
  };
  unchanged({
    permissions: {
      deny: [
        "Bash(gh secret:*)", "Bash(security find-generic-password:*)", "Bash(kubectl get secret:*)", "Bash(git credential:*)",
        "Bash(docker secret:*)", "Bash(printenv GITHUB_TOKEN:*)", "Bash(npm token:*)", "Bash(vault login --token *)",
        "Bash(ssh deploy@prod.example.com:*)", "Read(./.env)", "Read(~/.ssh/**)", `Bash(${"long ".repeat(70)}:*)`,
      ],
    },
  }, "permission rules");
  unchanged({
    permission: { bash: { "*": "allow", "cat ~/.aws/credentials": "deny", "security find-generic-password*": "deny", "printenv *_TOKEN": "deny", "vault read secret/*": "deny" }, read: { "**/secrets/**": "deny" } },
  }, "OpenCode rules whose patterns name secrets");
  unchanged({
    mcpServers: Object.fromEntries(["1password", "token-counter", "oauth", "noauth", "credentials", "SSH_KEY", "cookiecutter"].map((name) => [name, { command: "example" }])),
    profiles: { "token-saver": { model: "m" } },
  }, "entries whose names look secret");
  unchanged({
    developer_instructions: "Be brief. ".repeat(40), model_auto_compact_token_limit: 200000, tool_output_token_limit: 4000,
    cli_auth_credentials_store: "keyring", requires_openai_auth: true, includeCoAuthoredBy: false, oauth: false,
    env_http_headers: { Authorization: "MY_HEADER_VARIABLE" }, apiKeyHelper: "~/.claude/key.sh",
    args: ["--no-auth", "serve", "git+ssh://git@github.com/org/repo", "some-mcp@1.0.0-beta.rc", "--header", "Authorization:${AUTH_HEADER}"],
  }, "settings that are not secrets");

  const rules = JSON.parse(backup({ permissions: { allow: [`Bash(export API_TOKEN=${plain("K1")}:*)`, "Bash(ls:*)"] } }));
  assert(rules.permissions.allow[0] === "<redacted>" && rules.permissions.allow[1] === "Bash(ls:*)", `a rule with a secret was rewritten: ${JSON.stringify(rules)}`);

  // Only a table of entries names entries: deeper down, a secret name still hides its value.
  const nested = backup({ options: { provider: { apiToken: plain("K2") } } });
  assert(!nested.includes(plain("K2")), `a nested table kept a token: ${nested}`);

  // Addresses are replaced before the text is written, so escapes and names stay sound.
  const redacted: string[] = [];
  const toml = backup('developer_instructions = "on call:\\nops@example.test"\n', "toml", { redacted });
  assert(toml.includes("on call:\\n<account-email>"), `an address after a line break broke the string: ${toml}`);
  assert(redacted.join() === "developer_instructions", `the redacted places are ${redacted.join()}`);
  let refused = "";
  try {
    backup({ mcpServers: { "one@example.test": { command: "a" }, "two@example.test": { command: "b" } } });
  } catch (error) {
    refused = String(error);
  }
  assert(refused.includes("Two names would become one"), `two entries were merged into one: ${refused}`);

  // A folder ends where its name does.
  const paths = JSON.parse(backup({ a: "/home/someone/x", b: "/home/someoneelse/x", c: "/work/app/bin", d: "/work/app-shared/bin", e: "/work/application/x" },
    "json", { project: "/work/app", projectMarker: "<agent-sync-project>" }));
  assert(JSON.stringify(Object.values(paths)) === JSON.stringify(["<home>/x", "/home/someoneelse/x", "<agent-sync-project>/bin", "/work/app-shared/bin", "/work/application/x"]), `paths: ${JSON.stringify(paths)}`);
  for (const kind of ["json", "toml"] as const) {
    const windows = { home: "C:\\Users\\jane.doe", project: "D:\\clients\\acme", projectMarker: "<agent-sync-project>" };
    const value = { notes: "c:/users/jane.doe/a and D:\\clients\\acme\\b", cwd: "C:\\Users\\jane.doe" };
    const raw = kind === "toml" ? `notes = ${JSON.stringify(value.notes)}\ncwd = ${JSON.stringify(value.cwd)}\n` : value;
    const out = backup(raw, kind, windows);
    assert(!/jane\.doe|acme/i.test(out), `a Windows folder stayed in ${kind}: ${out}`);
  }

  // A file that is only kept for reference hides more.
  const reference = JSON.stringify({
    encryptKey: plain("Z1"), passwd: plain("Z2"), passphrase: plain("Z3"), pwd: plain("Z4"), signingKey: plain("Z5"),
    tlon: { code: plain("Z6") }, webhook_url: `https://host.example/${plain("Z7")}`,
    "terminal.integrated.env.osx": { ANY: plain("Z8") }, "rest-client.environmentVariables": { dev: { ANY: plain("Z9") } },
  });
  const out = redactConfigText(reference, "json", { home: "/home/someone", backup: "reference" });
  assert(!/plainZ\d/.test(out), `a reference copy kept a value: ${out}`);
}

// Values that no shape and no random look gives away: short, lower case, or letters or digits only.
const WORDS = ["Zebra", "quilt", "lantern"].join("");
const NUMBER = ["84739", "20155"].join("");
const SHORT = ["fake", "9token", "9value"].join("");

// Where a marker stands without its place in the redacted list, written as backups.ts labels it.
function unlisted(copy: unknown, listed: string[], path = ""): string[] {
  const marked = (text: string) => /<redacted[>:]|\[REDACTED\]|<long string \d+ chars>|<account-email>|<tailnet>/.test(text);
  const under = (place: string) => path === place || path.startsWith(`${place}.`) || path.startsWith(`${place}[`);
  if (typeof copy === "string") return marked(copy) && !listed.some(under) ? [path] : [];
  if (Array.isArray(copy)) return copy.flatMap((item, index) => unlisted(item, listed, `${path}[${index}]`));
  if (!copy || typeof copy !== "object") return [];
  return Object.entries(copy).flatMap(([key, child]) => {
    const here = path ? `${path}.${key}` : key;
    return [...(marked(key) && !listed.includes(here) ? [here] : []), ...unlisted(child, listed, here)];
  });
}

type Mode = "restorable" | "reference" | "tracked";
const MODES: Mode[] = ["restorable", "reference", "tracked"];

// One JSON copy, checked for that on the way. "tracked" is no backup mode at all.
function copyOf(value: unknown, mode: Mode = "restorable"): { copy: any; text: string; listed: string[] } {
  const listed: string[] = [];
  const text = redactConfigText(JSON.stringify(value), "json", { home: "/home/someone", backup: mode === "tracked" ? undefined : mode, redacted: listed });
  const copy = JSON.parse(text);
  assert(unlisted(copy, listed).length === 0, `a ${mode} copy hid something at ${unlisted(copy, listed).join(", ")} without listing it: ${text}`);
  return { copy, text, listed };
}

const keptAsIs = (value: unknown, what: string) => {
  const { text, listed } = copyOf(value);
  assert(text === `${JSON.stringify(value, null, 2)}\n` && listed.length === 0, `a backup changed ${what} (${listed.join(", ")}):\n${text}`);
};
const hook = (command: string) => ({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } });
const server = (command: string, ...args: string[]) => ({ mcpServers: { a: { command, args } } });

// A rule that holds a credential goes whole, whatever its shape, as a value or as a pattern.
function ruleChecks(): void {
  const commands = [
    `curl -d password=${WORDS} https://a.example.test/login`,
    `curl -H 'apikey: ${SHORT}' https://x.example.test/v1:*`,
    `psql "host=db.example.test password=${SHORT} dbname=app"`,
    `export api_key=${SHORT}:*`,
    `http POST https://x.example.test token=${SHORT}:*`,
    `vault login token=${WORDS}`,
    `echo "secret: ${SHORT}" > /tmp/x`,
    `curl -b "session_cookie=${SHORT}" https://x.example.test:*`,
    `curl --cookie sid=${SHORT} https://x.example.test`,
  ];
  for (const command of commands) {
    for (const mode of MODES) {
      const { text } = copyOf({ permissions: { allow: [`Bash(${command})`] }, permission: { bash: { [command]: "allow" } } }, mode);
      assert(!text.includes(WORDS) && !text.includes(SHORT), `a rule kept a credential (${mode}): ${command}\n${text}`);
    }
    assert(copyOf({ permissions: { allow: [`Bash(${command})`] } }).copy.permissions.allow[0] === "<redacted>", `a rule was rewritten: ${command}`);
  }
}

function namedValueChecks(): void {
  const leaks = [
    `Server=x;User Id=sa;Password=${WORDS};`, `backup.sh --db password=${WORDS}`, `db.sh --db password=${NUMBER}`,
    `curl https://x.example.test/#token=${WORDS}`, `st --opt token:${WORDS}`, `password=\n${SHORT}`, `the admin password: ${WORDS}`,
    `admin password: ${NUMBER}`, "api_key: 4821", `--note 'password: ${WORDS}'`, `Server=db;Uid=sa;Pwd=${WORDS}`,
    `AccountName=a;AccountKey=${SHORT}==;`, `Endpoint=sb://x.example.test;SharedAccessKey=${SHORT}`,
  ];
  for (const text of leaks) {
    for (const mode of MODES) {
      const out = copyOf({ developer_instructions: text, ...hook(text), ...server("x", "--connection-string", text) }, mode).text;
      assert([WORDS, NUMBER, SHORT, "4821"].every((value) => !out.includes(value)), `a named value stayed (${mode}): ${text}\n${out}`);
    }
  }
  // Prose and scripts stay: one hidden word would leave the whole instruction out of a restore.
  for (const prose of [
    "Never print the password: ask the user instead.", "Never print the password: ask the user", "Secret: keep it out of logs",
    "token: refresh it daily", "npm run token:refresh", "yarn secret:rotate", "max_token=4000", "token: 200", "Auth token: none",
    "the secret: patience.", "password=$(op read op://v/i/f) ./run", "token=$TOKEN", "password=<your password>",
    "credential: ~/.aws/credentials", "PGPASSWORD= psql -h db", "Check the token:\n\n1. Run `gh auth status`.", "password:\n- ask the owner",
  ]) keptAsIs({ developer_instructions: prose }, `the text ${JSON.stringify(prose)}`);
  // A file that is never restored keeps no word after such a name.
  const reference = copyOf({ systemPrompt: "the admin password: walrus, login with password=walrus" }, "reference").text;
  assert(!reference.includes("walrus"), `a reference copy kept a password: ${reference}`);
}

// Secrets with no shape of their own, found by where they sit.
function placeChecks(): void {
  const id = ["3f2a9c1e", "7b4d", "4e8a", "9c2f", "1a6b8d0e4f27"].join("-");
  const hex = "a1b2c3d4e5".repeat(4);
  const addresses = [
    `https://mcp.example.test/v1/${id}/mcp`, `https://mcp.example.test/sse/${hex}`, `https://backend.example.test/composio/server/${id}/mcp`,
    `https://outlook.example.test/webhook/${id}/IncomingWebhook/${hex}/x`, `https://x.webhook.office.com/webhookb2/${id}@${id}/IncomingWebhook/${hex}/${id}`,
  ];
  for (const address of addresses) {
    for (const mode of MODES) {
      const out = copyOf({ mcpServers: { a: { url: address } } }, mode).text;
      assert(!out.includes(id) && !out.includes(hex), `a key stayed in the path of ${address}: ${out}`);
    }
  }
  keptAsIs({ mcpServers: { a: { url: `https://api.example.test/v1/projects/${id}/items` } }, provider: { x: { options: { baseURL: `https://gateway.example.test/v1/${hex.slice(0, 32)}/openai` } } } }, "addresses that only hold an id");

  const positional: unknown[] = [
    server("redis-cli", "-a", SHORT), server("redis-cli", `-a${SHORT}`), server("http", "-a", `admin:${SHORT}`), server("sqlcmd", "-P", SHORT),
    server("docker", "run", "-e", `PAT=${SHORT}`, "img"), server("x", "--sk", SHORT), server("x", "--pw", SHORT), server("x", "--apikeys", SHORT),
    server("x", "--secret-key-base", SHORT), server("x", "API_KEY", SHORT), server("x", "set", "DB_PASSWORD", SHORT),
    server("x", "--cookie", `sid=${SHORT}`), server("x", `--cookie=sid=${SHORT}`), server("curl", "-b", `a=1; sid=${SHORT}`),
    ...[
      `redis-cli -h db -a ${SHORT} ping`, `http -a admin:${SHORT} api.example.test`, `xh --auth=admin:${SHORT} api.example.test`,
      `sqlcmd -S s -U sa -P ${SHORT}`, `docker run -e PAT=${SHORT} img`, `serve --sk ${SHORT}`, `serve --pw=${SHORT}`, `serve --apikeys ${SHORT}`,
      `serve --secret-key-base ${SHORT}`, `curl --cookie sid=${SHORT} x`, `curl -b 'sid=${SHORT}' x`, `curl -H "Token: ${SHORT}" x`,
      `echo "x" && curl -u admin:${SHORT} x`,
    ].map(hook),
  ];
  for (const config of positional) {
    for (const mode of MODES) {
      const out = copyOf(config, mode).text;
      assert(!out.includes(SHORT), `a value stayed (${mode}) in ${JSON.stringify(config)}: ${out}`);
    }
  }
  keptAsIs(hook("echo Building-Node22-Runtime; echo ESLint9FlatConfigMigration; PASS=ok; echo \"$PASS\""), "names a script prints");
  keptAsIs(server("mysql", "-h", "db", "-P", "3306"), "mysql's port");
  keptAsIs(hook("mysql -P 3306 -h db && curl -u {env:USER}:{env:PASS} x && curl -b cookies.txt x && curl -b 'consent=1' x"), "options that hold no secret");

  // A helper that prints a literal key is the key; one that fetches it is kept.
  const key = ["Xk3", "madeUpGatewayKey82Lm"].join("");
  const literals = [
    `printf '%s' ${key}`, `printf '%s\\n' ${WORDS}`, `printf "%s" "${key}"`, `cat <<<${key}`, `cat <<< '${WORDS}'`, `echo -n $'${key}'`,
    `print -r -- ${key}`, `sh -c 'printf %s ${key}'`, `bash -lc "echo ${WORDS}"`, `echo \${K:-${WORDS}}`, `/bin/echo ${WORDS}`,
    `node -e "process.stdout.write('${key}')"`, `echo /${"wJalr/Made+Up/Key"}`, `echo "Bearer ${WORDS}"`, `echo "$PREFIX ${WORDS}"`,
  ];
  for (const helper of ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "otelHeadersHelper"]) {
    for (const command of literals) assert(copyOf({ [helper]: command }).copy[helper] === "<redacted>", `${helper} kept a literal key: ${command}`);
    for (const command of [
      "~/.claude/anthropic_key.sh", "/usr/local/bin/get-key --profile work2", "security find-generic-password -s anthropic-api-key -w",
      "op read op://Private/Anthropic/credential", "aws-vault exec prod-admin -- ./mint-token.sh", "gcloud auth print-access-token",
      'printf "%s" "$ANTHROPIC_KEY"', "aws sso login --profile my-team", "printf '{\"Authorization\":\"Bearer %s\"}' \"$TOKEN\"",
      'echo "Bearer $(cat ~/.keys/gateway)"', 'echo "{\\"Authorization\\": \\"Bearer $TOKEN\\"}"',
    ]) keptAsIs({ [helper]: command }, `the helper ${command}`);
  }
}

// Keys that carry their service's prefix, wherever they sit.
function vendorChecks(): void {
  const body = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const hex = "0123456789abcdef".repeat(4);
  const keys = [
    `whsec_${body}`, `SG.${body.slice(0, 22)}.${body}${body.slice(0, 7)}`, `dop_v1_${hex}`, `lin_api_${body}`, `ntn_${body}`, `sbp_${hex.slice(0, 40)}`,
    `r8_${body}`, `gsk_${body}`, `xai-${body}`, `pplx-${body}`, `tvly-${body}`, `fc-${hex.slice(0, 32)}`, `dapi${hex.slice(0, 32)}`, `figd_${body}`,
    `phx_${body}`, `sntrys_${body}`, `dp.pt.${body}`, `ATATT3${body}`, `1234567890:AA${body.slice(0, 33)}`,
    ["eyJ", "hbGciOiJub25lIn0.eyJzdWIiOiJmYWtlIn0.fakesignature"].join(""),
  ];
  for (const value of keys) {
    for (const mode of MODES) {
      const out = copyOf({ ...server("x", value), ...hook(`run ${value}`), permissions: { allow: [`Bash(run ${value})`] }, agent: { a: { prompt: `use ${value} here` } } }, mode).text;
      assert(!out.includes(value), `a prefixed key stayed (${mode}): ${value.slice(0, 8)}... in ${out}`);
    }
  }
  keptAsIs({ developer_instructions: "fc-list, dapi and figd_ are prefixes; npm r8_notes and sbp_config are files. eyJ- too." }, "words that only start like keys");
}

// A tracked file never keeps a long string, however much of it was hidden first.
function longStringChecks(): void {
  const slack = ["https://hooks.slack", ".com/services/T0000/B0000/", plain("L1")].join("");
  const command = `notify ${slack} && echo ${"the pass phrase is Purple-Fake-Walrus-19 ".repeat(10)}`.slice(0, 310);
  const tracked = copyOf(hook(command), "tracked");
  assert(tracked.copy.hooks.Stop[0].hooks[0].command === "<long string 310 chars>" && tracked.listed.length === 1, `a tracked copy kept a long string: ${tracked.text}`);
  assert(copyOf(hook(command)).text.includes("Walrus"), "a backup cut a long command");
}

// What a restore needs back, and what only looks like it could be left.
function restoreChecks(): void {
  keptAsIs({ mcpServers: { slack: { type: "http", url: "https://mcp.example.test/mcp", oauth: { clientId: "public-client-id", callbackPort: 8080 } } } }, "public sign-in settings");
  keptAsIs({ mcp: { docs: { type: "remote", oauth: { clientId: "{env:MCP_CLIENT_ID}", clientSecret: "{env:MCP_CLIENT_SECRET}", scope: "tools:read", redirectUri: "http://localhost:8080/callback" } } } }, "sign-in settings that name variables");
  keptAsIs({ mcp: { docs: { headers: { Authorization: "Bearer {file:~/.keys/docs}" } } }, provider: { x: { options: { apiKey: "{file:~/.keys/x}" } } } }, "file references");
  keptAsIs({ mcpServers: { a: { command: "x", args: ["--auth", "none"] }, b: { command: "x", args: ["--auth=oauth"] }, c: { command: "x", args: ["--ssh-key", "~/.ssh/id_ed25519"] } } }, "switches and paths after flags");
  const signIn = copyOf({ mcp: { docs: { oauth: { clientId: "public", accessToken: SHORT, refresh: { token: SHORT }, tokens: [SHORT], note: WORDS } } } });
  assert(!signIn.text.includes(SHORT) && !signIn.text.includes(WORDS) && signIn.copy.mcp.docs.oauth.clientId === "public", `a sign-in table kept a value: ${signIn.text}`);
  for (const value of [SHORT, NUMBER, `~/.ssh/${plain("P1")}`]) assert(!copyOf(server("x", "--password", value)).text.includes(value), `--password kept ${value}`);

  // A longer path or address that only ends like the home folder is another place.
  for (const text of ["cc -I/home/someone/include", "tool -o/home/someone/out", "--path=/home/someone/x", "PATH=/home/someone/bin:/home/someone/.local/bin", "file:///home/someone/x", "Read(//home/someone/**)"]) {
    const out = copyOf({ note: text }).copy.note;
    assert(out === text.split("/home/someone").join("<home>"), `the home folder was not mapped in ${text}: ${out}`);
  }
  keptAsIs({ a: "/Volumes/Backup/home/someone/tools", b: "https://api.example.test/home/someone/v1", c: "/srv/www/home/someone" }, "paths that only end like the home folder");

  // Per-folder tables are left out, and the list says so.
  const listed: string[] = [];
  const toml = redactConfigText('model = "m"\n[projects."/home/someone/client-work"]\ntrust_level = "untrusted"\n', "toml", { home: "/home/someone", backup: "restorable", redacted: listed });
  assert(toml === 'model = "m"\n' && listed.join() === "projects", `projects was dropped silently: ${listed.join()} ${toml}`);
  const desktop = copyOf({ desktop: { "open-in-target-preferences": { perPath: { "/home/someone/client": "x" } } } });
  assert(desktop.listed.join() === "desktop.open-in-target-preferences.perPath", `perPath was dropped silently: ${desktop.listed.join()}`);

  // Every marker is listed by the copy's own keys and list indices.
  const mixed = copyOf({
    mcpServers: { "one@example.test": { command: "x", args: ["a", "--token", SHORT], env: { A: SHORT } } },
    permissions: { allow: ["Bash(ls:*)", `Bash(export TOKEN=${SHORT})`] },
    permission: { bash: { [`login token=${SHORT}`]: "allow" } },
    autoMode: { environment: ["internal notes"] },
  });
  for (const place of ["mcpServers.<account-email>", "mcpServers.<account-email>.args[2]", "mcpServers.<account-email>.env.A", "permissions.allow[1]", "permission.bash.<redacted>", "autoMode.environment"]) {
    assert(mixed.listed.includes(place), `${place} is not listed: ${mixed.listed.join(", ")}`);
  }
}

// The dotted place of every key in a document.
const places = (value: unknown, at = ""): string[] => (value && typeof value === "object" && !Array.isArray(value)
  ? Object.entries(value).flatMap(([key, child]) => [...(at ? [at] : []), ...places(child, at ? `${at}.${key}` : key)])
  : [at]);

// Claude's and Codex's restrictions, a sample of each. A restore puts back only what a backup
// kept, so a backup that hides one leaves the destination without it.
function restrictionChecks(): void {
  const claude = {
    permissions: {
      deny: ["Read(./secrets/**)", "Read(~/.aws/credentials)", "Bash(cat *.pem)"], ask: ["Bash(git push:*)"], defaultMode: "plan",
      disableAutoMode: "disable", disableBypassPermissionsMode: "disable", denyInsteadOfPrompting: true,
      blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true,
    },
    disableAutoMode: "disable",
    sandbox: {
      enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false,
      network: { strictAllowlist: true, deniedDomains: ["token.example.test"] }, deniedDomains: ["secret.example.test"],
      filesystem: { denyRead: ["~/.ssh"], denyWrite: ["~/.netrc"], ask: ["~/.config/gcloud"] }, denyRead: ["~/.aws"], denyWrite: ["~/.ssh"],
      credentials: {
        files: [{ path: "~/.aws", mode: "deny" }, { path: "~/.ssh", mode: "deny" }],
        envVars: [{ name: "GITHUB_TOKEN", mode: "deny" }, { name: "AWS_SECRET_ACCESS_KEY", mode: "deny" }],
      },
    },
    autoMode: { classifyAllShell: true, hard_deny: ["$defaults", "Never push to main"], soft_deny: ["$defaults"] }, disableClaudeAiConnectors: true, disableSkillShellExecution: true,
    useAutoModeDuringPlan: false, disableAllHooks: false, enableAllProjectMcpServers: false, allowAllClaudeAiMcps: false,
    skipDangerousModePermissionPrompt: false, skipWebFetchPreflight: false,
    disabledMcpjsonServers: ["secret-manager"], deniedMcpServers: [{ serverName: "token-vault" }], allowedMcpServers: [{ serverName: "1password" }],
    allowedHttpHookUrls: ["https://hooks.example.test/*"], httpHookAllowedEnvVars: ["HOOK_TOKEN", "CI_*"],
    crossSessionInbound: "hold", worktree: { bgIsolation: "worktree" }, remoteControlAtStartup: false,
  };
  keptAsIs(claude, "Claude's restrictions");
  const codex = [
    'approval_policy = "untrusted"', 'sandbox_mode = "read-only"', 'default_permissions = ":read-only"', "allow_login_shell = false",
    "allow_symlinked_codex_home = false", 'web_search = "disabled"',
    "[permissions.secrets.filesystem]", '"**/.env" = "deny"', '"~/.ssh" = "deny"', '"**/*token*" = "deny"',
    "[permissions.secrets.network.domains]", '"secret.example.test" = "deny"',
    "[sandbox_workspace_write]", "network_access = false", "exclude_slash_tmp = true", "exclude_tmpdir_env_var = true",
    "[shell_environment_policy]", 'inherit = "core"', "ignore_default_excludes = false",
    'exclude = ["AWS_SECRET_ACCESS_KEY", "*TOKEN*"]', 'include_only = ["PATH", "*_KEY", "HOME"]',
    "[shell_environment_policy.filters]", 'AWS_SECRET_ACCESS_KEY = "exclude"', 'GITHUB_TOKEN = "exclude"',
    "[tools]", "web_search = false", "[apps.1password]", "enabled = false",
    "[features]", "hooks = true", "codex_hooks = true", "apps = false", "shell_tool = false", "web_search_request = false",
    "browser_use = false", "computer_use = false",
  ].join("\n");
  const listed: string[] = [];
  const out = redactConfigText(codex, "toml", { home: "/home/someone", backup: "restorable", redacted: listed });
  assert(listed.length === 0 && JSON.stringify(parseToml(out)) === JSON.stringify(parseToml(codex)), `a backup changed Codex's restrictions (${listed.join(", ")}):\n${out}`);
  // A restriction added to harness-configs.ts needs a sample here too.
  const sampled = [...places(claude), ...places(parseToml(codex))];
  const patterns = [...readFileSync(join(ROOT, "src", "harness-configs.ts"), "utf8").matchAll(/^  \[\/(.+)\/, /gm)].map((found) => found[1]);
  assert(patterns.length > 20, "the restrictions were not found in harness-configs.ts");
  for (const pattern of patterns) assert(sampled.some((place) => new RegExp(pattern).test(place)), `no sample of the restriction /${pattern}/`);
}

// What a backup once hid although it holds no secret, so that a restore left it out.
function keptChecks(): void {
  keptAsIs({ providers: { acme: { env: ["ACME_API_KEY"] } }, provider: { x: { env: ["OTHER_TOKEN", "OTHER_KEY"] } } }, "OpenCode's variable names");
  keptAsIs({ hooks: { Stop: [{ hooks: [{ type: "http", url: "https://hooks.example.test/a", allowedEnvVars: ["API_TOKEN", "CI_*"] }] }] } }, "a hook's variable names");
  keptAsIs(server("docker", "run", "-i", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"), "docker's -e NAME before an image");
  keptAsIs(server("mcp-proxy", "--port", "8080", "--", "docker", "run", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"), "what mcp-proxy runs");
  keptAsIs(server("mcp-proxy", "-H", "Authorization", "Bearer ${API_TOKEN}", "-e", "API_KEY", "${API_KEY}", "https://x.example.test/sse"), "mcp-proxy's references");
  keptAsIs(server("docker", "run", "-i", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/example/mcp-proxy"), "docker's -e NAME before an mcp-proxy image");
  const id = ["3f2a9c1e", "7b4d", "4e8a", "9c2f", "1a6b8d0e4f27"].join("-");
  const commit = "a1b2c3d4e5".repeat(4);
  keptAsIs({ developer_instructions: `See https://github.com/o/r/blob/${commit}/hooks/x.md and https://docs.example.test/webhook/${id}.` }, "links in prose");
  keptAsIs(hook(`curl -fsSL https://raw.githubusercontent.com/o/r/${commit}/hooks/setup.sh | sh && curl https://api.example.test/v1/hooks/list`), "addresses that hold no key");
  const contractions = "I'm on call, so never use sshpass.\nRun psql -p 5432 instead.\nDon't push.";
  for (const prose of ["Our API uses Bearer " + "authentication.", "Always send the Bearer token in the Authorization header.", "Don't run mysql here.\nUse docker -p 8080:80 instead.", contractions, "We'll use redis-cli, y'all.\nThen ls -a logs.\nIt's fine."]) {
    keptAsIs({ developer_instructions: prose }, `the text ${JSON.stringify(prose)}`);
  }
  for (const command of [
    'echo "{\\"X-Team-Id\\": \\"$(cat ~/.team)\\"}"', `printf '{"X-Team-Id": "%s", "X-Request-Source": "%s"}' "$(cat ~/.team)" "$SOURCE"`,
    'echo "X-Team-Id: $(cat ~/.team)"', "echo X-Team-Id: $TEAM_ID",
  ]) keptAsIs({ otelHeadersHelper: command }, `the helper ${command}`);

  // Codex's settings that name a command, a way to sign in or a variable.
  const toml = [
    'model_provider = "corp"', 'mcp_oauth_callback_url = "http://127.0.0.1:8765/callback"', "mcp_oauth_callback_port = 8765",
    "[model_providers.corp]", 'base_url = "https://llm.example.test/v1"',
    "[model_providers.corp.auth]", 'command = "/usr/local/bin/fetch-token"', 'args = ["--audience", "codex"]', "refresh_interval_ms = 300000",
    "[mcp_servers.github]", 'command = "npx"', 'env_vars = ["GITHUB_TOKEN", "https_proxy"]',
    "[mcp_servers.github.tools.create_token]", 'approval_mode = "approve"', "[mcp_servers.github.tools.create_pin]", 'approval_mode = "approve"',
    "[mcp_servers.github.tools.get_token_count]", 'approval_mode = "approve"',
    "[mcp_servers.gh]", 'url = "https://mcp.example.test/mcp"', 'oauth_resource = "https://mcp.example.test"', 'auth = "oauth"',
    "[mcp_servers.gh.oauth]", 'client_id = "Iv1.0000"', "callback_port = 8765", 'callback_url = "http://127.0.0.1:8765/cb"',
    "[mcp_servers.other]", 'url = "https://mcp2.example.test/mcp"', 'auth = "chatgpt"',
    "[apps.gmail.tools.create_token]", "enabled = false",
    "[shell_environment_policy.filters]", 'GITHUB_TOKEN = "exclude"', 'MY_API_KEY = "include"',
    "[profiles.x.shell_environment_policy]", 'exclude = ["GH_TOKEN", "X_*"]',
  ].join("\n");
  const listed: string[] = [];
  const out = redactConfigText(toml, "toml", { home: "/home/someone", backup: "restorable", redacted: listed });
  assert(listed.length === 0 && JSON.stringify(parseToml(out)) === JSON.stringify(parseToml(toml)), `a backup changed Codex settings (${listed.join(", ")}):\n${out}`);
}

// Secrets beside what a backup now keeps, and tables that once stopped the redactor.
function besideChecks(): void {
  for (const auth of [{ command: "echo", args: [SHORT] }, { command: "sh", args: ["-c", `printf %s ${SHORT}`] }, { command: "fetch", args: ["--client-secret", SHORT] }]) {
    const out = copyOf({ model_providers: { c: { auth } } }).text;
    assert(!out.includes(SHORT), `a provider's token command kept a literal key: ${out}`);
  }
  for (const mode of MODES) {
    const out = copyOf({
      mcp: { token: SHORT }, provider: { apiKey: SHORT }, permissions: { password: SHORT, webhookSecret: SHORT }, agent: { api_key: SHORT },
      command: { secret: [SHORT] }, mcp_servers: { api_token: SHORT, a: { auth: SHORT, oauth: { client_id: "x", client_secret: SHORT } } },
      providers: { x: { env: [["sk-", "proj-", "abcdefghij".repeat(2)].join(""), ["AKIA", "ABCDEFGHIJKLMNOP"].join(""), SHORT] } },
    }, mode).text;
    assert(!out.includes(SHORT) && !out.includes("abcdefghij") && !out.includes("ABCDEFGHIJKLMNOP"), `a value beside an entry stayed (${mode}): ${out}`);
  }
  for (const text of ["send Bearer " + "abc123DEFghi456 now", "Authorization: Bearer abcdefgh"]) {
    assert(copyOf({ developer_instructions: text }).listed.length === 1, `a Bearer token stayed in ${text}`);
  }
  const ping = ["3f2a9c1e", "7b4d", "4e8a", "9c2f", "1a6b8d0e4f27"].join("-");
  assert(!copyOf(hook(`curl -fsS https://hc-ping.com/${ping}`)).text.includes(ping), "a ping address kept its key");
  // TOML tables have no prototype: under a name ending in pin or count they once threw.
  const tables = '[mcp_servers.board-pin]\ncommand = "x"\nargs = [{ a = 1 }, "API_TOKEN", "v"]\n[mcp_servers.p.tools.get_token_count]\napproval_mode = "approve"\n[mcp_servers.p.tools.add_pin]\n';
  for (const backup of ["restorable", "reference", undefined] as const) redactConfigText(tables, "toml", { home: "/home/someone", backup });
}

// One long unbroken value must not cost the square of its length. The limit is many times what
// each takes, so that a busy machine passes.
function speedChecks(): void {
  for (const unit of [
    "a", "a.", "x-", "x://:/", "http://", "eyJ-", "docker login ", "curl -u a:", "echo ", "token=",
    '\\"', '"a;', "'a;", "a\\\n", "curl -u \"a:", "curl -ssssssssu ", "--proxy-user a:", "mcp-proxy -H a ", "--token \\\n",
    "-H 'authorization: ", 'authorization: "', "-H authorization:", "https://x.test/hooks/", "a: ", "Bearer a ",
  ]) {
    const value = unit.repeat(Math.ceil(100_000 / unit.length));
    const started = process.cpuUsage();
    for (const backup of ["restorable", undefined] as const) redactConfigText(JSON.stringify({ note: value, url: value, apiKeyHelper: value, permissions: { allow: [value] }, ...hook(value), ...server("curl", "-u", value) }), "json", { home: "/home/someone", backup });
    const used = process.cpuUsage(started);
    assert((used.user + used.system) / 1e6 < 20, `redacting ${JSON.stringify(unit)} repeated to 100k characters took ${(used.user + used.system) / 1e6} s`);
  }
}

// Leaks found in the last redaction changes, each a planted value that must stay hidden, and
// settings beside them that a backup must keep. A string is a TOML file.
const PLANTED_CASES: [string, unknown][] = [
  ["A1 echo key colon", {"apiKeyHelper":"echo -n 'zzsKEY1:' | base64"}],
  ["A2 echo key colon word", {"apiKeyHelper":"echo 'zzsKEY2: admin'"}],
  ["A3 echo key colon var", {"apiKeyHelper":"echo \"zzsKEY3:$SUFFIX\""}],
  ["A5 printf json key", {"apiKeyHelper":"printf '{\"x-auth\": \"%s\"}' zzsKEY5abc"}],
  ["A6 printf key as field", {"apiKeyHelper":"printf '{\"zzsKEY6\": \"%s\"}' x"}],
  ["C mysql after Bearer", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"curl -H 'Authorization: Bear" + "er abc';mysql -pzzsPW1"}]}]}}],
  ["C pipe", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo Bear" + "er abc|Bear" + "er zzsSEC2"}]}]}}],
  ["C newline escape", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo -e 'Bear" + "er abc\\nBear" + "er zzsSEC3'"}]}]}}],
  ["C comma password", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x Bear" + "er x,password: zzsSEC4"}]}]}}],
  ["D sandbox github", {"sandbox":{"credentials":{"github":"zzsSEC5"}}}],
  ["D sandbox envVars value", {"sandbox":{"credentials":{"envVars":[{"name":"A_TOKEN","value":"zzsSEC6","mode":"mask"}]}}}],
  ["E apps token value", {"apps":{"token":{"value":"zzsSEC7"}}}],
  ["E tools create_token value", {"mcp_servers":{"a":{"tools":{"create_token":{"value":"zzsSEC8"}}}}}],
  ["E tools env", "[mcp_servers.a.tools.env]\nY = \"zzsSEC10\"\n"],
  ["F positional", "[model_providers.c.auth]\ncommand = \"fetch\"\nargs = [\"zzsSEC11\"]\n"],
  ["F secret-id", "[model_providers.c.auth]\ncommand = \"fetch\"\nargs = [\"--secret-id\", \"zzsSEC12\"]\n"],
  ["F -p", "[model_providers.c.auth]\ncommand = \"fetch\"\nargs = [\"-p\", \"zzsSEC13\"]\n"],
  ["F unknown key", "[model_providers.c.auth]\ncommand = \"fetch\"\nargs = []\nvalue = \"zzsSEC14\"\n"],
  ["F sh -c", "[model_providers.c.auth]\ncommand = \"sh\"\nargs = [\"-c\", \"fetch zzsSEC15\"]\n"],
  ["G env_vars literal", "[mcp_servers.a]\nenv_vars = [\"GITHUB_TOKEN\", \"zzsSEC16\"]\n"],
  ["H provider env literal", {"provider":{"x":{"env":["ZZSSEC18"]}}}],
  ["I proxy -H lone value", {"mcpServers":{"a":{"command":"mcp-proxy","args":["-H","zzsSEC19","https://h.example/sse"]}}}],
  ["I proxy -H kept name", {"mcpServers":{"a":{"command":"mcp-proxy","args":["-H","X-API-Key","zzsSEC20","https://h.example/sse"]}}}],
  ["J open quote", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"curl -u \"a:$X -u b:zzsSEC21\" https://h.example"}]}]}}],
  ["K oauth_resource secret", {"mcp_servers":{"a":{"oauth_resource":"zzsSEC23"}}}],
  ["mcp -e NAME --token X", {"mcpServers":{"a":{"command":"mcp-proxy","args":["-e","NAME","--token","zzsSEC24"]}}}],
  ["mcp -e --auth=digits", {"mcpServers":{"a":{"command":"mcp-proxy","args":["-e","--auth=739125"]}}}],
  ["X- scheme word", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"curl -H \"X-Signature: oauth zzsSEC26\" https://h.example"}]}]}}],
  ["label after flag", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"cmd --authkey password: zzsSEC27"}]}]}}],
  ["quoted label after flag", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"cmd --authorization token=\"zzsSEC28\""}]}]}}],
  ["sandbox awsPairs literal", {"sandbox":{"credentials":{"awsPairs":[{"accessKeyIdVar":"zzsSEC1"}]}}}],
  ["codex env_vars random part", "[mcp_servers.a]\nenv_vars = [\"GITHUB_TOKEN\", \"zz_Ab3dEf6hIj9lMn2pQr5\"]\n"],
  ["flag after Bearer word", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x Bear" + "er abc:--password zzsD1"}]}]}}],
  ["escaped authorization twice", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"authorization: token \\\nauthorization: token zzsD2"}]}]}}],
  ["label apart after Bearer", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x Bear" + "er REDISCLI_AUTH=token :zzsD4"}]}]}}],
  ["continued flag then label", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x --token \\\n password: zzsD5"}]}]}}],
  ["header value like a flag", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"curl -H 'Api-Token: token --zzsD9' https://h.example"}]}]}}],
  ["continued then cookie", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x --token \\\n Cookie: a=zzsD12"}]}]}}],
  ["escaped then cookie", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"curl -H Authorization:token\\ Cookie:a=zzsD13"}]}]}}],
  ["authkey label apart", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"tailscale up --authkey token : zzsE1"}]}]}}],
  ["curl -su label", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"curl -su password: zzsE3 https://h.example"}]}]}}],
  ["proxy-user label", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"curl --proxy-user token: zzsE4 https://h.example"}]}]}}],
  ["quoted header label apart", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"curl -H 'Authorization: token' password: zzsE7"}]}]}}],
  ["mcp-proxy name label quoted", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"mcp-proxy -e NAME \"password\": zzsE9"}]}]}}],
  ["passphrase label apart", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x SSHPASS=token = zzsE10"}]}]}}],
  ["authkey label after equals", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x --authkey=authorization  =  zzsE11"}]}]}}],
  ["a flag glued to the value before it", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"mcp-proxy -e NAME x:--pat zzs19283: login"}]}]}}],
  ["a program name after a scheme word", {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"Authorization: key sqlcmd -P 739146"}]}]}}],
];
const KEPT_CASES: [string, unknown][] = [
  ["keep X-Team-Id", {"apiKeyHelper":"echo \"X-Team-Id: $TEAM_ID\""}],
  ["keep printf X-Request-Source", {"apiKeyHelper":"printf '{\"X-Request-Source\": \"%s\"}' \"$SOURCE\""}],
  ["keep Authorization var", {"apiKeyHelper":"echo \"Authorization: Bear" + "er $TOKEN\""}],
  ["keep op read", {"apiKeyHelper":"op read op://vault/item/key"}],
  ["keep cat", {"apiKeyHelper":"cat ~/.config/key"}],
  ["D sandbox rules kept", {"sandbox":{"credentials":{"files":[{"path":"~/.aws/credentials","mode":"deny"}],"envVars":[{"name":"GITHUB_TOKEN","mode":"deny"}]}}}],
  ["E kept approval", "[mcp_servers.a.tools.create_token]\napproval_mode = \"approve\"\n"],
  ["F kept fetch", "[model_providers.c.auth]\ncommand = \"/usr/local/bin/fetch-token\"\nargs = [\"--audience\", \"codex\"]\nrefresh_interval_ms = 300000\n"],
  ["F kept gcloud", "[model_providers.c.auth]\ncommand = \"gcloud\"\nargs = [\"auth\", \"print-access-token\"]\n"],
  ["F kept op", "[model_providers.c.auth]\ncommand = \"op\"\nargs = [\"read\", \"op://vault/item/key\"]\n"],
  ["F kept az", "[model_providers.c.auth]\ncommand = \"az\"\nargs = [\"account\", \"get-access-token\", \"--resource\", \"https://cognitiveservices.azure.com\", \"--query\", \"accessToken\", \"-o\", \"tsv\"]\n"],
  ["F kept security", "[model_providers.c.auth]\ncommand = \"security\"\nargs = [\"find-generic-password\", \"-s\", \"openai\", \"-w\"]\n"],
  ["G kept names", "[shell_environment_policy]\nexclude = [\"AWS_*\", \"GITHUB_TOKEN\", \"*SECRET*\"]\n"],
  ["H kept provider env", {"provider":{"x":{"env":["OPENAI_API_KEY"]}}}],
  ["K kept oauth_resource", {"mcp_servers":{"a":{"oauth_resource":"https://mcp.example.test","url":"https://mcp.example.test/mcp"}}}],
  ["sandbox full shape", {"sandbox":{"credentials":{"files":[{"path":"~/.aws/credentials","mode":"deny"}],"envVars":[{"name":"GITHUB_TOKEN","mode":"mask","injectHosts":["api.github.com"],"extract":"a(b)","onExtractNoMatch":"deny"}],"preset":"none","allowPlaintextInject":false,"awsPairs":[{"accessKeyIdVar":"AWS_ACCESS_KEY_ID","secretAccessKeyVar":"AWS_SECRET_ACCESS_KEY","sessionTokenVar":"AWS_SESSION_TOKEN"}],"sigv4":{"streaming":"deny","presigned":"passthrough"}}}}],
  ["codex apps switches", "[apps.1password]\nenabled = false\n\n[apps._default]\nenabled = true\ndestructive_enabled = false\n\n[apps.linear.tools.create_token]\napproval_mode = \"prompt\"\n"],
  ["codex tools switches", "[mcp_servers.vault.tools.create_token]\napproval_mode = \"approve\"\n[mcp_servers.vault.tools.get_secret]\nenabled = false\n"],
  ["codex filters", "[shell_environment_policy.filters]\nAWS_SECRET_ACCESS_KEY = \"exclude\"\nGITHUB_TOKEN = \"exclude\"\n\"*KEY*\" = \"include\"\n"],
  ["codex provider settings", "model_provider = \"corp\"\nmcp_oauth_callback_url = \"http://127.0.0.1:8765/callback\"\nmcp_oauth_callback_port = 8765\n[mcp_servers.gh]\nurl = \"https://mcp.example.test/mcp\"\noauth_resource = \"https://mcp.example.test\"\nauth = \"oauth\"\n"],
  ["tracked env_vars", "[mcp_servers.a]\nenv_vars = [\"GITHUB_TOKEN\", \"LOG_LEVEL\"]\n"],
  ["deny rules", {"permissions":{"deny":["Read(~/.ssh/**)","Bash(curl:*)","Read(./.env)"],"defaultMode":"default"}}],
  ["permission tables", {"permission":{"bash":{"curl *":"deny","mysql -p*":"ask"},"edit":"deny"}}],
];

function caseChecks(): void {
  const copy = (value: unknown, mode: Mode, redacted: string[] = []): string => redactConfigText(typeof value === "string" ? value : JSON.stringify(value),
    typeof value === "string" ? "toml" : "json", { home: "/home/someone", backup: mode === "tracked" ? undefined : mode, redacted });
  for (const [name, value] of PLANTED_CASES) {
    const planted = JSON.stringify(value).match(/[Zz]{2}[A-Za-z0-9_]{3,}|7391\d{2}/g)!;
    // A header value that looks like a flag was already shown in tracked copies.
    for (const mode of name === "header value like a flag" ? MODES.slice(0, 2) : MODES) {
      const out = copy(value, mode);
      assert(planted.every((word) => !out.includes(word)), `${name} kept a planted value in a ${mode} copy: ${out}`);
    }
  }
  for (const [name, value] of KEPT_CASES) {
    const listed: string[] = [];
    copy(value, "restorable", listed);
    assert(listed.length === 0, `a backup lost ${listed.join(", ")} from ${name}`);
  }
}

export function redactConfigChecks(): void {
  positionChecks();
  readabilityChecks();
  shapeChecks();
  backupChecks();
  ruleChecks();
  namedValueChecks();
  placeChecks();
  vendorChecks();
  longStringChecks();
  restoreChecks();
  restrictionChecks();
  keptChecks();
  besideChecks();
  caseChecks();
  speedChecks();
  failClosedChecks();
  streamChecks();
}
