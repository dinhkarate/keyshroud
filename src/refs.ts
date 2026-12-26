// Secret reference grammar. References are safe to commit; values never are.
//
//   bw://<item>                 -> login password
//   bw://<item>/<field>         -> password | username | notes | totp | uri | id
//   bw://<item>/fields/<name>   -> custom field
//   keyshroud://<item>[/...]    -> the same, from the local vault (the bare form is the item's value);
//                                  local://<item> is the older spelling and still reads the same
//
// Segments are percent-decoded, so an item named "a/b" is written bw://a%2Fb.
//
// Sources (sources.ts) are the secret managers keyshroud only reads from. All but op:// have
// one shape, <scheme>://<path>[?<param>=<value>][#<key>], and none names a server:
//
//   vault://<mount>/<path>[#<field>]            HashiCorp Vault or OpenBao, KV v1 or v2
//   infisical://<project id>/<env>/[<folder>/]<NAME>
//   op://<vault>/<item>/[<section>/]<field>     1Password's own syntax, given to `op` as written
//   awssecrets://<name or ARN>[?region=R][#<json key>]
//   awsssm://<parameter>[?region=R]             awsssm:///prod/db names the parameter /prod/db
//   gcpsecrets://<project>/<secret>[?version=N][#<json key>]
//   azurekeyvault://<vault name>/<secret>[/<version>][#<json key>]
//
// Without a #key the reference is the whole value (for vault://, the secret's only field).
// The legacy shell forms `!bw get <field> '<item>'` and `!…/bw-get '<item>'`
// are recognized so existing auth.json entries keep resolving without a shell,
// as is `!keyshroud get '<ref>'`, which auth.json holds for local items.
import { BRAND } from "./brand.ts";

export type RefField = "password" | "username" | "notes" | "totp" | "uri" | "id";
export const SOURCE_SCHEMES = ["vault", "infisical", "op", "awssecrets", "awsssm", "gcpsecrets", "azurekeyvault"] as const;
export type SourceScheme = (typeof SOURCE_SCHEMES)[number];
// No scheme: bw. For a source, `item` is the path, `field` its #key ("password": none) and
// `params` what follows a `?`.
export interface SecretRef { item: string; field: RefField | { custom: string }; scheme?: "local" | SourceScheme; params?: Record<string, string> }

// The vault an item reference reads; null for a source, which has no items of keyshroud's.
export function refStore(ref: SecretRef): "bw" | "local" | null {
  return ref.scheme === undefined ? "bw" : ref.scheme === "local" ? "local" : null;
}

const FIELDS: ReadonlySet<string> = new Set(["password", "username", "notes", "totp", "uri", "id"]);
const LEGACY_RE = /^!\s*(?:bw\s+get\s+(password|username|notes|totp|uri)|(?:[^\s]*\/)?bw-get)\s+'([^']+)'\s*$/;
// keyshroud itself, by name or path (keyshroud.cmd or .exe on Windows). Such a value is
// read here, never run: run, it would ask keyshroud again, without end.
const SELF = `^!\\s*(?:\\S*[\\\\/])?${BRAND.bin}(?:\\.(?:cmd|exe))?`;
const SELF_RE = new RegExp(`${SELF}(?:\\s|$)`, "i");
const SELF_GET_RE = new RegExp(`${SELF}\\s+get\\s+'([^']+)'\\s*$`, "i");

function decode(segment: string): string {
  try { return decodeURIComponent(segment); } catch { throw new Error("Invalid percent-encoding in secret reference"); }
}

// keyshroud:// names local vault items; local:// (its first spelling) is still read.
// `local:///x` is not a reference: a value like `local:///var/data` predates local://.
const LOCAL_SCHEMES = [BRAND.refScheme, "local"];
function localPrefix(value: string): string | null {
  for (const scheme of LOCAL_SCHEMES) if (value.startsWith(`${scheme}://`) && !value.startsWith(`${scheme}:///`)) return `${scheme}://`;
  return null;
}
function isLocalUrl(value: string): boolean { return localPrefix(value) !== null; }
function sourceScheme(value: string): SourceScheme | null {
  for (const scheme of SOURCE_SCHEMES) if (value.startsWith(`${scheme}://`)) return scheme;
  return null;
}

export function isSourceRef(raw: string): boolean { return sourceScheme(raw) !== null; }

export function isRef(raw: string): boolean {
  return raw.startsWith("bw://") || isLocalUrl(raw) || sourceScheme(raw) !== null || LEGACY_RE.test(raw) || SELF_GET_RE.test(raw);
}

// A `!keyshroud …` value: never run through a shell.
export function isSelfCommand(raw: string): boolean { return SELF_RE.test(raw.trim()); }

export function parseRef(raw: string): SecretRef | null {
  const value = raw.trim();
  const legacy = LEGACY_RE.exec(value);
  if (legacy) return { item: legacy[2], field: (legacy[1] as RefField | undefined) ?? "password" };
  const self = SELF_GET_RE.exec(value);
  // Only a reference inside: anything else (a variable name) would ask auth.json again.
  if (self) return parseUrlRef(self[1].trim());
  return parseUrlRef(value);
}

