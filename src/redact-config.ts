// Redaction for the configuration the store copies off a machine: backups, and snapshots under
// agents/, which are tracked files. It works on the parsed structure, so a secret is found by
// where it sits as well as by its shape, and it fails closed: a file it cannot parse is not
// copied at all. It is best effort all the same: a secret with no shape, in no known place,
// passes through. No pattern here may run past its own next start, or one long line costs the
// square of its length.
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { COMMON_SCHEMES, HOME, NOT_A_TOKEN, OTHER_SCHEMES, SCHEMES, SENSITIVE_KEY, redactSecrets, redactText, tokenLike } from "./core.ts";

/** "json" covers JSONC. */
export type ConfigKind = "json" | "yaml" | "toml";

/**
 * How a backup copies a file. "restorable" keeps what a restore needs: long instructions,
 * permission rules as written, and plain settings whose names look secret. "reference" files are
 * never restored, so they hide more. With no mode nothing extra is kept: that is for tracked files.
 */
export type BackupMode = "restorable" | "reference";

export const HIDDEN = "<redacted>";
// Environment-style names such as OPENAI_KEY, SLACK_BOT_KEY, GITHUB_PAT and DB_PASS.
const ENV_SECRET_NAME = /(?:^|_)(?:KEY|PAT|PASS|PWD)$/;
const SIGNING_KEY = /(?:sign(?:ing)?|encrypt(?:ion)?)[._-]?key$/i;
const PASSWORD_WORDS = new Set(["passwd", "passphrase", "passcode", "pwd"]);
// A file that is never restored loses nothing by hiding these too.
const REFERENCE_WORDS = new Set(["secret", "secrets", "password", "webhook", "webhooks", "credential", "credentials", "cookie", "cookies", "dsn", "salt", "seed", "private", "signature", "apikey"]);
const REFERENCE_ENDINGS = new Set(["key", "keys", "token", "auth", "code", "pin", "pat", "pass", "sig"]);
// A backup keeps numbers (limits, ports) unless the name says they unlock something.
const SECRET_NUMBER_WORDS = new Set(["password", "passwd", "passphrase", "passcode", "secret", "pin", "code"]);
// Blocks whose values are credentials often enough that none is copied.
const VALUE_BLOCKS = new Set(["env", "environment", "headers", "http_headers"]);
// VS Code's dotted names for the same, such as terminal.integrated.env.osx.
const EDITOR_ENV_BLOCK = /(?:^|\.)env(?:\.(?:osx|linux|windows))?$|environmentvariables$/i;
// Codex sets these variables for every command it runs.
const CODEX_SET_BLOCK = /(?:^|\.)shell_environment_policy\.set$/;
// Tables whose keys name entries, such as a server called 1password, not settings.
const ENTRY_TABLES = new Set(["mcpServers", "mcp_servers", "mcp", "profiles", "model_providers", "agent", "command", "provider"]);
// Codex's apps, and the tools under an app or a server, are entries too, as long as what is under
// a name holds only switches and approval modes.
const CODEX_ENTRIES = /^(?:profiles\.[^.]+\.)?(?:apps|(?:apps|mcp_servers)\.[^.]+\.tools)$/;
const SWITCH_WORD = /^(?:auto|prompt|writes|approve|never|always|deny|allow|ask|user|auto_review|guardian_subagent)$/;
// Everything under these is a permission rule or the pattern of one.
const RULE_TABLE = /^permissions?$/;
const DECISION = /^(?:allow|ask|deny|none|read|write)$/;
// A Codex provider's auth is a command that fetches its token, not the token.
const TOKEN_COMMAND = /^(?:profiles\.[^.]+\.)?model_providers\.[^.]+\.auth$/;
// Lists of names and patterns. Read as a flag and its value, a list would lose names. One with
// anything else in it is read as before.
const NAME_LIST = /(?:EnvVars|env_vars)$|(?:^|\.)shell_environment_policy\.(?:exclude|include_only)$/;
const NAME_OR_GLOB = /^(?:[A-Z_][A-Z0-9_]*|[A-Za-z0-9]*[_*?][A-Za-z0-9_*?]*)$/;
const ENV_FILTER = /(?:^|\.)shell_environment_policy\.filters\.[^.]+$/;
// OpenCode lists here the variables that hold a provider's key. A name in capitals with no _ may
// be the key itself.
const PROVIDER_ENV = /^providers?\.[^.]+\.env$/;
const PROVIDER_VARIABLE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
// Claude's sandbox.credentials holds rules that deny or mask files and variables, by path or name.
const CREDENTIAL_RULE_KEY = /^(?:path|name|mode|extract|onExtractNoMatch|decode|maskClaims|injectHosts)$/;
// A Codex token command a backup keeps is made of these: words such commands use, switches,
// variables, paths, addresses and the values of flags that name an account or a place.
const AUTH_KEYS = new Set(["command", "args", "cwd", "timeout_ms", "refresh_interval_ms"]);
const FETCH_WORD = /^(?:auth|account|item|token|password|read|show|get|print|kv|eks|sts|secrets?|secretsmanager|versions|access|latest|json|tsv|application-default|print-access-token|print-identity-token|get-access-token|get-token|get-secret-value|find-generic-password|find-internet-password)$/;
const NAMING_FLAG = /^--(?:account|audience|client-id|cluster|cluster-name|context|field|format|issuer|namespace|output|profile|project|provider|query|region|resource|scopes?|service|subscription|tenant|tenant-id|type|vault)$/;
// Settings a tool runs as a command, such as one that fetches a key: the value is a command, not
// the key. Redaction looks for literals in them, and a restore marks them as running a command.
export const COMMAND_SETTINGS = new Set([
  "apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "otelHeadersHelper", "gcpAuthRefresh", "proxyAuthHelper",
  "headersHelper", "customHeadersHelper", "http_headers_helper", "headers_helper", "processWrapper", "sshHostCommands",
]);
// Text under these is a command line or a permission rule, not prose.
const COMMAND_TEXT = new Set(["command", "args", "notify", "allow", "deny", "ask", ...COMMAND_SETTINGS]);
// What an oauth table may keep: a restore needs these to sign in again, and none is a secret.
const PUBLIC_SIGN_IN = new Set(["clientId", "client_id", "callbackPort", "callback_port", "callback_url", "scope", "scopes", "redirectUri", "authServerMetadataUrl"]);
// Command-line options whose next argument is the secret.
const SECRET_FLAG = /^--?(?:[a-z0-9]+-)*(?:token|api-?key|auth-?key|key|secret|password|passwd|pass|pwd|pat|credential|auth|authorization|bearer)$/i;
// Long options that SECRET_FLAG misses.
const LONG_SECRET_FLAG = /^--(?:[a-z0-9]+[-_])*(?:sk|pw|api[-_]?keys|secret[-_](?:key[-_]base|string|value))$/i;
const SECRET_FLAG_WORDS = new Set(["token", "key", "apikey", "apikeys", "authkey", "secret", "password", "passwd", "passphrase", "passcode", "pass", "pwd", "pat", "credential", "credentials", "auth", "authorization", "bearer"]);
// ["API_KEY", value]: an argument that is only a secret variable's name, and then its value.
const SECRET_VARIABLE = /^(?:[A-Z0-9]+_)*(?:APIKEY|API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PASSPHRASE|SSHPASS|REDISCLI_AUTH)$|^(?:[A-Z0-9]+_)+(?:KEY|PAT|PASS|PWD)$/;
const HEADER_FLAG = /^(?:-H|--header)$/;
// A header's name as mcp-proxy's -H takes it, as a word of its own.
const HEADER_NAME = /^(?:[A-Za-z]+(?:-[A-Za-z0-9]+)+|authorization|cookie|apikey|referer|origin|accept)$/i;
const PASSWORD_ARGUMENT = /^([A-Z0-9_]*(?:PASSWORD|PASSWD|PASSPHRASE|SSHPASS|REDISCLI_AUTH)=)(?!(?:\d+|true|false)$)([\s\S]+)$/;
// The name of a variable or of a vault item is not its value, so it stays readable.
const VARIABLE = "[A-Za-z_][A-Za-z0-9_]*";
const REFERENCE = new RegExp(
  `^(?:(?:Bearer|Basic|token)\\s+)?(?:\\$\\{${VARIABLE}\\}|\\$${VARIABLE}|\\{env:${VARIABLE}\\}|op:\\/\\/[^\\r\\n]+)?$`,
);
// A backup also keeps {file:...}: it names a file and holds nothing from it.
const FILE_REFERENCE = /^(?:(?:Bearer|Basic|token)\s+)?\{file:[^{}\r\n]+\}$/;
const NAMES_A_VARIABLE = /(?:_env_var|_env_key|EnvVar|EnvKey)$/;
const VARIABLE_NAME = /^[A-Z_][A-Z0-9_]*$/;
// The whole name before the @. From inside a word, only as far back as an address can reach.
const MAIL_ACCOUNT = /(?:(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+|[A-Za-z0-9._%+-]{1,64})@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
// git@host and package@1.2.3 look like mail addresses.
const NOT_AN_ADDRESS = /^git@|@\d+\.\d+/;

const keepReference = (value: string, backup?: BackupMode): string =>
  (REFERENCE.test(value) || (backup && FILE_REFERENCE.test(value)) ? value : HIDDEN);

// The words of a name: apiToken, api_token and --api-token all read as api, token.
function words(name: string): string[] {
  return name.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean).map((word) => word.toLowerCase());
}

/** Long, with letters and digits, and mixed case or no word breaks: generated, not a name, path, version or port. */
function looksRandom(value: string): boolean {
  const core = value.replace(/=+$/, "");
  if (core.length < 12 || /[\s/\\:.@?&=<>]/.test(core) || !/\d/.test(core) || !/[A-Za-z]/.test(core)) return false;
  return (/[a-z]/.test(core) && /[A-Z]/.test(core)) || (core.length >= 24 && !/[-_]/.test(core));
}

function secretName(name: string, value: unknown, backup?: BackupMode): boolean {
  if (SENSITIVE_KEY.test(name) || ENV_SECRET_NAME.test(name) || SIGNING_KEY.test(name)) return true;
  const parts = words(name);
  if (parts.some((word) => PASSWORD_WORDS.has(word))) return true;
  // A TOML table has no prototype, so String() would throw on it.
  if (parts.at(-1) === "pin" && typeof value !== "object" && /^\d+$/.test(String(value))) return true;
  return backup === "reference" && (parts.some((word) => REFERENCE_WORDS.has(word)) || REFERENCE_ENDINGS.has(parts.at(-1) ?? ""));
}

// An address with no user, no query and only words in its path: a key has nowhere to sit.
const PLAIN_ADDRESS = /^https?:\/\/[^\s/@?#]+(?:\/(?:\.?[a-z][a-z_.-]{0,24}|v\d{1,3})?)*$/i;

// Settings a backup keeps although their names look secret.
function plainSetting(key: string, value: unknown): boolean {
  if (/credentials?_store$/i.test(key)) return true;
  // Codex names a way to sign in, a port or an address with these.
  if (key === "auth" && (value === "oauth" || value === "chatgpt")) return true;
  if (key === "oauth_resource" || key === "mcp_oauth_callback_url") return typeof value === "string" && PLAIN_ADDRESS.test(value);
  if (key === "mcp_oauth_callback_port") return typeof value !== "object" && /^\d+$/.test(String(value));
  // model_auto_compact_token_limit and the like.
  return /token/i.test(key) && /limit|max|budget|count|window|threshold/i.test(key) && typeof value !== "object" && /^\d+$/.test(String(value));
}

const valueBlock = (key: string, backup?: BackupMode): boolean =>
  VALUE_BLOCKS.has(key.toLowerCase()) || (backup === "reference" && EDITOR_ENV_BLOCK.test(key));

// SECRET_FLAG alone misses --api_key and --clientSecret. In a backup a switch such as
// --no-auth takes no value, so what follows it stays.
function takesSecret(flag: string, backup?: BackupMode): boolean {
  if (backup && /^--?no[-_]/i.test(flag)) return false;
  return SECRET_FLAG.test(flag) || LONG_SECRET_FLAG.test(flag) ||
    (/^--[A-Za-z0-9_-]+$/.test(flag) && SECRET_FLAG_WORDS.has(words(flag).at(-1) ?? ""));
}

// A name before its value, as in --authkey password: value or --authorization token="value". It is
// left to NAMED_VALUE, which hides what follows it.
const VALUE_LABEL = /(?:api[_-]?key|account[_-]?key|access[_-]?key|access[_-]?signature|token|secret|password|passwd|pwd|credential|authorization|cookie)["']?[:=]?$/i;
const SEPARATOR_AHEAD = /["']?(?:[ \t]*:|[ \t]+=)/y;
function labels(value: string, whole: string, end: number): boolean {
  SEPARATOR_AHEAD.lastIndex = end;
  return VALUE_LABEL.test(value) && (/[:=]$/.test(value) || SEPARATOR_AHEAD.test(whole));
}
// The flags and the broken lines added to the rule that hides a flag's value. There only, a name
// is left: elsewhere the rule takes it as it always did, since a password can end in "secret:".
const addedReach = (flag: string, separator: string): boolean => ["authkey", "authorization"].includes(words(flag).at(-1) ?? "") || separator.includes("\\");
// A value that only names a secret, or is already hidden. In a backup, one that names a file too.
const NAMED_ONLY = /^["']?(?:["']?$|\$|<|\[REDACTED\]|\{env:|op:\/\/)/;
const PATH_VALUE = /^["']?(?:~|\.{0,2}\/|[A-Za-z]:\\)/;
// Punctuation alone, such as the :* after mysql -p in a permission rule, is not a secret.
const hidePart = (value: string, backup?: BackupMode): string =>
  (NAMED_ONLY.test(value) || (backup && /^["']?\{file:/.test(value)) || !/[A-Za-z0-9]/.test(value) ? value : HIDDEN);
// A path, not a value that only starts like one.
const clearPath = (value: string): boolean => PATH_VALUE.test(value) && !/[+=]/.test(value) && !value.split(/[\\/]/).some(looksRandom);
// After a flag a restore needs a switch or a path back. Digits can be a password.
const keepFlagValue = (value: string, backup?: BackupMode): string =>
  (backup === "restorable" && (/^(?:none|oauth|bearer|basic|auto|true|false)$/i.test(value) || clearPath(value)) ? value : keepReference(value, backup));

// A generated run, unlike a name such as ESLint9FlatConfig: digits in two places, or no word.
const generated = (run: string): boolean => run.length >= 16 && looksRandom(run) && (/\d\D+\d/.test(run) || !/[a-z]{4}/.test(run));

// name=value pairs of a cookie given on a command line. A file name has no = and stays, and so
// does a short flag such as consent=1.
const hideCookies = (value: string, backup?: BackupMode): string =>
  value.replace(/=([^;\s"'=][^;\s"']*)/g, (all, pair: string) => (/^(?:\d{1,3}|true|false)$/.test(pair) ? all : `=${hidePart(pair, backup)}`));

// Secrets with no shape of their own, found by where they sit in a command line or a URL.
// Each pattern captures what comes before the secret, then the secret.
const SECRET_PLACES: RegExp[] = [
  // Slack, Discord, Telegram, Teams and Zapier addresses that are themselves the key.
  /(\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/)([A-Za-z0-9_-]+)/g,
  /(\/api\/webhooks\/\d+\/)([A-Za-z0-9_.-]+)/gi,
  /(\/bot)(\d+:[A-Za-z0-9_-]+)/g,
  /(webhook\.office\.com\/webhookb2\/|outlook\.office(?:365)?\.com\/webhook\/)([^\s"'<>?#]+)/gi,
  // Zapier catch hooks and healthchecks.io pings end in the key.
  /(hooks\.zapier\.com\/hooks\/catch\/\d+\/)([A-Za-z0-9_=-]+)/g,
  /(hc-ping\.com\/)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[A-Za-z0-9_-]{22})(?![A-Za-z0-9_-])/g,
  // Only in a web address: a folder can be called s.
  /((?:https?|wss?):\/\/(?:(?!:\/\/)[^\s"'<>?#])*\/(?:s|hooks\/catch\/\d+)\/)((?=[A-Za-z0-9_=-]*\d)[A-Za-z0-9_=-]{12,})/gi,
  // A password with / ? or # in a URL, where the userinfo rules in core.ts stop.
  /([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s:/?#@"']*:)(?!\d{1,5}(?:[/?#"'\s]|$))([^\s@"'<>/?#]*[/?#](?:(?!:\/\/)[^\s@"'<>])*)(?=@[A-Za-z0-9.\-[\]]+(?::\d{1,5})?(?:[/?#"'\s),]|$))/g,
  // X-Auth-Key and other X- headers, a scheme word with the key.
  new RegExp(`\\b(x-(?:(?!x-)[a-z0-9]+-)*(?:key|token|secret|auth|signature)[ \\t]*:[ \\t]*)((?:(?:${SCHEMES})[ \\t]+(?![$<]|${NOT_A_TOKEN}))?[^\\s,;}"']+)`, "gi"),
  /(\bconfigure[ \t]+set[ \t]+(?:[\w-]+\.)*aws_(?:secret_access_key|session_token|security_token)[ \t]+)("[^"\n]*"|'[^'\n]*'|[^\s"';|&]+)/g,
];

// Passwords that follow a program's option: the program first, then the option in the same command.
type ProgramFlag = { program: RegExp; after?: RegExp; until?: RegExp; flag: RegExp; value: RegExp; cookie?: boolean };
const ARGUMENT = /"[^"\n]*"|'[^'\n]*'|[^\s"';|&]+/y;
// A shell word, quoted parts and all, but no flag or label, which the rules after this one must
// see, nor a word that ends in a flag, as in x:--pat.
const SHELL_WORD = /(?!--?[A-Za-z][A-Za-z0-9_-]*(?!\S)|[^\s;|&"']*[(\[{:,=]--[A-Za-z][A-Za-z0-9_-]*(?![^\s;|&"'])|[^\s;|&]*(?:key|token|secret|password|passwd|pwd|credential|authorization|cookie)(?:["']?[:=](?!\S)|["']?[ \t]+[:=]))(?:"[^"\n]*"|'[^'\n]*'|[^\s"';|&])+/iy;
const PASSWORD_HALF = /(?:"[^"\n]*"|'[^'\n]*')?[^\s"']*/y; // of name:password
// The name half of curl's and HTTPie's name:password. {env:USER} holds a colon of its own, and
// an argument that is one such reference has no password at all. A quote left open before the
// name, as in "name:pass word", closes after the password.
const NAME = /(?<open>(?:\\?["'])?)(?!\$?\{[^{}\s"']*\}(?![^\s"']))(?:\$?\{[^{}\s"':]*:[^{}\s"']*\}|[^\s"':])*(?<close>["']?):/.source;
// curl's -u or -U, alone or after other switches, as in -su.
const CURL_USER = "-[#46BfgGiIkLlMNnOqRSsv]*[uU]";
const PROGRAM_FLAGS: ProgramFlag[] = [
  { program: /\bcurl\b/, flag: new RegExp(`[ \\t](?:${CURL_USER}|--user)(?:[ \\t]*|=)${NAME}`, "g"), value: PASSWORD_HALF },
  { program: /(?=[ \t]--proxy-user)/, flag: new RegExp(`[ \\t]--proxy-user(?:[ \\t]*|=)${NAME}`, "g"), value: PASSWORD_HALF },
  { program: /\bcurl\b/, flag: /[ \t]-b(?:[ \t]*|=)/g, value: ARGUMENT, cookie: true },
  // HTTPie and xh, where the program's name is not the scheme of an address.
  { program: /(?<![^\s("'`$/;|&])(?:https?|xhs?)(?=[ \t])/, flag: new RegExp(`[ \\t](?:-a|--auth)(?:[ \\t]*|=)${NAME}`, "g"), value: PASSWORD_HALF },
  { program: /\bsshpass\b/, flag: /[ \t]-p[ \t]*/g, value: ARGUMENT },
  { program: /\b(?:mysql|mysqldump|mysqladmin|mariadb(?:-dump)?)\b/, flag: /[ \t]-p/g, value: ARGUMENT },
  { program: /\b(?:docker|podman|nerdctl)\b/, after: /[ \t]login\b/, flag: /[ \t](?:-p|--password)(?:[ \t]+|=)?/g, value: /"[^"\n]*"|'[^'\n]*'|[^\s"';|&-][^\s"';|&]*/y },
  { program: /\bredis-cli\b/, flag: /[ \t](?:-a|--pass)(?:[ \t]*|=)/g, value: ARGUMENT },
  // mysql's -P is a port; here it is the password.
  { program: /\b(?:sqlcmd|bcp)\b/, flag: /[ \t]-P[ \t]*/g, value: ARGUMENT },
  // mcp-proxy takes a name and a value as two words: -H NAME VALUE and -e NAME VALUE. What
  // follows -- is the server it runs, where docker's -e NAME is followed by an image.
  { program: /(?<![\w-])mcp-proxy(?![\w-])/, until: /[ \t]--(?![^ \t])/, flag: /[ \t](?:-H|--headers|-e|--env)(?:[ \t]+|=)(["']?)[A-Za-z0-9_.-]+\1[ \t]+/g, value: SHELL_WORD },
];

// Where commands end: not at ; | & or a newline inside quotes, nor at the & of 2>&1. A blank
// takes each one's place, so that a program right after it still starts a word. An apostrophe
// inside a word, as in don't or I'm, opens and closes no quote.
function splitting(text: string): string {
  return text.replace(/(?<=>)&|&(?=>)/g, " ").replace(/\\[\s\S]|"(?:\\[\s\S]|[^"\\])*(?:"|$)|(?<![A-Za-z]{2}|\bI)'[^']*(?:'(?![A-Za-z])|$)/g,
    (found) => (found.length > 1 && found[0] !== "\\" && found.at(-1) === found[0] ? found.replace(/[\n;|&]/g, " ") : found));
}

function hideFlagValues(text: string, { program, after, until, flag, value, cookie }: ProgramFlag, backup?: BackupMode): string {
  // A line that ends in a backslash goes on. Blanks of the same length keep every place.
  const joined = text.replace(/\\\r?\n/g, (found) => " ".repeat(found.length));
  if (!program.test(joined)) return text;
  const pieces: string[] = [];
  let copied = 0;
  for (const command of splitting(joined).matchAll(/[^\n;|&]+/g)) {
    const named = program.exec(command[0]);
    if (!named) continue;
    let from = named.index + named[0].length;
    if (after) {
      const next = after.exec(command[0].slice(from));
      if (!next) continue;
      from += next.index + next[0].length;
    }
    const end = until?.exec(command[0].slice(from));
    for (const option of command[0].slice(from, end ? from + end.index : undefined).matchAll(flag)) {
      const open = option.groups?.close === "" ? option.groups.open : "";
      const pattern = !open ? value : open.startsWith("\\") ? /(?:(?!\\["'])[^\n])+/y : open === "'" ? /[^'\n]+/y : /(?:\\.|[^"\\\n])+/y;
      // The value is read from the whole text: in quotes it may hold ; | or &.
      pattern.lastIndex = command.index + from + option.index + option[0].length;
      const secret = pattern.exec(joined);
      if (!secret || secret.index < copied) continue;
      // In a backup, a quoted "Bearer ${VAR}" stays.
      const hiddenPart = cookie ? hideCookies(secret[0], backup) : backup && REFERENCE.test(secret[0].replace(/^(["'])([\s\S]*)\1$/, "$2")) ? secret[0] : hidePart(secret[0], backup);
      // What is kept can still hold the password of a flag written inside it.
      if (hiddenPart === secret[0]) continue;
      pieces.push(text.slice(copied, secret.index), hiddenPart);
      copied = secret.index + secret[0].length;
    }
  }
  return `${pieces.join("")}${text.slice(copied)}`;
}

// curl -H and --header name a header, so what follows the name is no prose.
const HEADER_ARGUMENT = new RegExp(`((?<![A-Za-z0-9_-])(?:-H|--header)(?:[ \\t]*|=)["']?)([A-Za-z0-9_-]{1,80})([ \\t]*:[ \\t]*(?:(?:${COMMON_SCHEMES})[ \\t]+|(?:${OTHER_SCHEMES})[ \\t]+(?!${NOT_A_TOKEN}))?)([^\\s"'\\\\]+)`, "gi");
const SCHEME_ALONE = new RegExp(`^(?:true|false|${SCHEMES})$`, "i");
// The words a tracked or reference copy leaves as a header's whole value: no more than before.
const COMMON_SCHEME_ALONE = new RegExp(`^(?:true|false|${COMMON_SCHEMES})$`, "i");
// Authorization takes any scheme word, so all that follows it is hidden: in quotes up to the
// closing one, otherwise the one word after -H.
const HEADER_FLAG_BEFORE = /((?<![A-Za-z0-9_-])(?:-[A-Za-z]{0,12}H|--header)(?:[ \t]*|=))?/.source;
const AUTHORIZATION = /(?:proxy-)?authorization[ \t]*:[ \t]*/.source;
const AUTHORIZATIONS: RegExp[] = [
  new RegExp(`${HEADER_FLAG_BEFORE}((["'])${AUTHORIZATION})((?:\\\\.|(?!\\3)[^\\\\\\n])+)`, "gi"),
  // Not when a quote is before the name: the one after the colon then closes the header.
  new RegExp(`${HEADER_FLAG_BEFORE}((?<![\\w"'-])${AUTHORIZATION}(["']))((?:\\\\.|(?!\\3)[^\\\\\\n])+)`, "gi"),
  /((?<![A-Za-z0-9_-])(?:-[A-Za-z]{0,12}H|--header)(?:[ \t]*|=))((?:proxy-)?authorization:)()((?:\\.|[^\s"'\\;|&])+)/gi,
];
const SECRET_HEADER = /api-?key|token|secret|passw|credential|auth(?!or(?!iz))|cookie|signature|(?:^|-)key$/i;
const LIMIT_NAME = /limit|max|count|budget|window|threshold/i;
// What echo, printf or <<< is given, to the end of the command.
const PRINTED = /(?:(?<![A-Za-z0-9_.-])(?:echo|printf|print)(?=[ \t])|<<<)[^\n;|&]*/g;

// A query parameter whose name says its value is a key.
const SECRET_PARAM = /(?:^|[_.-])(?:key|keys|token|secret|sig|signature|auth|password|passwd|pwd|pass|code|credential)$|^(?:api|access|secret|private|client|auth|refresh|id)[_-]?(?:key|token|secret)$|(?:apikey|token|secret|password)$/i;
// A long run of mixed case and digits in a URL path is a token, not a name.
const TOKEN_RUN = /^(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{16,}$/;

// What follows Authorization: the scheme stays, the rest goes. Without -H it may be prose.
function hideAuthorization(value: string, argument: boolean, backup?: BackupMode): string {
  const [, scheme = "", rest] = /^((?:[A-Za-z][A-Za-z0-9-]{0,40}|\[REDACTED\]|<redacted>)(?:[ \t]|\\ )+(?=\S))?([\s\S]*)$/.exec(value)!;
  // A format such as %s, or a scheme alone, is no key.
  if (/^(?:%[a-z]|\\[nr]|\s)*$/.test(rest) || SCHEME_ALONE.test(rest.trim())) return value;
  if (!argument && backup === "restorable" && !rest.split(/\s+/).some(tokenLike)) return value;
  // core.ts stops at , and ; after some schemes: what runs on past its marker goes too.
  if (/^\[REDACTED\][^\s"'\\]*[A-Za-z0-9]/.test(rest)) return `${scheme}${HIDDEN}`;
  return `${scheme}${hidePart(rest, backup)}`;
}

function hideSecrets(text: string, backup?: BackupMode): string {
  const placed = SECRET_PLACES.reduce((result, pattern) => result.replace(pattern, (_all, before: string, value: string) => `${before}${hidePart(value, backup)}`), text);
  const flagged = PROGRAM_FLAGS.reduce((result, rule) => hideFlagValues(result, rule, backup), placed);
  return AUTHORIZATIONS.reduce((result, pattern) => result.replace(pattern, (_all, flag: string | undefined, header: string, _quote: string, value: string) =>
    `${flag ?? ""}${header}${hideAuthorization(value, flag !== undefined, backup)}`), flagged)
    .replace(HEADER_ARGUMENT, (all, flag: string, name: string, separator: string, value: string) =>
      !SECRET_HEADER.test(name) || (backup === "restorable" ? SCHEME_ALONE : COMMON_SCHEME_ALONE).test(value) || (LIMIT_NAME.test(name) && /^\d+$/.test(value))
        ? all : `${flag}${name}${separator}${hidePart(value, backup)}`)
    // --cookie sid=value, with any program.
    .replace(/((?<![A-Za-z0-9_-])--cookie(?:[ \t]+|=))("[^"\n]*"|'[^'\n]*'|[^\s"';|&]+)/g, (_all, flag: string, value: string) => `${flag}${hideCookies(value, backup)}`)
    // echo and printf given something generated print a key.
    .replace(PRINTED, (command) => command.replace(/[^\s"'`()<>={},]+/g, (word) =>
      (!word.includes("$") && word.split(/[-_.]/).some(generated) ? HIDDEN : word)))
    // A token alone before the host of a web address; git and x-access-token stay.
    .replace(/\b((?:https?|wss?):\/\/)([^\s:/?#@"'<>]+)(?=@[A-Za-z0-9.\-[\]])/gi, (all, scheme: string, user: string) =>
      user.length >= 16 || (user.length >= 8 && /\d/.test(user) && /[A-Za-z]/.test(user)) ? `${scheme}${hidePart(user, backup)}` : all)
    .replace(/\b(?:https?|wss?|sse):\/\/[^\s"'<>?#]+/gi, (url) =>
      url.split("/").map((part, index) => (index > 2 && part.split(/[-_=.]/).some((run) => TOKEN_RUN.test(run)) ? HIDDEN : part)).join("/"))
    // ?key= and ?sig= as well as ?token=.
    .replace(/([?&])([A-Za-z0-9_.-]+)=([^&#\s"'`<>)]+)/g, (all, before: string, name: string, value: string) =>
      SECRET_PARAM.test(name) && !/^(?:\d+|true|false)$/.test(value) ? `${before}${name}=${hidePart(value, backup)}` : all)
    // ${VAR:-default}: the default is a value, not a name.
    .replace(/(\$\{([A-Za-z_][A-Za-z0-9_]*):?[-=])([^{}$"']+)(?=\})/g, (all, before: string, name: string, value: string) =>
      SECRET_FLAG_WORDS.has(words(name).at(-1) ?? "") || looksRandom(value) ? `${before}${hidePart(value, backup)}` : all)
    // OPENAI_KEY=value, DB_PASS=value and a bare PAT=value. A path, such as SSH_KEY=~/.ssh/id,
    // stays, and so does a script's PASS=ok.
    .replace(/(\b[A-Z0-9_]*_(?:KEY|PAT|PASS|PWD|KEY_BASE)=|(?<![A-Za-z0-9_$.-])(?:PAT|PASS|PWD)=)("[^"\n]*"|'[^'\n]*'|[^\s;,&}|"']+)/g, (all, before: string, value: string) =>
      PATH_VALUE.test(value) || /^["']?(?:\d+|true|false)["']?$/.test(value) || (!before.includes("_") && /^["']?(?:yes|no|ok|none|null)["']?$/i.test(value))
        ? all : `${before}${hidePart(value, backup)}`)
    // --api_key value, --apiToken=value, --pat value and the like, inside one string.
    .replace(/(?<![A-Za-z0-9_-])(--[A-Za-z0-9_-]+)(=(?:\\\r?\n)*|(?:[ \t]|\\\r?\n)+)(?!-|\\\r?\n)("[^"\n]*"|'[^'\n]*'|[^\s;"'|&<>()]+)/g, (all, flag: string, separator: string, value: string, at: number, whole: string) =>
      takesSecret(flag, "restorable") && !PATH_VALUE.test(value) && !(addedReach(flag, separator) && labels(value, whole, at + all.length)) && !/^["']?(?:none|oauth|bearer|basic|auto|true|false|\d+)["']?$/i.test(value)
        ? `${flag}${separator}${hidePart(value, backup)}` : all);
}

// token=value, Pwd=value, token: value and the like. The separator may cross a line, and braces
// quote a value in a connection string. In PGPASSWORD= psql the value is empty.
const NAMED_VALUE = /((?:api[_-]?key|account[_-]?key|access[_-]?key|shared[_-]?access[_-]?signature|token|secret|password|passwd|pwd|credential|authorization|cookie)["']?(?:[ \t]*:\s*|[ \t]+=\s*|=(?:(?![ \t])\s*)?)["']?)(?!(?:Basic|Bearer|token|apikey|api-key|oauth)[ \t])(\{[^{}"'\r\n]*\}|[^\s,;}"']+)/gi;

/** Whether what follows such a name is plainly no secret. `word` is what the name is part of. */
function harmless(before: string, value: string, word: string, backup?: BackupMode): boolean {
  // A path, punctuation, a list marker or a switch.
  if (clearPath(value) || /^[^A-Za-z0-9]*$/.test(value) || /^(?:\d{1,2}|[A-Za-z])[.)]$/.test(value)) return true;
  if (/^(?:true|false|yes|no|none|null)[.,;:!?)\]]*$/i.test(value)) return true;
  // "name: word" is prose, or a script such as npm run token:refresh. A quoted field, a flag or
  // name=value is data, and so is everything in a file that is never restored.
  const prose = backup === "restorable" && before.includes(":") && !before.includes("=") && !/["']/.test(before) && !word.startsWith("--");
  // Digits after password, secret, key or credential are one; after token they can be a status.
  if (/^\d+$/.test(value)) return LIMIT_NAME.test(`${word}${before}`) || (prose && value.length < 6 && /token|authorization|cookie/i.test(before));
  return prose && /^(?:```[a-z]*|[*_]{0,3}[A-Za-z]{0,15}[*_]{0,3}[.,:;!?)\]]*)$/.test(value);
}

// The name characters just before `index`, as the max_ of max_token.
function wordBefore(text: string, index: number): string {
  let from = index;
  while (from > 0 && index - from < 64 && /[A-Za-z0-9_-]/.test(text[from - 1])) from -= 1;
  return text.slice(from, index);
}

function scrubString(value: string, backup?: BackupMode): string {
  // A tracked file keeps the broad rule of redactText: any value after a secret word goes.
  const shaped = backup ? (redactSecrets(value, backup === "restorable") as string) : redactText(value);
  return hideSecrets(shaped, backup).replace(NAMED_VALUE, (all, before: string, named: string, at: number, text: string) =>
    harmless(before, named, wordBefore(text, at), backup) ? all : `${before}${hidePart(named, backup)}`);
}

/** Whether a permission rule, or the pattern of one, has a credential in it. */
function holdsSecret(rule: string, backup?: BackupMode): boolean {
  // The brackets of Bash(...) and :* are not part of any value, and a * standing alone is a
  // wildcard: <, which every rule reads as a placeholder, takes its place.
  const text = rule.replace(/:\*|[()]/g, " ").replace(/(?<![^\s=:"'])\*+(?![^\s"'])/g, "<");
  return hideAddresses(scrubString(text, backup)) !== text;
}

// The words of a shell command, quotes removed, with each operator as a word of its own.
function shellWords(command: string): string[] {
  const found: string[] = [];
  let word: string[] = [];
  let started = false;
  let quote = "";
  const end = () => {
    if (started) found.push(word.join(""));
    word = [];
    started = false;
  };
  for (let at = 0; at < command.length; at += 1) {
    const char = command[at];
    if (quote) {
      if (char === quote) quote = "";
      else word.push(char === "\\" && quote === '"' ? command[++at] ?? "" : char);
    } else if (char === "'" || char === '"') {
      // $'...' is a quoted word too.
      if (command[at - 1] === "$" && word.at(-1) === "$") word.pop();
      quote = char;
      started = true;
    } else if (command.startsWith("<<<", at)) {
      end();
      found.push("<<<");
      at += 2;
    } else if (/\s/.test(char)) end();
    else if (";|&()<>`".includes(char)) {
      end();
      found.push(char);
    } else {
      word.push(char === "\\" ? command[++at] ?? "" : char);
      started = true;
    }
  }
  end();
  return found;
}

// Something a command would print as it stands: not an option, a format, a variable, a vault
// reference or a path.
const isLiteral = (word: string): boolean => word.length >= 6 && !/^(?:-|\$|<|\{env:|\{file:|op:\/\/)|%/.test(word) &&
  !/^(?:~[\\/]|\.{1,2}[\\/]|\/(?:Users|home|etc|usr|var|opt|tmp|private|srv|run|root|mnt|Volumes|Library|Applications)\/)/.test(word);

// Words of a header, which a helper prints around the key it fetched.
const HEADER_WORD = /^(?:Bearer|Basic|token|apikey|api-key|x-api-key|oauth|Authorization)$/i;

// Whether a word given to echo and the like has a literal in it. "Bearer $TOKEN" has none.
function printedLiteral(word: string): boolean {
  if (!/[\s$]/.test(word)) return isLiteral(word);
  // ${VAR:-value} prints the value when VAR is unset.
  if ([...word.matchAll(/\$\{[A-Za-z_]\w*:?[-=]([^{}$]*)\}/g)].some(([, fallback]) => isLiteral(fallback))) return true;
  return word.replace(/\$\([^()]*\)|\$\{[^{}]*\}|\$\w+/g, " ").split(/[\s"'{}:,[\]\\]+/).some((part) => isLiteral(part) && !HEADER_WORD.test(part));
}

// A header's name before a value the command fetches, as in X-Team-Id: $ID or {"x-auth": "%s"}.
// Only a name of that shape: another word before a colon may be the key itself.
const FIELD_NAME = /(?<![A-Za-z0-9_-])(?:[Xx](?:-[A-Za-z0-9]+)+|[A-Z][a-z0-9]*(?:-[A-Z][a-z0-9]*)+)(?=(?:\\?["'])?[ \t]*:[ \t]*(?:\\?["'])?[$%])/g;
const withoutNames = (command: string): string => command.replace(FIELD_NAME, (name) => (generated(name) ? name : " "));

/** Whether a helper command carries the key itself instead of fetching it. */
function printsLiteral(command: string, skipNames: boolean, depth = 0): boolean {
  const text = skipNames ? withoutNames(command) : command;
  // Variable names are no values.
  if (text.replace(/\$\{?[A-Za-z_]\w*\}?/g, " ").split(/[\s"'`<>;|&()={},]+/).some(looksRandom)) return true;
  const list = shellWords(text);
  let printing = false;
  for (let at = 0; at < list.length; at += 1) {
    const word = list[at];
    if (/^[;|&()<>`]$/.test(word)) printing = false;
    else if (/(?:^|\/)(?:echo|printf|print)$/.test(word)) printing = true;
    else if (word === "<<<") {
      if (printedLiteral(list[at + 1] ?? "")) return true;
    } else if (printing && word === "-v") at += 1; // printf -v NAME keeps the text, it prints none
    else if (printing && printedLiteral(word)) return true;
    // sh -c '...' runs what is quoted.
    else if (depth < 2 && /\s/.test(word) && printsLiteral(word, skipNames, depth + 1)) return true;
  }
  return false;
}

// A word that cannot be a key.
const notAKey = (word: string): boolean => REFERENCE.test(word) || clearPath(word) || PLAIN_ADDRESS.test(word);

// A flag whose value names something, such as --audience or security's -s, and not the key.
const namesNoKey = (flag: string, command: string): boolean => NAMING_FLAG.test(flag) || (/(?:^|\/)security$/.test(command) && /^-[sal]$/.test(flag));

/** Whether a Codex token command only fetches: a word of any other kind could be the key. */
function fetchesToken({ command, args = [], ...others }: Record<string, unknown>): boolean {
  if (typeof command !== "string" || /\s/.test(command) || !Array.isArray(args) || !Object.keys(others).every((key) => AUTH_KEYS.has(key))) return false;
  if (others.cwd !== undefined && !(typeof others.cwd === "string" && (clearPath(others.cwd) || others.cwd === "."))) return false;
  const fetching = args.every((arg, at) => {
    if (typeof arg !== "string" || /\s/.test(arg) || looksRandom(arg)) return false;
    if (/^(?:-[A-Za-z]|--[a-z][a-z0-9-]*)$/.test(arg) || FETCH_WORD.test(arg) || notAKey(arg)) return true;
    // A flag's value, in the next word or after =.
    const [, flag = args[at - 1], value = arg] = /^(--[a-z][a-z0-9-]*)=(.+)$/.exec(arg) ?? [];
    return typeof flag === "string" && namesNoKey(flag, command) && !looksRandom(value) && (notAKey(value) || /^(?:api:\/\/)?[A-Za-z0-9._@\/-]+$/.test(value));
  });
  return fetching && !printsLiteral([command, ...args].map(quoted).join(" "), true);
}

const URL_KEY = /(?:url|uri|endpoint|oauth_resource)$/i;
const SERVICE_SEGMENT = /^(?:mcp|sse|hooks?|webhooks?|webhookb2|incomingwebhook)$/i;
const ID_SEGMENT = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{24}/i;
const ADDRESS = /\b(?:https?|wss?|sse):\/\/[^\s"'<>`\\]+/gi;
// On a source code host a long run of hex is a commit.
const CODE_HOST = /^https?:\/\/(?:[A-Za-z0-9-]+\.)*(?:github\.com|githubusercontent\.com|gitlab\.com|bitbucket\.org|codeberg\.org)(?:\/|$)/i;

// Only on an MCP, SSE or webhook path: elsewhere an id is part of the address, and a server
// that loses a part of its address is not restored.
function hidePathKeys(url: string): string {
  return url.replace(/^((?:https?|wss?|sse):\/\/[^/?#\s]*)([^?#\s]*)/i, (all, origin: string, path: string) => {
    const parts = path.split("/");
    if (!parts.some((part) => SERVICE_SEGMENT.test(part))) return all;
    return origin + parts.map((part) => (ID_SEGMENT.test(part) || looksRandom(part) ? HIDDEN : part)).join("/");
  });
}

// The same for each address in a command or a rule. Prose keeps its links.
const hideAddresses = (text: string): string => text.replace(ADDRESS, (url) => (CODE_HOST.test(url) ? url : hidePathKeys(url)));

type Walk = {
  backup?: BackupMode; home: string; marker: string; project?: string; projectMarker?: string;
  redacted: Set<string>;
};
type Place = {
  path: string; // where this is, such as mcp_servers.docs.args[1]
  key: string; // the key, or the list's key, it sits under
  entry?: boolean; // the key names an entry, such as a server
  block?: boolean; // inside env or headers, where no literal value is copied
  rules?: boolean; // inside permissions
  signIn?: boolean; // inside oauth
  param?: boolean; // a secret query parameter
  variable?: boolean; // the value names the variable a header is read from
  program?: string; // the command these arguments belong to
};

// Whether a longer path or address runs into `at`: a name character before it, and a slash
// further back in the same word. -I/Users/al/include is not one.
function tailOfPath(text: string, at: number): boolean {
  if (!/[\p{L}\p{N}_.-]/u.test(text[at - 1] ?? "")) return false;
  for (let before = at - 1; before >= 0 && !/[\s"'=:,;()<>|&]/.test(text[before]); before -= 1) if (text[before] === "/") return true;
  return false;
}

// In a backup a folder ends where its name does: /Users/al is not the start of /Users/alice,
// and /Volumes/Backup/Users/al is another folder.
function replaceFolder(text: string, folder: string, marker: string, whole: boolean): string {
  if (folder.length <= 1) return text;
  if (!whole) return text.split(folder).join(marker);
  const windows = /^[A-Za-z]:[\\/]/.test(folder);
  let pattern = folder.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  if (windows) pattern = pattern.replace(/\\\\|\//g, "[\\\\/]");
  return text.replace(new RegExp(`${pattern}(?![\\p{L}\\p{N}_]|[.-][\\p{L}\\p{N}_])`, windows ? "giu" : "gu"),
    (found: string, at: number) => (!windows && tailOfPath(text, at) ? found : marker));
}

function mapFolders(text: string, walk: Walk): string {
  const whole = Boolean(walk.backup);
  const project = walk.project && walk.projectMarker ? replaceFolder(text, walk.project, walk.projectMarker, whole) : text;
  return replaceFolder(project, walk.home, walk.marker, whole);
}

// Mail addresses and this machine's tailnet name.
function anonymize(text: string, backup?: BackupMode): string {
  const mailless = text.replace(MAIL_ACCOUNT, (address) => (backup && NOT_AN_ADDRESS.test(address) ? address : "<account-email>"));
  const suffix = process.env.CI_TAILNET_DNS_SUFFIX || "";
  return suffix ? mailless.split(suffix).join("<tailnet>") : mailless;
}

// The text as it goes into the copy. What was hidden is noted by its place in the file.
function shown(text: string, original: string, at: Place, walk: Walk): string {
  const mapped = mapFolders(text, walk);
  const result = anonymize(mapped, walk.backup);
  if (text !== original || result !== mapped) walk.redacted.add(at.path);
  return result;
}

function hidden(at: Place, walk: Walk): string {
  walk.redacted.add(at.path);
  return HIDDEN;
}

function hideHeader(header: string, backup?: BackupMode): string {
  const colon = header.indexOf(":");
  if (colon < 0) return keepReference(header, backup);
  const value = header.slice(colon + 1).trim();
  // A reference stays byte for byte.
  return keepReference(value, backup) === value ? header : `${header.slice(0, colon)}: ${HIDDEN}`;
}

function hideAssignment(entry: string, backup?: BackupMode): string {
  const equals = entry.indexOf("=");
  return equals < 0 ? keepReference(entry, backup) : `${entry.slice(0, equals)}=${keepReference(entry.slice(equals + 1), backup)}`;
}

// curl's name:password, hiding the password. The name is checked too: it can be a token.
function hideUser(entry: string, backup?: BackupMode): string {
  if (keepReference(entry, backup) === entry) return entry;
  // The first colon that is not inside {env:NAME} or ${NAME:-default}.
  const colon = entry.search(/:(?![^{}:]*\})/);
  if (colon < 0) return HIDDEN;
  const name = entry.slice(0, colon);
  return `${looksRandom(name) ? HIDDEN : scrubString(name, backup)}:${keepReference(entry.slice(colon + 1), backup)}`;
}

const CURL_USER_ITEM = new RegExp(`^(?:${CURL_USER}|--user)$`);
const CURL_USER_ATTACHED = new RegExp(`^(${CURL_USER})([^:]*:[\\s\\S]*)$`);

function scrubList(list: unknown[], at: Place, walk: Walk): unknown[] {
  const { backup } = walk;
  const place = (index: number): Place => ({ ...at, path: `${at.path}[${index}]` });
  // env as a list holds NAME=value entries.
  if (!at.entry && valueBlock(at.key, backup)) {
    const names = backup === "restorable" && PROVIDER_ENV.test(at.path);
    return list.map((item, index) => {
      if (typeof item !== "string") return scrub(item, { ...place(index), block: true }, walk);
      // A key in capitals, such as an AWS id, is not taken for a variable's name.
      if (names && PROVIDER_VARIABLE.test(item) && !looksRandom(item) && scrubString(item, backup) === item) return item;
      return shown(hideAssignment(item, backup), item, place(index), walk);
    });
  }
  // A list of rules or of names is not a command line.
  if (at.rules && backup) return list.map((item, index) => scrub(item, place(index), walk));
  if (backup === "restorable" && NAME_LIST.test(at.path) && list.every((item) => typeof item !== "string" || NAME_OR_GLOB.test(item))) {
    return list.map((item, index) => (typeof item === "string" && (looksRandom(item) || item.split(/[_*?]/).some(generated)) ? hidden(place(index), walk) : scrub(item, place(index), walk)));
  }
  // The program decides what some short options mean.
  const basename = (part: string) => part.split(/[\\/]/).pop()!;
  const names = [at.program, ...list].filter((part): part is string => typeof part === "string").map(basename);
  const runs = (pattern: RegExp) => names.some((name) => pattern.test(name));
  const curl = runs(/^curl$/);
  const sshpass = runs(/^sshpass$/);
  const mysql = runs(/^(?:mysql|mysqldump|mysqladmin|mariadb(?:-dump)?)$/);
  const login = runs(/^(?:docker|podman|nerdctl)$/) && runs(/^login$/);
  const redis = runs(/^redis-cli$/);
  const sqlcmd = runs(/^(?:sqlcmd|bcp)$/);
  // mcp-proxy's own flags follow its name; what follows -- is the server it runs.
  const isProxy = (part: unknown): boolean => typeof part === "string" && /^mcp-proxy(?:$|[@=])/.test(basename(part));
  const proxyAt = isProxy(at.program) ? -1 : list.findIndex(isProxy);
  const proxy = isProxy(at.program) || proxyAt >= 0;
  const dashes = list.indexOf("--", proxyAt + 1);
  // "http" is also a common argument, such as a transport, so only the program itself counts.
  const first = at.program ?? list[0];
  const httpie = typeof first === "string" && /^(?:https?|xhs?)$/.test(basename(first));
  let next: "flag" | "value" | "header" | "user" | "cookie" | "named" | "maybe" | "name" | "secret" | null = null;
  return list.map((item, index) => {
    const pending = next;
    next = null;
    const here = place(index);
    if (typeof item !== "string") return scrub(item, here, walk);
    const say = (text: string) => shown(text, item, here, walk);
    // Its values go by position, then whatever else has a shape of its own.
    const sayCookies = (cookies: string, flag = "") => {
      const text = `${flag}${hideCookies(cookies, backup)}`;
      return say(backup ? (redactSecrets(text) as string) : scrubString(text, backup));
    };
    if (proxy && index > proxyAt && (dashes < 0 || index < dashes) && /^(?:-H|--headers|-e|--env)$/.test(item)) next = "name";
    else if (HEADER_FLAG.test(item)) next = "header";
    else if ((item === "-p" && (sshpass || login)) || (item === "-a" && redis) || (item === "-P" && sqlcmd)) next = "value";
    else if (takesSecret(item, backup)) next = "flag";
    else if ((curl && CURL_USER_ITEM.test(item)) || (httpie && item === "-a") || item === "--proxy-user") next = "user";
    else if (item === "--cookie" || (curl && item === "-b")) next = "cookie";
    // After a flag such as -e, what follows a variable's name is often something else.
    else if (SECRET_VARIABLE.test(item)) {
      const before = list[index - 1];
      next = typeof before === "string" && before.startsWith("-") ? "maybe" : "named";
    }
    // -t, -p and -k mean many things, so what follows is hidden only when it looks generated.
    else if (/^-[tpk]$/.test(item)) next = "maybe";
    // A tracked file never keeps a long string: the general rule below replaces it.
    const long = !backup && item.length > 300;
    // mcp-proxy's two words: the name stays, the value goes. "Name: value" as one word is a header,
    // and a flag there is read as a flag.
    if (pending === "name" && !item.startsWith("-")) {
      if (item.includes(":")) return say(hideHeader(item, backup));
      if (!item.includes("=")) next = "secret";
      // After -H only a restorable backup shows the name: the other copies hid it, and still do.
      // What does not read as a header's name, or has an address after it, may be the value itself.
      const after = list[index + 1];
      const header = HEADER_NAME.test(item) && !item.split("-").some(generated) && typeof after === "string" && !/^[a-z]+:\/\//i.test(after);
      return HEADER_FLAG.test(String(list[index - 1])) && (backup !== "restorable" || !header) ? say(hideHeader(item, backup)) : scrub(item, here, walk);
    }
    // -H took whatever followed it before.
    if (pending === "name" && HEADER_FLAG.test(String(list[index - 1]))) return say(hideHeader(item, backup));
    if (pending === "secret") return say(keepReference(item, backup));
    if (pending === "value") return say(keepReference(item, backup));
    if (pending === "flag") return say(keepFlagValue(item, backup));
    if (pending === "header") return say(hideHeader(item, backup));
    if (pending === "user" && item.includes(":") && !long) return say(hideUser(item, backup));
    if (pending === "cookie" && !long) return sayCookies(item);
    if (pending === "named" && !/^-|^(?:true|false|yes|no|none|null)$/i.test(item) && !VARIABLE_NAME.test(item) && !clearPath(item)) return say(keepReference(item, backup));
    if ((pending === "maybe" || pending === "user") && looksRandom(item)) return hidden(here, walk);
    const joined = /^(--?[A-Za-z0-9_-]+)=([\s\S]*)$/.exec(item);
    if (joined && takesSecret(joined[1], backup)) return say(`${joined[1]}=${keepFlagValue(joined[2], backup)}`);
    if (joined && HEADER_FLAG.test(joined[1])) return say(`${joined[1]}=${hideHeader(joined[2], backup)}`);
    if (joined && ((curl && joined[1] === "--user") || joined[1] === "--proxy-user") && joined[2].includes(":") && !long) return say(`${joined[1]}=${hideUser(joined[2], backup)}`);
    // An argument that assigns a password holds it to its end, spaces and all.
    const assigned = PASSWORD_ARGUMENT.exec(item);
    if (assigned && hidePart(assigned[2], backup) !== assigned[2]) return say(`${assigned[1]}${HIDDEN}`);
    // -uname:password, or -su with it attached.
    const attached = curl && !long ? CURL_USER_ATTACHED.exec(item) : null;
    if (attached) return say(`${attached[1]}${hideUser(attached[2], backup)}`);
    if (joined && joined[1] === "--cookie" && !long) return sayCookies(joined[2], "--cookie=");
    if (((mysql || sshpass || login) && /^-p./.test(item)) || (redis && /^-a./.test(item)) || (sqlcmd && /^-P./.test(item))) {
      return say(`${item.slice(0, 2)}${keepReference(item.slice(2), backup)}`);
    }
    return scrub(item, here, walk);
  });
}

function scrubTable(table: Record<string, unknown>, at: Place, walk: Walk): Record<string, unknown> {
  const { backup } = walk;
  const block = at.block || (!at.entry && valueBlock(at.key, backup)) || CODEX_SET_BLOCK.test(at.path);
  const rules = at.rules || (!at.entry && RULE_TABLE.test(at.key));
  // Tables of named entries sit at the top of a file, or in a Codex profile.
  const tools = backup === "restorable" && CODEX_ENTRIES.test(at.path);
  const entries = Boolean(backup) && !at.entry && ((ENTRY_TABLES.has(at.key) && /^(?:profiles\.[^.]+\.)?[^.]+$/.test(at.path)) || tools);
  const program = typeof table.command === "string" ? table.command : undefined;
  const names = new Set<string>();
  let secretNames = 0;
  return Object.fromEntries(Object.entries(table).map(([key, child]) => {
    let name: string;
    let changed: boolean;
    if (rules && holdsSecret(key, backup)) {
      secretNames += 1;
      name = secretNames === 1 ? HIDDEN : `<redacted:${secretNames}>`;
      changed = true;
    } else {
      const mapped = mapFolders(key, walk);
      // A backup keeps a rule's pattern as written.
      name = rules && backup ? mapped : anonymize(mapped, backup);
      changed = name !== mapped;
    }
    if (names.has(name)) throw new Error("Two names would become one once private text is removed, so it was not copied.");
    names.add(name);
    const path = at.path ? `${at.path}.${name}` : name;
    if (changed) walk.redacted.add(path);
    return [name, scrub(child, {
      path, key, block, rules, program, entry: entries && (!tools || onlySwitches(child)), signIn: at.signIn,
      param: at.key === "query_params" && SECRET_PARAM.test(key),
      variable: at.key === "env_http_headers" || at.path.startsWith("sandbox.credentials.awsPairs["),
    }, walk)];
  }));
}

const isTable = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);

const onlySwitches = (value: unknown): boolean => typeof value === "boolean" || (typeof value === "string" && SWITCH_WORD.test(value)) ||
  (value !== null && typeof value === "object" && Object.values(value).every(onlySwitches));

// The shape Claude gives sandbox.credentials. Anything else under that name stays hidden.
const credentialRules = (table: Record<string, unknown>): boolean => Object.entries(table).every(([key, part]) => {
  if (key === "files" || key === "envVars") return Array.isArray(part) && part.every((rule) => isTable(rule) && Object.keys(rule).every((field) => CREDENTIAL_RULE_KEY.test(field)));
  if (key === "awsPairs") return Array.isArray(part) && part.every((pair) => isTable(pair) && Object.entries(pair).every(([field, name]) => field.endsWith("Var") && typeof name === "string" && VARIABLE_NAME.test(name)));
  if (key === "sigv4") return isTable(part) && Object.values(part).every((word) => word === "deny" || word === "passthrough");
  return (key === "preset" && typeof part === "string" && /^[a-z]+$/.test(part)) || (key === "allowPlaintextInject" && typeof part === "boolean");
});

const quoted = (word: unknown): string => `'${String(word).replaceAll("'", `'"'"'`)}'`;

function scrub(value: unknown, at: Place, walk: Walk): unknown {
  const { backup } = walk;
  const { key } = at;
  if (typeof value === "string") {
    if (VARIABLE_NAME.test(value) && (NAMES_A_VARIABLE.test(key) || (backup && at.variable))) return value;
    if (backup === "restorable" && ENV_FILTER.test(at.path) && /^(?:include|exclude)$/.test(value)) return value;
    if (COMMAND_SETTINGS.has(key)) {
      // A helper that prints a literal holds the secret after all.
      if (printsLiteral(value, backup === "restorable")) return hidden(at, walk);
      if (backup === "restorable") return shown(hideAddresses(scrubString(value, backup)), value, at, walk);
    }
  }
  if (backup === "restorable" && isTable(value) && TOKEN_COMMAND.test(at.path) && typeof value.command === "string") {
    return fetchesToken(value) ? scrubTable(value, at, walk) : hidden(at, walk);
  }
  if (at.signIn && !PUBLIC_SIGN_IN.has(key)) return typeof value === "string" ? shown(keepReference(value, backup), value, at, walk) : hidden(at, walk);
  // Claude Code and OpenCode keep a server's sign-in settings under oauth.
  if (backup === "restorable" && key.toLowerCase() === "oauth" && !at.entry && !at.rules && value && typeof value === "object" && !Array.isArray(value)) {
    return scrubTable(value as Record<string, unknown>, { ...at, signIn: true }, walk);
  }
  // In a backup, an entry's name (a server called 1password) says nothing about its table, nor a
  // permission pattern about the rules or the decision under it. Claude's sandbox.credentials
  // holds rules that deny files and variables, not credentials.
  const exempt = Boolean(backup) && ((at.entry && isTable(value)) || (at.rules && (typeof value === "object" || (typeof value === "string" && DECISION.test(value))))) ||
    (backup === "restorable" && at.path === "sandbox.credentials" && isTable(value) && credentialRules(value));
  const secret = key !== "" && !exempt && (at.param || secretName(key, value, backup));
  if (secret && !(backup && plainSetting(key, value))) {
    if (typeof value === "string") return shown(keepReference(value, backup), value, at, walk);
    if (backup && (typeof value === "boolean" || (typeof value === "number" && !words(key).some((word) => SECRET_NUMBER_WORDS.has(word))))) return value;
    return hidden(at, walk);
  }
  if (Array.isArray(value)) return scrubList(value, at, walk);
  if (value instanceof Date) return value;
  if (value && typeof value === "object") return scrubTable(value as Record<string, unknown>, at, walk);
  if (typeof value !== "string") return at.block && backup === "reference" && typeof value === "number" ? hidden(at, walk) : value;
  if (at.block) return shown(keepReference(value, backup), value, at, walk);
  // A rule is kept as written or not at all: a rewritten rule would match something else.
  if (at.rules && backup) return holdsSecret(value, backup) ? hidden(at, walk) : mapFolders(value, walk);
  const scrubbed = backup === "reference" && looksRandom(value) ? HIDDEN : scrubString(value, backup);
  const text = URL_KEY.test(key) ? hidePathKeys(scrubbed) : COMMAND_TEXT.has(key) ? hideAddresses(scrubbed) : scrubbed;
  // A tracked file never keeps a long string, however much of it was just hidden.
  if (!backup && (value.length > 300 || text.length > 300)) {
    walk.redacted.add(at.path);
    return `<long string ${text.length > 300 ? text.length : value.length} chars>`;
  }
  return shown(text, value, at, walk);
}

// Per-folder tables name local projects, personal and client ones included, and the
// auto-mode notes describe this machine's organisation and internal services. What is left
// out is noted too, so that a restore can say it is not put back.
function withoutLocalTables(document: unknown, redacted: Set<string>): unknown {
  if (!document || typeof document !== "object" || Array.isArray(document)) return document;
  const { projects, ...rest } = document as Record<string, any>;
  if (projects !== undefined) redacted.add("projects");
  if (rest.desktop?.["open-in-target-preferences"]?.perPath) {
    delete rest.desktop["open-in-target-preferences"].perPath;
    redacted.add("desktop.open-in-target-preferences.perPath");
  }
  if (rest.autoMode && typeof rest.autoMode === "object" && "environment" in rest.autoMode) {
    rest.autoMode = { ...rest.autoMode, environment: ["<redacted: describe your own environment here>"] };
    redacted.add("autoMode.environment");
  }
  return rest;
}

/** JSONC to JSON: comments and trailing commas removed, strings left as they are. */
export function stripJsonc(text: string): string {
  const tokens = (text.replace(/^﻿/, "").match(/"(?:\\.|[^"\\\n])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[,\]}]|[^"/,\]}]+|[\s\S]/g) ?? [])
    .filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
  return tokens.filter((token, index) => {
    if (token !== ",") return true;
    let later = index + 1;
    while (later < tokens.length && tokens[later].trim() === "") later += 1;
    return tokens[later] !== "}" && tokens[later] !== "]";
  }).join("");
}

// Plain JSON is tried first: stripping a very large file is slow.
function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(stripJsonc(text));
  }
}

function parse(text: string, kind: ConfigKind): unknown {
  return kind === "toml" ? parseToml(text) : kind === "yaml" ? parseYaml(text) : parseJsonc(text);
}

export function configKind(path: string): ConfigKind {
  return /\.toml$/i.test(path) ? "toml" : /\.ya?ml$/i.test(path) ? "yaml" : "json";
}

/**
 * The redacted form of one configuration file. `select` narrows the document first, for a
 * file where only one part is configuration. `redacted` receives the places where something
 * was hidden. Throws, without quoting the file, when the text does not parse, or when the
 * copy would not read back as it should.
 */
export function redactConfigText(raw: string, kind: ConfigKind, options: {
  home?: string; homeMarker?: string; project?: string; projectMarker?: string; select?: (document: any) => unknown;
  backup?: BackupMode; redacted?: string[];
} = {}): string {
  // Apps leave empty config files; there is nothing in one to parse or hide.
  if (!raw.trim()) return "";
  let document: unknown;
  try {
    document = parse(raw, kind);
  } catch {
    // A parser's own message quotes the line it stopped at, which may hold the secret.
    throw new Error(`could not be parsed as ${kind.toUpperCase()}, so it was not copied`);
  }
  const home = options.home ?? HOME;
  const walk: Walk = {
    backup: options.backup, home, marker: options.homeMarker ?? (home.startsWith("/Users/") ? "/Users/<user>" : "<home>"),
    project: options.project, projectMarker: options.projectMarker, redacted: new Set(),
  };
  const clean = scrub(withoutLocalTables(options.select ? options.select(document) : document, walk.redacted), { path: "", key: "" }, walk);
  let text: string;
  try {
    text = kind === "toml" ? stringifyToml(clean as Record<string, unknown>) : kind === "yaml" ? stringifyYaml(clean) : JSON.stringify(clean, null, 2);
    parse(text, kind);
  } catch {
    throw new Error(`could not be written back as ${kind.toUpperCase()}, so it was not copied`);
  }
  options.redacted?.push(...walk.redacted);
  return `${text.replace(/\n*$/, "")}\n`;
}