function parseSourceRef(scheme: SourceScheme, rest: string): SecretRef {
  if (scheme === "op") {
    if (!rest) throw new Error("Secret reference has no path");
    return { scheme, item: rest, field: "password" };
  }
  const hash = rest.indexOf("#");
  const [path, query] = (hash < 0 ? rest : rest.slice(0, hash)).split(/\?(.*)/s);
  const item = decode(path);
  if (!item) throw new Error("Secret reference has no path");
  // vals writes the key as `#/key`.
  const key = hash < 0 ? "" : decode(rest.slice(hash + 1)).replace(/^\//, "");
  if (hash >= 0 && !key) throw new Error("Secret reference has an empty key after #");
  const ref: SecretRef = { scheme, item, field: key ? { custom: key } : "password" };
  if (query) ref.params = Object.fromEntries(new URLSearchParams(query));
  return ref;
}

function parseUrlRef(value: string): SecretRef | null {
  const source = sourceScheme(value);
  if (source) return parseSourceRef(source, value.slice(source.length + 3));
  const local = localPrefix(value);
  const scheme = value.startsWith("bw://") ? "bw" : local ? "local" : null;
  if (!scheme) return null;
  const [itemPart, ...rest] = value.slice(local?.length ?? "bw://".length).split("/");
  const item = decode(itemPart ?? "");
  if (!item) throw new Error("Secret reference has no item name");
  const ref = (field: SecretRef["field"]): SecretRef => scheme === "local" ? { item, field, scheme } : { item, field };
  if (rest.length === 0 || (rest.length === 1 && rest[0] === "")) return ref("password");
  if (rest[0] === "fields" && rest.length >= 2) {
    const custom = decode(rest.slice(1).join("/"));
    if (!custom) throw new Error("Secret reference has an empty custom field name");
    return ref({ custom });
  }
  if (rest.length === 1 && FIELDS.has(rest[0])) return ref(rest[0] as RefField);
  throw new Error(`Unsupported secret reference field: ${rest.join("/")}`);
}

export function formatRef(ref: SecretRef): string {
  if (ref.scheme === "op") return `op://${ref.item}`;
  if (refStore(ref) === null) {
    const written = (text: string) => text.replace(/[%#?'}\s]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
    const query = ref.params && Object.keys(ref.params).length ? `?${new URLSearchParams(ref.params)}` : "";
    return `${ref.scheme}://${written(ref.item)}${query}${typeof ref.field === "object" ? `#${written(ref.field.custom)}` : ""}`;
  }
  const base = `${ref.scheme ? BRAND.refScheme : "bw"}://${encodeURIComponent(ref.item)}`;
  if (typeof ref.field === "object") return `${base}/fields/${encodeURIComponent(ref.field.custom)}`;
  return ref.field === "password" ? base : `${base}/${ref.field}`;
}

// A reference to an item's value as written into files: only the characters
// that would end it early are encoded (a path, a quote, an env-file comment, a
// {{ }} placeholder), so `bw://My item` reads as it did before local://.
export function refFor(itemName: string, scheme: "bw" | "local" = "bw"): string {
  return `${scheme === "local" ? BRAND.refScheme : "bw"}://${itemName.replace(/[%/'#}]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

// auth.json keeps the legacy shell form so pi/omp can still resolve the entry
// without this package loaded.
export function legacyRefFor(itemName: string): string {
  if (itemName.includes("'")) throw new Error("Vault item names used in auth.json references cannot contain single quotes");
  return `!bw get password '${itemName}'`;
}

// The auth.json form of a local item: pi/omp run it through the shell without
// this package; with it, keyshroud reads it without running anything.
export function localRefFor(itemName: string): string {
  return `!${BRAND.bin} get '${refFor(itemName, "local")}'`;
}

export const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

// Variables that change what a child process loads or runs, and the ones bw takes its login and
// session from. Env files can come from a cloned repo and agents can wire names, so neither may set these.
const LOADER_ENV_RE = /^(?:BW_SESSION|BW_PASSWORD|BW_CLIENTID|BW_CLIENTSECRET|BITWARDENCLI_APPDATA_DIR|PATH|HOME|ZDOTDIR|XDG_CONFIG_HOME|IFS|ENV|BASH_ENV|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PERL5OPT|PERL5LIB|PERLLIB|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|EDITOR|VISUAL|PAGER|LESSOPEN|LESSCLOSE|BROWSER|SSH_ASKPASS|SHELL|COMSPEC|PATHEXT|PSMODULEPATH|SYSTEMROOT|WINDIR|DOTNET_STARTUP_HOOKS|LUA_INIT\w*|PHPRC|PHP_INI_SCAN_DIR|PYTHONUSERBASE|R_PROFILE\w*|R_ENVIRON\w*|GOFLAGS|RUSTC_WRAPPER|RUSTC_WORKSPACE_WRAPPER|ELECTRON_RUN_AS_NODE|LD_\w*|DYLD_\w*|NPM_CONFIG_\w*|GIT_(?:SSH|SSH_COMMAND|EXEC_PATH|ASKPASS|EDITOR|PAGER|EXTERNAL_DIFF|PROXY_COMMAND|DIR|WORK_TREE|TEMPLATE_DIR|CONFIG\w*))$/i;
// The local vault's passphrase as a CI job exports it is reserved the same way.
export const PASSPHRASE_ENV = `${BRAND.envPrefix}_PASSPHRASE`;
export function isLoaderEnvName(name: string): boolean { return LOADER_ENV_RE.test(name) || name.toUpperCase() === PASSPHRASE_ENV; }

// Item names appear in native dialogs and lookups: one line of printable text,
// no padding (lookups trim, so a padded name would shadow an existing item).
export function itemNameProblem(name: string): string | null {
  if (!name || name !== name.trim()) return "must not be empty or start or end with spaces";
  if (name.length > 120) return "must be at most 120 characters";
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name)) return "must be one line of printable text";
  return null;
}

// Parses dotenv-style files whose values may be references:
//   GH_TOKEN=bw://GitHub CLI token
//   export SENTRY_DSN="bw://Sentry/fields/dsn"
//   LOG_LEVEL=debug            # literal values pass through
export function parseEnvFile(text: string): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!match) throw new Error(`Invalid env file line ${index + 1}`);
    let value = match[2];
    const quoted = /^(['"])(.*)\1(?:\s+#.*)?$/.exec(value);
    if (quoted) value = quoted[2];
    else value = value.replace(/\s+#.*$/, "").trim();
    out.push({ name: match[1], value });
  });
  return out;
}

export interface DotenvEntry { line: number; name: string; value: string; exported: boolean }

// Stricter than parseEnvFile, for `import`: a misread value would be stored in
// the vault, so anything ambiguous is reported by line number (never by value)
// instead of guessed. Values must also read back unchanged through parseEnvFile.
export function parseDotenvStrict(text: string): { entries: DotenvEntry[]; errors: Array<{ line: number; reason: string }> } {
  const entries: DotenvEntry[] = [];
  const errors: Array<{ line: number; reason: string }> = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const match = /^(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(trimmed);
    if (!match) { errors.push({ line, reason: "not a NAME=value line" }); return; }
    const rest = match[3].trim();
    let value: string;
    if (rest.startsWith("'") || rest.startsWith('"')) {
      const end = rest.indexOf(rest[0], 1);
      if (end < 0) { errors.push({ line, reason: "unterminated quote (multiline values are not supported)" }); return; }
      const after = rest.slice(end + 1).trim();
      if (after && !/^#/.test(after)) { errors.push({ line, reason: "text after the closing quote" }); return; }
      if (after && end + 1 === rest.indexOf("#", end)) { errors.push({ line, reason: "comment must be separated from the closing quote by a space" }); return; }
      value = rest.slice(1, end);
      if (rest[0] === '"' && /[\\$]/.test(value)) { errors.push({ line, reason: "escape sequence or $ expansion inside double quotes" }); return; }
    } else {
      value = rest.replace(/\s+#.*$/, "");
      if (value.includes("${")) { errors.push({ line, reason: "${} expansion" }); return; }
    }
    if (value.startsWith("!")) { errors.push({ line, reason: "value starts with '!' (env files cannot run commands)" }); return; }
    if (seen.has(match[2])) { errors.push({ line, reason: `duplicate key ${match[2]}` }); return; }
    seen.add(match[2]);
    entries.push({ line, name: match[2], value, exported: Boolean(match[1]) });
  });
  return { entries, errors };
}

const SECRET_NAME_RE = /(SECRET|TOKEN|PASSW(?:OR)?D|PASSPHRASE|(?:^|_)PASS(?:$|_)|PWD|(?:^|_)KEY(?:$|_)|APIKEY|PRIVATE|CREDENTIAL|(?:^|_)CREDS?(?:$|_)|AUTH|JWT|DSN|WEBHOOK|COOKIE|SIGNING|ENCRYPT|SALT)/i;
const SECRET_VALUE_RE = /^(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|sk-|sk_(?:live|test)_|rk_(?:live|test)_|whsec_|AKIA|ASIA|AIza|npm_|hf_|ya29\.|eyJ)/;
const URL_PASSWORD_RE = /^[a-z][a-z0-9+.-]*:\/\/[^\s:@/]*:[^\s@/]+@/i;

// Local heuristic for `import`: never sends anything anywhere. A known secret
// format wins over the name; otherwise names with a PUBLIC segment
// (NEXT_PUBLIC_*, VITE_PUBLIC_*) are meant to ship to browsers.
export function looksSecret(name: string, value: string): boolean {
  if (!value || isRef(value)) return false;
  if (SECRET_VALUE_RE.test(value) || URL_PASSWORD_RE.test(value)) return true;
  if (/(?:^|_)PUBLIC(?:$|_)/i.test(name)) return false;
  if (SECRET_NAME_RE.test(name) || /^[0-9a-f]{32,}$/i.test(value)) return true;
  return value.length >= 24 && !/\s/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value);
}
