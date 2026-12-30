// Runtime-neutral core: no pi/omp/Claude Code imports. Every caller (agent
// extensions, CLI, MCP server, hooks) goes through these functions.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { appendFile, chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, join, dirname, resolve as absolutePath, sep } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { BRAND } from "./brand.ts";
import { buildRedactIndex, type RedactIndex } from "./redact.ts";
import { ENV_NAME_RE, PASSPHRASE_ENV, formatRef, isLoaderEnvName, isRef, isSelfCommand, isSourceRef, itemNameProblem, legacyRefFor, localRefFor, parseEnvFile, parseRef, refFor, refStore, type SecretRef } from "./refs.ts";
import { cliFailure, fieldOf, infisicalLogin, infisicalRead, jsonField, sourceCommand, vaultCheck, vaultLogin, vaultRead, type Sources, type VaultSource } from "./sources.ts";
import {
  derivePassphraseKey, findLocalItem, formatVersion, keychainService, newPassphraseKey, newVaultId, openSession, openVault, parseVaultFile, passphraseProblem,
  sealSession, sealVault, serializeVault, unwrapFromEnclave, VAULT_KIND, VaultFormatError, VaultVersionError, wrapForEnclave,
  type EnclaveKey, type LocalItem, type VaultData, type VaultFile, type VaultHeader, type VaultKeySpec, type VaultKeyType,
} from "./vault.ts";

const P = BRAND.envPrefix;
function setting(name: string): string | undefined {
  const value = process.env[`${P}_${name}`]?.trim();
  return value ? value : undefined;
}

export const CONFIG_DIR = setting("CONFIG_DIR") ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), BRAND.configDirName);
export const SESSION_FILE = join(CONFIG_DIR, "session");
export const MASTER_PASSWORD_FILE = join(CONFIG_DIR, "master-password");
export const MASTER_VERIFIER_FILE = join(CONFIG_DIR, "master-password.scrypt");
export const REDACT_INDEX_FILE = join(CONFIG_DIR, "redact-index.json");
export const AUDIT_FILE = join(CONFIG_DIR, "audit.jsonl");
// The agent account's email and server: bw forgets both when it logs out.
export const ACCOUNT_FILE = join(CONFIG_DIR, "account.json");
// The local vault (format in vault.ts); a passphrase session keeps its secret
// in one file and the vault key, sealed under it, in the other.
export const VAULT_FILE = join(CONFIG_DIR, "vault.json");
// The default backend keyshroud picked on a machine with no bw setup ("local"),
// or "bw" after `setup`; write either to switch.
export const BACKEND_FILE = join(CONFIG_DIR, "backend");
// The read-only sources `source add` set up: a server's address and the references its
// credentials are kept under in keyshroud's own vault (no value).
export const SOURCES_FILE = join(CONFIG_DIR, "sources.json");
const VAULT_TOKEN_FILE = join(CONFIG_DIR, "vault.token");
const VAULT_SESSION_FILE = join(CONFIG_DIR, "vault.session");

// After `setup`, keyshroud keeps its own bw login (a dedicated agent account) in
// CONFIG_DIR/bw, with its own keychain entries, so the user's personal bw login
// and vault are never unlocked. Without it, keyshroud shares the default bw login.
export const OWN_BW_DIR = join(CONFIG_DIR, "bw");
export const PERSONAL_KEYCHAIN_MASTER_SERVICE = setting("PERSONAL_KEYCHAIN_MASTER") ?? "vaultwarden-master-password";
export let OWN_BW_LOGIN = false;
export let KEYCHAIN_MASTER_SERVICE = setting("KEYCHAIN_MASTER") ?? PERSONAL_KEYCHAIN_MASTER_SERVICE;
export let KEYCHAIN_CLIENT_ID_SERVICE = setting("KEYCHAIN_CLIENT_ID") ?? "vaultwarden-api-client-id";
export let KEYCHAIN_CLIENT_SECRET_SERVICE = setting("KEYCHAIN_CLIENT_SECRET") ?? "vaultwarden-api-client-secret";

export function useOwnBwLogin(): void {
  OWN_BW_LOGIN = true;
  process.env.BITWARDENCLI_APPDATA_DIR = OWN_BW_DIR;
  KEYCHAIN_MASTER_SERVICE = setting("KEYCHAIN_MASTER") ?? `${BRAND.bin}-master-password`;
  KEYCHAIN_CLIENT_ID_SERVICE = setting("KEYCHAIN_CLIENT_ID") ?? `${BRAND.bin}-api-client-id`;
  KEYCHAIN_CLIENT_SECRET_SERVICE = setting("KEYCHAIN_CLIENT_SECRET") ?? `${BRAND.bin}-api-client-secret`;
}
if (!process.env.BITWARDENCLI_APPDATA_DIR && existsSync(join(OWN_BW_DIR, "data.json"))) useOwnBwLogin();

export const PROVIDER_KEYS: ReadonlySet<string> = new Set([
  "anthropic", "openai", "azure-openai-responses", "deepseek", "google", "mistral",
  "groq", "cerebras", "cloudflare-ai-gateway", "cloudflare-workers-ai", "xai",
  "openrouter", "vercel-ai-gateway", "zai", "opencode", "opencode-go", "huggingface",
  "fireworks", "together", "kimi-coding", "minimax", "minimax-cn", "xiaomi",
  "xiaomi-token-plan-cn", "xiaomi-token-plan-ams", "xiaomi-token-plan-sgp",
]);

export interface VaultStatus { status: string; serverUrl: string | null; version: string | null; items: number | null }
export interface AuthTargets { own: string; omp: string; pi: string }

interface ExecResult { stdout: string; stderr: string }

// The Windows installer's keyshroud.exe holds this code and a Node in one file
// (scripts/build-standalone.mjs). Every module has the executable's own URL there, so files are
// looked up beside it; it starts itself without a script, and is no Node for other scripts.
export const STANDALONE = import.meta.url === pathToFileURL(process.execPath).href;
const UPDATE = STANDALONE ? `run the new installer from ${BRAND.installers}` : `npm i -g ${BRAND.bin}@latest`;
// In the standalone executable only, which may have been copied without its package.json.
declare const __version: string | undefined;
export async function ownVersion(): Promise<string> {
  if (typeof __version === "string") return __version;
  return (JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
}
// One word of a command line that is shown to a person. Windows: double quotes, which cmd.exe (it knows
// no others), PowerShell and Git Bash all take, unless the word holds what one of them would expand.
export function shownQuote(value: string): string {
  return process.platform === "win32" && !/["%$`]|\\$/.test(value) ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
}

// Windows: execFile and spawn run only .exe/.com files. npm puts CLIs (bw, npm,
// npx, ...) on PATH as .cmd shims: run the shim's script with this Node (the
// standalone executable: with the Node the shim would start). Other .cmd/.bat
// files go through cmd.exe, each argument quoted.
export interface Invocation { command: string; args: string[]; verbatim?: boolean }
const windowsResolved = new Map<string, { file: string; script?: string } | null>();
// Windows system tools by absolute path: a bare name is looked up in the current directory first.
export const SYSTEM32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const POWERSHELL = join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe");
// Our PowerShell scripts call no cmdlet, not even Add-Type or New-Object: for the first one, PowerShell
// looks through every installed module when it has no cache of them, 12 s and more on a fresh machine.
const loadAssembly = (name: string, token: string) => `[void][Reflection.Assembly]::Load('${name}, Version=4.0.0.0, Culture=neutral, PublicKeyToken=${token}')`;

// Every file a command's name can stand for on Windows, in the order they are tried.
function windowsCandidates(command: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const pathext = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  // `python3.12` still needs `.exe`; `npm.cmd` does not.
  const exts = pathext.some((ext) => command.toLowerCase().endsWith(ext.toLowerCase())) ? [""] : pathext;
  const dirs = /[\\/]/.test(command) ? [""] : (env.PATH ?? "").split(";").map((dir) => dir.replace(/^"(.*)"$/, "$1")).filter(Boolean);
  return dirs.flatMap((dir) => exts.map((ext) => dir ? join(dir, command + ext) : command + ext));
}

export function invocation(command: string, args: string[]): Invocation {
  if (process.platform !== "win32") return { command, args };
  if (!windowsResolved.has(command)) {
    let found: { file: string; script?: string } | null = null;
    for (const file of windowsCandidates(command)) {
      if (!existsSync(file)) continue;
      const script = /\.cmd$/i.test(file) ? /"%~?dp0%?\\([^"]+\.[cm]?js)"/i.exec(readFileSync(file, "utf8"))?.[1] : undefined;
      found = { file, script: script && join(dirname(file), script) };
      break;
    }
    windowsResolved.set(command, found);
  }
  const found = windowsResolved.get(command);
  // Not on PATH: fail instead of letting spawn find a file in the current directory.
  if (!found) {
    if (/[\\/]/.test(command)) return { command, args };
    // Not remembered: the program may be installed while this process lives.
    windowsResolved.delete(command);
    throw Object.assign(new Error(`${command}: not found on PATH`), { code: "ENOENT", spawnCode: "ENOENT" });
  }
  if (found.script) {
    const node = STANDALONE ? [join(dirname(found.file), "node.exe"), ...windowsCandidates("node.exe")].find((file) => existsSync(file)) : process.execPath;
    if (node) return { command: node, args: [found.script, ...args] };
  }
  if (!/\.(cmd|bat)$/i.test(found.file)) return { command: found.file, args };
  // cmd.exe ends a command at a line break whatever the escaping (BatBadBut).
  if (args.some((arg) => /[\r\n\0]/.test(arg))) throw Object.assign(new Error(`${command}: a .cmd/.bat argument cannot contain a line break`), { code: "EINVAL" });
  // As cross-spawn does: quote each argument for the C runtime, then escape every
  // cmd.exe metacharacter (`%` included) with ^, twice, because the batch file's
  // `%*` is parsed again; cmd then passes the text on as is.
  const meta = /([()\][%!^"`<>&|;, *?])/g;
  // Plain words go as they are, so a batch file that reads %1 sees them unchanged.
  const quote = (value: string) => /^[\w.\-\/\\:@+]+$/.test(value) ? value
    : `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`.replace(meta, "^$1").replace(meta, "^$1");
  return { command: process.env.ComSpec ?? join(SYSTEM32, "cmd.exe"), args: ["/d", "/s", "/c", `"${[found.file.replace(meta, "^$1"), ...args.map(quote)].join(" ")}"`], verbatim: true };
}

function bwCommand(args: string[]): [string, string[], boolean] {
  const { command, args: resolved, verbatim } = invocation("bw", args);
  return [command, resolved, Boolean(verbatim)];
}

// bw keeps one refresh token per login in data.json, and Vaultwarden replaces it
// on each refresh: two bw processes refreshing at once leave the slower one with
// a rejected token, and bw then drops the login for every agent. Commands that
// may talk to the server therefore run one at a time, across processes.
const BW_SERVER_COMMANDS = new Set(["sync", "login", "unlock", "create", "edit", "delete", "logout"]);
const BW_LOCK = join(CONFIG_DIR, "bw.lock");
// A newer bw migrates an older bw's data on the first unlock. When the
// migration's server call fails (bw 2026.9+ posts a user key id that
// Vaultwarden rejects), that unlock fails and the next one works.
const BW_MIGRATION_RE = /Encrypted Migrator|KeyIdBackfillError/;

async function withBwLock<T>(fn: () => Promise<T>): Promise<T> {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  // A holder keeps its lock fresh while it works (a login can wait minutes for a two-step code), so
  // one older than a minute was left by a process that died. A caller that waited a minute for a
  // live holder gives up: two bw processes at the server at once is what the lock is there to prevent.
  const owner = join(BW_LOCK, "owner");
  const token = randomBytes(8).toString("hex");
  const deadline = Date.now() + 60_000;
  for (;;) {
    try { await mkdir(BW_LOCK, { mode: 0o700 }); await writeFile(owner, token, { mode: 0o600 }); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const age = await stat(BW_LOCK).then((info) => Date.now() - info.mtimeMs, () => 0);
      if (age > 60_000) { await rm(BW_LOCK, { recursive: true, force: true }); continue; }
      if (Date.now() > deadline) throw new Error(`Another ${BRAND.bin} command has been talking to the vault server for over a minute (a login waiting for its code?); try again when it is done`);
      await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 100));
    }
  }
  const held = async () => (await readFile(owner, "utf8").catch(() => "")) === token;
  const fresh = setInterval(() => { const now = new Date(); void held().then((mine) => mine ? utimes(BW_LOCK, now, now) : undefined).catch(() => {}); }, 15_000);
  try { return await fn(); } finally {
    clearInterval(fresh);
    if (await held()) await rm(BW_LOCK, { recursive: true, force: true }).catch(() => {});
  }
}

function runFile(command: string, args: string[], options: Record<string, unknown> = {}, input?: string): Promise<ExecResult> {
  if (command === "bw" && BW_SERVER_COMMANDS.has(args[0])) return withBwLock(() => execBw(args, options, input).catch((error: Error) => {
    if (args[0] !== "unlock" || !BW_MIGRATION_RE.test(error.message)) throw error;
    return execBw(args, options, input);
  }));
  return command === "bw" ? execBw(args, options, input) : execRun(command, args, options, input);
}

function execBw(args: string[], options: Record<string, unknown>, input?: string): Promise<ExecResult> {
  // Without it a locked bw waits on a hidden master-password prompt nobody can answer.
  const env = { ...((options.env as NodeJS.ProcessEnv | undefined) ?? process.env), BW_NOINTERACTION: "true" };
  let command: string, verbatim: boolean;
  try { [command, args, verbatim] = bwCommand(args); } catch (error) { return Promise.reject(error); }
  return execRun(command, args, { ...options, env, windowsVerbatimArguments: verbatim }, input);
}

// What a command was given on stdin or as a password never comes back in its error. Every place
// a value stands in the message as it came is found first, places that overlap included (one
// value twice, or two values), and each run of them is replaced whole.
export function withoutSecrets(message: string, secrets: Array<string | undefined>): string {
  const spans: Array<[number, number]> = [];
  for (const secret of new Set(secrets)) {
    if (!secret || secret.length < 4) continue;
    for (let at = message.indexOf(secret); at !== -1; at = message.indexOf(secret, at + 1)) spans.push([at, at + secret.length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let out = "", cursor = 0;
  for (const [start, end] of spans) {
    if (end <= cursor) continue;
    if (start >= cursor) out += `${message.slice(cursor, start)}<redacted>`;
    cursor = end;
  }
  return out + message.slice(cursor);
}

// Every string in an item as bw is given one (base64 of its JSON): bw's error could quote any of them.
function encodedStrings(input?: string): string[] {
  const strings = (node: unknown): string[] => typeof node === "string" ? [node] : node && typeof node === "object" ? Object.values(node).flatMap(strings) : [];
  try { return input ? strings(JSON.parse(Buffer.from(input, "base64").toString("utf8"))) : []; } catch { return []; }
}

// That a program could not be started at all, kept on the error apart from anything it printed.
// Not on Windows: what fails to start there is what `invocation` chose to run the command with
// (cmd.exe for a batch file, node for a script), after it had found the command; only its own
// "not found on PATH" says a command is missing.
export function startFailure(error: { code?: unknown; syscall?: string }, platform: string = process.platform): { spawnCode?: string } {
  return platform !== "win32" && typeof error.code === "string" && error.syscall?.startsWith("spawn") ? { spawnCode: error.code } : {};
}

function execRun(command: string, args: string[], { secrets, ...options }: Record<string, unknown>, input?: string): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, options as never, (error, stdout, stderr) => {
      if (error) {
        const env = options.env as NodeJS.ProcessEnv | undefined;
        const message = withoutSecrets(String(stderr || error.message || "Command failed").trim(), [input, ...(secrets as string[] | undefined ?? []), env?.BW_PASSWORD, env?.BW_CLIENTSECRET, env?.BW_SESSION]);
        reject(Object.assign(new Error(message), startFailure(error)));
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
    if (input !== undefined && child.stdin) {
      // A child that exits before reading its stdin must not crash us with EPIPE.
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

// Wiring (ENV_NAME -> reference) lives in keyshroud's own env.json. pi and omp
// read keys from their auth.json, so a name is also written there when that
// agent is installed (its directory exists) or `--target` names it.
export function getAuthTargets(): AuthTargets {
  return {
    own: join(CONFIG_DIR, "env.json"),
    omp: join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".omp", "agent"), "auth.json"),
    pi: join(homedir(), ".pi", "agent", "auth.json"),
  };
}

// auth.json entries use a shell form so pi/omp resolve them even without this
// package loaded.
export function referenceFor(itemName: string, backend: BackendName = "bw"): string {
  return backend === "local" ? localRefFor(itemName) : legacyRefFor(itemName);
}

// Vault credentials never reach commands run on the agent's behalf: with the
// session token a child could dump the whole vault, defeating `--only`.
export const VAULT_ENV_KEYS: readonly string[] = ["BW_SESSION", "BW_PASSWORD", "BW_CLIENTID", "BW_CLIENTSECRET", "BITWARDENCLI_APPDATA_DIR"];

// Beside those, the passphrase a CI job pipes to `unlock --stdin` (PASSPHRASE_ENV, the name it is
// usually exported under) stays out of the commands keyshroud runs, and is masked.
// `drop`: wired names the caller did not select (`--only`): a value the agent itself was started
// with does not reach the command either. Windows does not tell `Name` from `NAME`.
export function childEnv(extra: Record<string, string> = {}, drop: string[] = []): Record<string, string> {
  const fold = (name: string) => process.platform === "win32" ? name.toUpperCase() : name;
  const injected = Object.entries(extra).filter(([name]) => !isLoaderEnvName(name));
  const left = new Set([...VAULT_ENV_KEYS, PASSPHRASE_ENV, ...drop, ...injected.map(([name]) => name)].map(fold));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !left.has(fold(name))) env[name] = value;
  for (const [name, value] of injected) env[name] = value;
  // A shell of Git for Windows rewrites what looks like a path in the environment of the programs it
  // starts (`/abc+def/==` too): the value would be wrong there, and no longer the one that is masked.
  if (process.platform === "win32" && injected.length) env.MSYS2_ENV_CONV_EXCL = [env.MSYS2_ENV_CONV_EXCL, ...injected.map(([name]) => `${name}=`)].filter(Boolean).join(";");
  return env;
}

// NODE_DEBUG makes Node.js print what a process handles to its stderr, unmasked: the environment of
// every program it starts (the injected values, a bw session, a master password), the headers of
// a request to a team vault, what a command printed. So the CLI never runs with it: it starts
// itself again without the variable (see cli.ts) and keeps the value under this name for the
// commands `run` and `secrets_run` start, whose own debug lines are masked like the rest.
export const NODE_DEBUG_KEPT = `${P}_NODE_DEBUG`;
export function withoutNodeDebug(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...from };
  let kept: string | undefined;
  // Windows: whatever the case it was set in.
  for (const name of Object.keys(env)) if (name.toUpperCase() === "NODE_DEBUG") { kept = env[name] || kept; delete env[name]; }
  if (kept) env[NODE_DEBUG_KEPT] = kept;
  return env;
}
// The environment of a command the user asked to run: childEnv, and NODE_DEBUG as they had set it.
export function commandEnv(extra: Record<string, string> = {}, drop: string[] = []): Record<string, string> {
  const env = childEnv(extra, drop);
  const kept = env[NODE_DEBUG_KEPT];
  delete env[NODE_DEBUG_KEPT];
  if (kept && !Object.keys(env).some((name) => name.toUpperCase() === "NODE_DEBUG")) env.NODE_DEBUG = kept;
  return env;
}

// `secrets`: values inside `input` (which bw gets encoded), kept out of an error as well.
export async function bw(args: string[], opts: { input?: string; session?: string; secrets?: string[] } = {}): Promise<string> {
  const session = opts.session ?? process.env.BW_SESSION;
  const env = { ...process.env, ...(session ? { BW_SESSION: session } : {}) };
  const result = await runFile("bw", args, { env, timeout: 20000, maxBuffer: 16 * 1024 * 1024, secrets: [...(opts.secrets ?? []), ...encodedStrings(opts.input)] }, opts.input);
  return result.stdout;
}

// Secrets are resolved from one batched `bw list items` call instead of one
// ~3s `bw get` process per reference. The decrypted items live only in this
// process's memory and share one TTL with the unlocked-session check.
export const SECRET_CACHE_TTL_MS = (() => {
  const raw = setting("CACHE_TTL_MS");
  const parsed = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 60 * 60 * 1000;
})();

// A session keyshroud opens ends after this long: a timer locks bw, so a copied
// token stops working too. `unlock --unattended` opens one without an end.
export const SESSION_TTL_MS = (() => {
  const raw = setting("SESSION_TTL_MS");
  const parsed = raw === undefined ? NaN : Number(raw);
  // At most a day; a session without an end is `unlock --unattended` in a terminal.
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 24 * 60 * 60 * 1000) : 30 * 60 * 1000;
})();

export interface VaultItem {
  id: string;
  name: string;
  password: string | null;
  username: string | null;
  notes: string | null;
  uris: string[];
  fields: Record<string, string>;
}

const AMBIGUOUS = Symbol("ambiguous");
interface VaultIndex { byName: Map<string, VaultItem | typeof AMBIGUOUS>; byId: Map<string, VaultItem> }

let vaultCache: { at: number; index: VaultIndex } | null = null;
let vaultPending: Promise<VaultIndex> | null = null;
let vaultMisses: Map<string, number> | null = null;
let sessionPending: Promise<string> | null = null;
let sessionVerifiedAt = 0;
// The token in BW_SESSION is the one in keyshroud's session file, so that file ends it. One that
// only came with the caller's environment has no such file: bw is asked on every use.
let sessionFromFile = false;
let sessionExpiresAt: number | null = null;

function normalizeItemName(name: string): string { return name.trim().toLowerCase(); }

export function invalidateSecretCache(): void {
  vaultCache = null;
  vaultPending = null;
  vaultMisses = null;
  sessionVerifiedAt = 0;
}

function toVaultItem(raw: unknown): VaultItem | null {
  const item = raw as {
    id?: unknown; name?: unknown; notes?: unknown;
    login?: { password?: unknown; username?: unknown; uris?: Array<{ uri?: unknown }> | null } | null;
    fields?: Array<{ name?: unknown; value?: unknown }> | null;
  };
  if (typeof item?.id !== "string" || typeof item.name !== "string") return null;
  const str = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
  const fields: Record<string, string> = {};
  for (const field of item.fields ?? []) if (typeof field?.name === "string" && typeof field.value === "string") fields[field.name] = field.value;
  return {
    id: item.id,
    name: item.name,
    password: str(item.login?.password),
    username: str(item.login?.username),
    notes: str(item.notes),
    uris: (item.login?.uris ?? []).map((entry) => str(entry?.uri)).filter((uri): uri is string => uri !== null),
    fields,
  };
}

// bw output holds secrets, and a JSON.parse error quotes part of its input.
async function bwJson(args: string[]): Promise<unknown> {
  const output = await bw(args);
  try { return JSON.parse(output); } catch { throw new Error(`bw ${args.slice(0, 2).join(" ")} returned output that is not JSON`); }
}

async function loadVault(): Promise<VaultIndex> {
  const index: VaultIndex = { byName: new Map(), byId: new Map() };
  const parsed = await bwJson(["list", "items"]);
  if (!Array.isArray(parsed)) return index;
  for (const raw of parsed) {
    const item = toVaultItem(raw);
    if (!item) continue;
    index.byId.set(item.id, item);
    const key = normalizeItemName(item.name);
    index.byName.set(key, index.byName.has(key) ? AMBIGUOUS : item);
  }
  return index;
}

function vaultIndex(): Promise<VaultIndex> {
  if (vaultCache && Date.now() - vaultCache.at < SECRET_CACHE_TTL_MS) return Promise.resolve(vaultCache.index);
  if (!vaultPending) {
    vaultPending = loadVault()
      .then((index) => { vaultCache = { at: Date.now(), index }; return index; })
      .finally(() => { vaultPending = null; });
  }
  return vaultPending;
}

// Why the last read of the vault failed, for "unresolved" messages.
let lastVaultError: string | null = null;
// " (reason)" for an unresolved-names message: the unlock error, else why the vault could not be read.
export function unresolvedReason(sessionError: string): string {
  const reason = sessionError || [lastVaultError, lastLocalError, ...new Set([...sourceErrors.values()].map((said) => said.text))].filter(Boolean).join("; ");
  return reason ? ` (${reason})` : "";
}
function vaultErrorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return DEAD_LOGIN_RE.test(text) ? DEAD_LOGIN : `bw could not read the vault: ${text.split("\n")[0].slice(0, 200)}`;
}

// Items created outside this process are not in the batched snapshot. A miss
// falls back to one direct `bw get item` per TTL window, so new items
// self-heal while deleted or renamed references stop spawning doomed lookups.
async function lookupItem(itemName: string): Promise<VaultItem | null> {
  const key = normalizeItemName(itemName);
  let index: VaultIndex | null = null;
  // Without a session bw answers nothing: neither the list nor the item is asked for.
  if (!process.env.BW_SESSION?.trim()) { lastVaultError = "bw could not read the vault: it is locked"; return null; }
  try { index = await vaultIndex(); lastVaultError = null; } catch (error) { lastVaultError = vaultErrorText(error); }
  const hit = index?.byId.get(itemName) ?? index?.byName.get(key);
  if (hit === AMBIGUOUS) throw new Error(`Ambiguous vault item name: ${itemName}`);
  if (hit) return hit;
  const missedAt = vaultMisses?.get(key);
  if (missedAt !== undefined && Date.now() - missedAt < SECRET_CACHE_TTL_MS) return null;
  (vaultMisses ??= new Map()).set(key, Date.now());
  try {
    const item = toVaultItem(await bwJson(["get", "item", itemName]));
    if (item) vaultMisses.delete(key);
    return item;
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (text.includes("More than one result")) throw new Error(`Ambiguous vault item name: ${itemName}`);
    return null;
  }
}

// `open: false` reads with the session this process has and never opens, renews or asks for one.
export async function resolveRef(ref: SecretRef, opts: { open?: boolean } = {}): Promise<string | null> {
  if (ref.scheme === "local") return resolveLocalRef(ref);
  if (refStore(ref) === null) return resolveSourceRef(ref, opts);
  if (opts.open !== false) {
    bwInUse = true;
    try { await ensureBwSession(); } catch {}
  }
  const item = await lookupItem(ref.item);
  if (!item) return null;
  const field = ref.field;
  if (typeof field === "object") return item.fields[field.custom] ?? null;
  switch (field) {
    case "password": return item.password;
    case "username": return item.username;
    case "notes": return item.notes;
    case "uri": return item.uris[0] ?? null;
    case "id": return item.id;
    case "totp": return (await bw(["get", "totp", item.id])).trim() || null;
  }
}

// Whether no file of this name is in any directory a command is looked for in, asked of the
// file system now (not of an earlier lookup). On Windows: every directory of PATH with every
// extension of PATHEXT, as `invocation` looks. Elsewhere: an empty entry of PATH is the current
// directory; without PATH the system's own two. A place that cannot be looked into is not known
// to be without it: then the answer is no.
export function nowhereOnPath(command: string, platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  const files = platform === "win32" ? windowsCandidates(command, env) : (env.PATH ?? "/usr/bin:/bin").split(delimiter).map((dir) => join(dir || ".", command));
  for (const file of files) {
    try { statSync(file); return false; } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    }
  }
  return true;
}

// The timeout leaves room for a macOS "allow access" prompt when the entry was
// stored with `setup --confirm-unlock`; a missing entry still fails at once.
export async function readKeychain(service: string): Promise<string | null> {
  // Windows has neither tool, and looks a bare name up in the current directory first.
  if (process.platform === "win32") return null;
  const user = process.env.USER || process.env.LOGNAME || "";
  try {
    const result = await runFile("security", ["find-generic-password", "-a", user, "-s", service, "-w"], { timeout: 120000, maxBuffer: 1024 * 1024 });
    return result.stdout.trim() || null;
  } catch {}
  try {
    const result = await runFile("secret-tool", ["lookup", "service", service, "account", user], { timeout: 10000, maxBuffer: 1024 * 1024 });
    return result.stdout.trim() || null;
  } catch {}
  return null;
}

// Linux: a locked Secret Service keyring (no desktop login, e.g. over SSH)
// answers every lookup with nothing and makes `secret-tool store` wait forever
// for an unlock prompt, so callers check this to say why instead.
export const KEYRING_LOCKED = "The Linux keyring is locked (log in to the desktop session, or unlock it with your keyring app)";
export async function keychainLocked(): Promise<boolean> {
  if (process.platform === "win32") return false;
  try {
    const result = await runFile("busctl", ["--user", "get-property", "org.freedesktop.secrets", "/org/freedesktop/secrets/aliases/default", "org.freedesktop.Secret.Collection", "Locked"], { timeout: 5000, maxBuffer: 1024 * 1024 });
    return result.stdout.trim() === "b true";
  } catch { return false; }
}

async function readMasterPassword(): Promise<string | null> {
  const keychain = await readKeychain(KEYCHAIN_MASTER_SERVICE);
  if (keychain) return keychain;
  try {
    return (await readFile(MASTER_PASSWORD_FILE, "utf8")).trim() || null;
  } catch { return null; }
}

// Where a master password that unlocks without asking is kept, if anywhere.
export async function storedMasterSource(): Promise<"keychain" | "file" | null> {
  if (await readKeychain(KEYCHAIN_MASTER_SERVICE)) return "keychain";
  try { if ((await readFile(MASTER_PASSWORD_FILE, "utf8")).trim()) return "file"; } catch {}
  return null;
}

export async function keychainPresence(): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const service of [KEYCHAIN_MASTER_SERVICE, KEYCHAIN_CLIENT_ID_SERVICE, KEYCHAIN_CLIENT_SECRET_SERVICE]) out[service] = (await readKeychain(service)) !== null;
  return out;
}

// bw 2026.9+ logs in, then fails a follow-up call (POST
// /api/accounts/key-management/user-key-id) that Vaultwarden before 1.37.4
// answers with 404, and exits 1 although the login is saved. The vault works
// as usual after that, so a failed login counts when bw is no longer logged out.
async function loggedInAnyway(email?: string): Promise<boolean> {
  const after = await rawStatus();
  return (after.status === "locked" || after.status === "unlocked") && (!email || after.email?.toLowerCase() === email.toLowerCase());
}

export async function rememberAccount(email: string, server: string): Promise<void> {
  const next = JSON.stringify({ email, server });
  if ((await readFile(ACCOUNT_FILE, "utf8").catch(() => "")).trim() === next) return;
  await writePrivateFile(ACCOUNT_FILE, `${next}\n`);
}

export async function readAccount(): Promise<{ email: string; server: string } | null> {
  try {
    const parsed = JSON.parse(await readFile(ACCOUNT_FILE, "utf8")) as { email?: unknown; server?: unknown };
    return typeof parsed.email === "string" && typeof parsed.server === "string" && /^https:\/\//.test(parsed.server) ? { email: parsed.email, server: parsed.server } : null;
  } catch { return null; }
}

async function rawStatus(session?: string): Promise<{ status: string; serverUrl: string | null; email: string | null }> {
  try {
    const parsed = JSON.parse(await bw(["status"], { session })) as { status?: unknown; serverUrl?: unknown; userEmail?: unknown };
    return { status: typeof parsed.status === "string" ? parsed.status : "unknown", serverUrl: typeof parsed.serverUrl === "string" ? parsed.serverUrl : null, email: typeof parsed.userEmail === "string" ? parsed.userEmail : null };
  } catch {
    return { status: "unavailable", serverUrl: null, email: null };
  }
}

export interface SessionOptions {
  // Ask the person at the keyboard when no master password (or passphrase session) is stored.
  prompt?: boolean;
  // Always ask, and open a session without an end (hosts nobody sits at).
  unattended?: boolean;
  // The local vault's passphrase, read from stdin by `unlock --stdin` (CI, containers), instead of asking.
  passphrase?: string;
}

// Opens the default backend: bw's session (its token is returned), or the local vault ("").
export async function ensureSession(opts: SessionOptions = {}): Promise<string> {
  if ((await defaultBackend()) === "local") { await openLocal(opts); return ""; }
  return ensureBwSession(opts);
}

export async function openBackend(backend: BackendName, opts: SessionOptions = {}): Promise<void> {
  if (backend === "local") await openLocal(opts); else await ensureBwSession(opts);
}

// Opens what these values need, and the default backend (whose values are
// masked too), so a master password or passphrase is asked once, up front.
export async function ensureUnlocked(raws: string[], opts: SessionOptions = {}): Promise<void> {
  const wanted = new Set<BackendName>([await defaultBackend()]);
  for (const raw of raws) { const backend = backendOf(raw); if (backend) wanted.add(backend); }
  const errors: string[] = [];
  for (const backend of wanted) {
    try { await openBackend(backend, opts); } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  }
  if (errors.length) throw new Error(errors.join("; "));
}

// What a wired value is read from: one of keyshroud's vaults, a source, or neither (a literal,
// another program's command).
function originOf(raw: string): BackendName | "source" | null {
  try { const ref = parseRef(raw); if (ref) return refStore(ref) ?? "source"; } catch { return null; }
  return isBwSource(raw) ? "bw" : null;
}

function backendOf(raw: string): BackendName | null {
  const origin = originOf(raw);
  return origin === "source" ? null : origin;
}

export function ensureBwSession(opts: SessionOptions = {}): Promise<string> {
  bwInUse = true;
  if (sessionPending) return opts.prompt || opts.unattended ? sessionPending.catch(() => ensureBwSession(opts)) : sessionPending;
  if (sessionExpiresAt !== null && Date.now() >= sessionExpiresAt) {
    delete process.env.BW_SESSION;
    invalidateSecretCache();
    sessionExpiresAt = null;
  }
  const existing = process.env.BW_SESSION?.trim();
  if (!opts.unattended && existing && sessionFromFile && Date.now() - sessionVerifiedAt < SECRET_CACHE_TTL_MS) {
    // `lock` in another process, or a newer unlock, ended the session this process holds: forget what it cached.
    return readSession().then((stored) => {
      if (stored?.token === existing) return existing;
      forgetBwSession();
      return ensureBwSession(opts);
    });
  }
  // One pass over the wired names asks once per name: a vault that did not open a moment ago is
  // not asked again (each ask starts bw) unless the session file changed since, or someone is there to ask.
  const quiet = !opts.prompt && !opts.unattended;
  if (quiet && sessionFailure && Date.now() - sessionFailure.at < SESSION_FAILURE_MS) {
    const failure = sessionFailure;
    return readSession().then((stored) => {
      if ((stored?.token ?? null) === failure.token) throw failure.error;
      if (sessionFailure === failure) sessionFailure = null;
      return ensureBwSession(opts);
    });
  }
  // No session, no cached items: a failed unlock leaves nothing behind to read.
  sessionPending = ensureSessionInner(existing, opts)
    .then((token) => { sessionVerifiedAt = Date.now(); sessionFailure = null; return token; }, async (error) => {
      invalidateSecretCache();
      sessionFailure = quiet ? { at: Date.now(), token: (await readSession())?.token ?? null, error } : null;
      throw error;
    })
    .finally(() => { sessionPending = null; });
  return sessionPending;
}
const SESSION_FAILURE_MS = 2000;
let sessionFailure: { at: number; token: string | null; error: unknown } | null = null;

function forgetBwSession(): void {
  delete process.env.BW_SESSION;
  sessionExpiresAt = null;
  sessionFromFile = false;
  invalidateSecretCache();
}

// The environment for another keyshroud process (the MCP server started after an update). A session
// keyshroud opened is left out: that process reads the session file, so `lock` and the session's
// end reach it as they reach this one.
export function ownProcessEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (sessionFromFile) delete env.BW_SESSION;
  return env;
}

async function writePrivateFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp.${randomBytes(6).toString("hex")}`;
  await writeFile(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
  await chmod(path, 0o600);
}

// The session file holds the token, then `expires=<epoch ms>` or `expires=never`.
// A file written before sessions could end counts from its mtime.
export async function readSession(): Promise<{ token: string; expiresAt: number | null } | null> {
  try {
    const [token = "", meta = ""] = (await readFile(SESSION_FILE, "utf8")).split("\n").map((line) => line.trim());
    if (!token) return null;
    if (meta === "expires=never") return { token, expiresAt: null };
    const at = Number(meta.slice("expires=".length));
    return { token, expiresAt: meta.startsWith("expires=") && Number.isFinite(at) ? at : (await stat(SESSION_FILE)).mtimeMs + SESSION_TTL_MS };
  } catch { return null; }
}

async function writeSession(token: string, unattended: boolean, expiresAt: number | null = unattended ? null : Date.now() + SESSION_TTL_MS): Promise<void> {
  await writePrivateFile(SESSION_FILE, `${token}\nexpires=${expiresAt ?? "never"}\n`);
  process.env.BW_SESSION = token;
  sessionFromFile = true;
  sessionExpiresAt = expiresAt;
  if (expiresAt !== null) armLockTimer(token, expiresAt);
}

const LOCK_VARS = { token: `${P}_LOCK_TOKEN`, file: `${P}_LOCK_FILE`, bw: `${P}_LOCK_BW`, status: `${P}_LOCK_BW_STATUS`, lock: `${P}_LOCK_BW_LOCK`, verbatim: `${P}_LOCK_BW_VERBATIM` };
// The timers that run in a Node of their own, as its script: they wait for the end of a session
// after this process is gone. `node -e` runs them; the standalone executable, by name.
export const LOCK_TIMERS = {
  bw: [
    `const fs = require("fs"), { execFile } = require("child_process"), e = process.env;`,
    `const opts = { windowsHide: true, windowsVerbatimArguments: e.${LOCK_VARS.verbatim} === "1" };`,
    `const tick = () => { const left = Number(e.${P}_LOCK_AT) - Date.now(); if (left > 0) return setTimeout(tick, Math.min(left, 30000));`,
    `  execFile(e.${LOCK_VARS.bw}, JSON.parse(e.${LOCK_VARS.status}), { ...opts, env: { ...e, BW_SESSION: e.${LOCK_VARS.token} } }, (error, out) => {`,
    `    if (!/"status":\\s*"unlocked"/.test(String(out))) return;`,
    `    fs.rmSync(e.${LOCK_VARS.file}, { force: true }); execFile(e.${LOCK_VARS.bw}, JSON.parse(e.${LOCK_VARS.lock}), opts, () => {}); }); };`,
    `tick();`,
  ].join("\n"),
  local: [
    `const fs = require("fs"), e = process.env;`,
    `const tick = () => { const left = Number(e.${P}_LOCK_AT) - Date.now(); if (left > 0) return setTimeout(tick, Math.min(left, 30000));`,
    `  try { if (JSON.parse(fs.readFileSync(e.${P}_LOCK_FILE, "utf8")).id === e.${P}_LOCK_ID) fs.rmSync(e.${P}_LOCK_FILE, { force: true }); } catch {} };`,
    `tick();`,
  ].join("\n"),
};
function lockTimer(name: keyof typeof LOCK_TIMERS): [string, string[]] {
  return [process.execPath, STANDALONE ? ["_timer", name] : ["-e", LOCK_TIMERS[name]]];
}

// Locks bw when the session ends, even if nothing calls keyshroud then. A
// session that a later unlock replaced is left alone. The token reaches the
// timer through its environment, never argv.
function armLockTimer(token: string, expiresAt: number): void {
  if (setting("LOCK_TIMER") === "0") return;
  // bw lock needs only its data directory, not the session or API key.
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && (name === "BITWARDENCLI_APPDATA_DIR" || !VAULT_ENV_KEYS.includes(name))) env[name] = value;
  const vars = LOCK_VARS;
  let bwPath: string, statusArgs: string[], lockArgs: string[], verbatim: boolean;
  try { [bwPath, statusArgs, verbatim] = bwCommand(["status"]); [, lockArgs] = bwCommand(["lock"]); } catch { return; }
  // The wait checks the wall clock, so time asleep (a closed laptop) counts.
  // At the end it asks bw whether its own token still works rather than
  // trusting the session file, which an agent can rewrite: a later unlock
  // replaced the token, a live one is this session.
  // Windows: a detached Node, since powershell does not start without a console
  // and children that are not detached die with this process.
  const timer: [string, string[]] = process.platform === "win32"
    ? lockTimer("bw")
    : ["/bin/sh", ["-c", `while now=$(date +%s); [ "$now" -lt "$1" ]; do left=$(($1 - now)); sleep $((left < 30 ? left : 30)); done; if BW_SESSION="$${vars.token}" bw status 2>/dev/null | grep -q '"status": *"unlocked"'; then rm -f "$2"; bw lock >/dev/null 2>&1; fi`, "sh", String(Math.ceil(expiresAt / 1000)), SESSION_FILE]];
  const child = spawn(timer[0], timer[1], {
    detached: true, stdio: "ignore", windowsHide: true,
    env: { ...env, [vars.token]: token, [vars.file]: SESSION_FILE, [`${P}_LOCK_AT`]: String(expiresAt), [vars.bw]: bwPath, [vars.status]: JSON.stringify(statusArgs), [vars.lock]: JSON.stringify(lockArgs), [vars.verbatim]: verbatim ? "1" : "0", BW_NOINTERACTION: "true" },
  });
  child.on("error", () => {});
  child.unref();
}

async function lockedError(): Promise<Error> {
  const keyring = await keychainLocked() ? " (the Linux keyring is locked, so a stored one could not be read)" : "";
  return new Error(`The vault is locked and no master password is stored: run \`${BRAND.bin} unlock\` in a terminal${keyring}`);
}

async function useStoredSession(): Promise<string | null> {
  const stored = await readSession();
  if (!stored) return null;
  if (stored.expiresAt !== null && Date.now() >= stored.expiresAt) { await lockBw(); return null; }
  if ((await rawStatus(stored.token)).status !== "unlocked") return null;
  process.env.BW_SESSION = stored.token;
  sessionFromFile = true;
  sessionExpiresAt = stored.expiresAt;
  return stored.token;
}

// Another process is already asking: use the session it opens. null when that
// dialog closed without one (a wrong password, or a Save dialog), so ask again.
async function waitForSession(): Promise<string | null> {
  const deadline = Date.now() + DIALOG_TIMEOUT_MS + 30_000;
  let closedAt = 0;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const token = await useStoredSession();
    if (token) return token;
    const held = await readFile(DIALOG_LOCK, "utf8").catch(() => "");
    if (held.startsWith("cancelled:")) throw new Error("Cancelled");
    // The dialog closes before its bw login and unlock (20 s each at most) write the session.
    const open = held.startsWith("open:") && Date.now() - Number(held.slice(5)) < DIALOG_TIMEOUT_MS + 30_000;
    if (open) closedAt = 0;
    else if (!closedAt) closedAt = Date.now();
    else if (Date.now() - closedAt > 45_000) return null;
  }
  throw new Error(DIALOG_BUSY);
}

async function ensureSessionInner(existing: string | undefined, opts: SessionOptions): Promise<string> {
  if (!opts.unattended) {
    // A token that is not the one in the session file: keyshroud's own was ended there (`lock`, a
    // newer unlock); one from the caller's environment counts for as long as bw opens with it.
    if (existing && existing !== (await readSession())?.token) {
      if (!sessionFromFile && (await rawStatus(existing)).status === "unlocked") return existing;
      forgetBwSession();
    }
    const stored = await useStoredSession();
    if (stored) return stored;
  }

  // Logged out: log in first (API key, else the stored master password once
  // Touch ID approves), so nobody types a password for nothing.
  const beforeLogin = await rawStatus();
  if (beforeLogin.status === "unauthenticated") {
    const loggedOut = `bw is logged out: run \`${BRAND.bin} setup --email EMAIL --server URL --registered\` (agent account) or \`bw login\` in a terminal; with the API key in the keychain keyshroud logs in by itself, and on a Mac with the master password in the keychain it asks for Touch ID first (see \`doctor\`)`;
    const clientId = await readKeychain(KEYCHAIN_CLIENT_ID_SERVICE);
    const clientSecret = await readKeychain(KEYCHAIN_CLIENT_SECRET_SERVICE);
    if (clientId && clientSecret) {
      await runFile("bw", ["login", "--apikey"], { env: { ...process.env, BW_CLIENTID: clientId, BW_CLIENTSECRET: clientSecret }, timeout: 20000, maxBuffer: 4 * 1024 * 1024 })
        .catch(async (error: Error) => { if (!(await loggedInAnyway())) throw error; });
    } else {
      const account = OWN_BW_LOGIN && !opts.unattended ? await readAccount() : null;
      const master = account ? await readMasterPassword() : null;
      if (!account || !master) throw new Error(loggedOut);
      try { await approveWithTouchId(`log ${account.email} back in to the vault`); } catch (error) {
        if (!(error instanceof Error && error.message === DIALOG_BUSY)) throw new Error(`Touch ID was not approved; ${loggedOut}`);
        // Another process is asking already: use the login it makes.
        const token = await waitForSession();
        if (token) return token;
        throw new Error(loggedOut);
      }
      await runFile("bw", ["config", "server", account.server], { timeout: 20000, maxBuffer: 1024 * 1024 });
      await runFile("bw", ["login", account.email, "--passwordenv", "BW_PASSWORD", "--raw"], { env: { ...process.env, BW_PASSWORD: master }, timeout: 20000, maxBuffer: 4 * 1024 * 1024 })
        .catch(async (error: Error) => { if (!(await loggedInAnyway(account.email))) throw error; });
    }
  } else if (OWN_BW_LOGIN && beforeLogin.email && beforeLogin.serverUrl) {
    await rememberAccount(beforeLogin.email, beforeLogin.serverUrl).catch(() => {});
  }
  // A stored master password unlocks without asking; --unattended always asks.
  let master = opts.unattended ? null : await readMasterPassword();
  const asked = !master;
  if (!master) {
    if (!opts.prompt && !opts.unattended) throw await lockedError();
    for (;;) {
      try { master = await askMasterPassword({ unattended: opts.unattended, terminal: true }); break; } catch (error) {
        if (!(error instanceof Error && (error.message === DIALOG_BUSY || error.message === ASKED_IN_TERMINAL))) throw error;
        const token = await waitForSession();
        if (token) return token;
      }
    }
    if (master === null) throw await lockedError();
  }
  // bw unlock replaces the token, so copies of the old one stop working; a
  // wrong password leaves the open session alone.
  const unlocked = await runFile("bw", ["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], {
    env: { ...process.env, BW_PASSWORD: master }, timeout: 20000, maxBuffer: 4 * 1024 * 1024,
  }).catch((error: Error) => {
    // bw reports a wrong password as a decryption failure on several stderr lines.
    throw /Invalid master password|decryption operation failed/i.test(error.message) ? new Error("Wrong master password; nothing was unlocked") : error;
  });
  const token = unlocked.stdout.trim();
  if (!token) throw new Error("Vaultwarden unlock returned no session");
  await writeSession(token, Boolean(opts.unattended));
  if (asked) await writeMasterVerifier(master);
  try { await bw(["sync", "--quiet"], { session: token }); } catch {}
  invalidateSecretCache();
  return token;
}

// bw drops its login when the server rejects the refresh token; every agent
// on this machine then needs a new login, so name it instead of "not found".
const DEAD_LOGIN_RE = /invalid_grant|refresh token|not logged in|logged out|unauthori[sz]ed|\b401\b|invalid_token/i;
const DEAD_LOGIN = `bw's login on this machine expired or was revoked by the server: run \`${BRAND.bin} setup --email EMAIL --server URL --registered\` (agent account) or \`bw login\` in a terminal`;

// `dialog terminal`: `unlock` in a terminal window opens the session; the caller then reads it as
// it reads one that another process opened. Returns when no terminal window is in use here.
async function unlockInTerminal(): Promise<void> {
  const window = await runInTerminal(["unlock"]);
  if (!window) return;
  if (window.code === 0) throw new Error(ASKED_IN_TERMINAL);
  throw new Error(window.output.trim().split("\n").pop() || "Cancelled");
}

// Ask the person at the keyboard: a masked prompt on a terminal, else a native
// dialog. null when nobody can be asked (SSH without a terminal, no display).
export async function askMasterPassword(opts: { email?: string; unattended?: boolean; terminal?: boolean } = {}): Promise<string | null> {
  const account = opts.email ?? (await rawStatus()).email ?? "the vault account";
  const span = opts.unattended ? "with no time limit (unattended)" : `for ${Math.round(SESSION_TTL_MS / 60000)} minutes`;
  const tty = process.stdin.isTTY && process.stderr.isTTY;
  // A session without an end is opened by the person at a terminal, never from a dialog an agent opened.
  if (opts.unattended && !tty) throw new Error("An unattended session needs a terminal: run this command in one");
  if (tty) {
    process.stderr.write(`${BRAND.name}: unlocking ${account} ${span}.\n`);
    const value = await readMasked(`Master password of ${account}: `);
    if (!value) throw new Error("Cancelled");
    return value;
  }
  if (opts.terminal) await unlockInTerminal();
  const value = await nativePasswordDialog([
    "A program on this computer, usually an AI agent, needs a secret and the vault is locked.",
    "",
    `Unlock ${account} ${span}?`,
    "",
    `Enter the master password of ${account}.`,
    `Asked from: ${await askedFrom()}`,
    ...ownTerminal(`${BRAND.bin} unlock`),
  ].join("\n"), "Unlock");
  if (value === "") throw new Error("Cancelled");
  return value;
}

// A scrypt hash of a master password that was typed, so add/rotate can refuse
// it when it is not stored. No easier to guess from than bw's own data.json.
const SCRYPT_PARAMS = { N: 2 ** 17, r: 8, p: 1 };
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number, options: ScryptOptions) => Promise<Buffer>;

async function writeMasterVerifier(master: string): Promise<void> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(master, salt, 32, { ...SCRYPT_PARAMS, maxmem: SCRYPT_MAXMEM });
  await writePrivateFile(MASTER_VERIFIER_FILE, `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString("base64")}$${hash.toString("base64")}\n`);
}

// null when there is no verifier in the form keyshroud writes.
async function matchesMasterVerifier(secret: string): Promise<boolean | null> {
  let parts: string[];
  try { parts = (await readFile(MASTER_VERIFIER_FILE, "utf8")).trim().split("$"); } catch { return null; }
  const [kind, N, r, p, salt = "", hash = ""] = parts;
  const expected = Buffer.from(hash, "base64");
  if (parts.length !== 6 || kind !== "scrypt" || `${N}$${r}$${p}` !== `${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}` || expected.length !== 32 || Buffer.from(salt, "base64").length !== 16) return null;
  const actual = await scryptAsync(secret, Buffer.from(salt, "base64"), 32, { ...SCRYPT_PARAMS, maxmem: SCRYPT_MAXMEM });
  return timingSafeEqual(actual, expected);
}

// Without a verifier (an agent can delete the file) try the value itself: bw
// unlock is local, and a match replaces the session token, so keep the new one.
// "no" only when there is no vault on this machine for the value to open (starting bw fails
// because there is no such program, or all bw says to the unlock is "You are not logged in."), or
// when bw says the password is wrong. A bw that fails any other way (a program that is there but
// cannot be run, a login that ran out, a file it cannot read, no answer) has not answered: "unknown".
async function unlocksVault(secret: string, keep = true): Promise<"yes" | "no" | "unknown"> {
  const before = await readSession();
  let token: string;
  try {
    token = (await runFile("bw", ["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], { env: { ...process.env, BW_PASSWORD: secret }, timeout: 20000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
  } catch (error) {
    // No program: starting it failed for want of a file (the failure itself, not a text that any
    // file operation could carry; on Windows the lookup's own "not found"), and no file of that
    // name is anywhere a command is looked for right now (a bw that is there but cannot start, a
    // script without its interpreter, a batch file without cmd.exe, is not "no bw").
    if ((error as { spawnCode?: string }).spawnCode === "ENOENT" && nowhereOnPath("bw")) return "no";
    const message = error instanceof Error ? error.message : "";
    // What bw said, without what Node adds about itself around it.
    const said = message.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !/^\(node:\d+\) |^\(Use `[^`]* --trace-/.test(line)).join("\n");
    return /Invalid master password|decryption operation failed/i.test(message) || /^You are not logged in\.?$/i.test(said) ? "no" : "unknown";
  }
  if (!token) return "unknown";
  // A login keyshroud does not use is locked again: the try must not leave it open.
  if (!keep) {
    if (!await runFile("bw", ["lock"], { env: process.env, timeout: 20000, maxBuffer: 1024 * 1024 }).then(() => true, () => false)) throw new Error("Refusing to store the vault master password as a secret (and bw could not be locked again: run `bw lock`)");
    return "yes";
  }
  // The session keeps its end, at most one session length away: the file is the agent's to write.
  await writeSession(token, false, Math.min(before?.expiresAt ?? Infinity, Date.now() + SESSION_TTL_MS));
  await writeMasterVerifier(secret);
  return "yes";
}

// Store a keychain entry by letting the OS tool prompt for the value on the
// user's terminal, so keyshroud never holds it in argv. `confirm` (macOS) trusts
// no app, so every later read asks the user first.
export async function storeKeychainInteractive(service: string, label: string, confirm: boolean): Promise<boolean> {
  if (process.platform === "win32") return false;
  const user = process.env.USER || process.env.LOGNAME || "";
  const attempts: Array<[string, string[]]> = process.platform === "darwin"
    ? [["security", ["add-generic-password", "-U", "-a", user, "-s", service, "-l", label, ...(confirm ? ["-T", ""] : []), "-w"]]]
    : [["secret-tool", ["store", `--label=${label}`, "service", service, "account", user]]];
  // -U keeps an existing entry's access list, so an ask-every-time entry is recreated.
  if (process.platform !== "darwin" && await keychainLocked()) throw new Error(KEYRING_LOCKED);
  if (process.platform === "darwin" && confirm) await runFile("security", ["delete-generic-password", "-a", user, "-s", service], { timeout: 10000, maxBuffer: 1024 * 1024 }).catch(() => {});
  for (const [command, args] of attempts) {
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(command, args, { stdio: "inherit" });
      child.on("error", () => resolve(null));
      child.on("exit", (exit) => resolve(exit));
    });
    if (code === 0) return true;
  }
  return false;
}

// `setup`: log keyshroud's own bw login in to the agent account. stdin and
// stderr stay on the terminal so bw can ask for a two-step login code.
export async function loginOwnAccount(email: string, master: string, unattended = false): Promise<string> {
  const token = await withBwLock(() => new Promise<string>((resolve, reject) => {
    const [command, args, verbatim] = bwCommand(["login", email, "--passwordenv", "BW_PASSWORD", "--raw"]);
    const child = spawn(command, args, { env: { ...process.env, BW_PASSWORD: master }, stdio: ["inherit", "pipe", "inherit"], windowsVerbatimArguments: verbatim });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
    child.on("error", reject);
    child.on("exit", (exit) => { if (exit === 0 && out.trim()) resolve(out.trim()); else { process.stderr.write("\n"); reject(new Error("bw login failed")); } });
  })).catch(async (error: Error) => {
    if (!(await loggedInAnyway(email))) throw error;
    process.stderr.write(`${BRAND.bin}: the login worked; the error above is bw 2026.9+ calling an endpoint that Vaultwarden added in 1.37.4\n`);
    return (await runFile("bw", ["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], { env: { ...process.env, BW_PASSWORD: master }, timeout: 20000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
  });
  if (!token) throw new Error("bw login returned no session");
  await writeSession(token, unattended);
  await writeMasterVerifier(master);
  try { await bw(["sync", "--quiet"], { session: token }); } catch {}
  invalidateSecretCache();
  return token;
}

// `migrate`: read the items of the bw login the user had before setup (the
// default bw data dir), then lock it again. The values stay in memory.
// `holdsMaster`: the ids of items with that vault's master password in them (wherever it was read
// from), which would hand the agent account the whole personal vault. `stored`: it came from the keychain.
export async function readPersonalItems(): Promise<{ items: Array<Record<string, unknown>>; holdsMaster: Set<unknown>; stored: boolean }> {
  let master = await readKeychain(PERSONAL_KEYCHAIN_MASTER_SERVICE);
  const stored = Boolean(master);
  if (!master && process.stdin.isTTY && process.stderr.isTTY) master = await readMasked("Master password of your personal vault: ") || null;
  if (!master) throw new Error(`Run \`${BRAND.bin} migrate\` in a terminal: it asks for your personal master password (or reads the keychain entry ${PERSONAL_KEYCHAIN_MASTER_SERVICE})`);
  const env = (extra: Record<string, string>) => {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !VAULT_ENV_KEYS.includes(name)) out[name] = value;
    return { ...out, ...extra };
  };
  const token = (await runFile("bw", ["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], { env: env({ BW_PASSWORD: master }), timeout: 30000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
  if (!token) throw new Error("Personal vault unlock returned no session");
  try {
    const output = (await runFile("bw", ["list", "items"], { env: env({ BW_SESSION: token }), timeout: 120000, maxBuffer: 256 * 1024 * 1024 })).stdout;
    let parsed: unknown;
    try { parsed = JSON.parse(output); } catch { throw new Error("bw list items returned output that is not JSON"); }
    const items = Array.isArray(parsed) ? parsed as Array<Record<string, unknown>> : [];
    const password = master;
    const strings = (node: unknown): string[] => typeof node === "string" ? [node] : node && typeof node === "object" ? Object.values(node).flatMap(strings) : [];
    return { items, holdsMaster: new Set(items.filter((item) => strings(item).some((text) => text.includes(password))).map((item) => item.id)), stored };
  } finally {
    try { await runFile("bw", ["lock"], { env: env({}), timeout: 20000, maxBuffer: 1024 * 1024 }); } catch {}
  }
}

// A personal item as a new item for the agent account: no ids, folders,
// organizations, history, attachments or per-item key (encrypted to the personal account).
export async function copyItemToOwnVault(item: Record<string, unknown>): Promise<void> {
  const copy: Record<string, unknown> = { ...item, favorite: false };
  for (const key of ["id", "key", "object", "organizationId", "folderId", "collectionIds", "revisionDate", "creationDate", "deletedDate", "passwordHistory", "attachments"]) delete copy[key];
  await bw(["create", "item"], { input: Buffer.from(JSON.stringify(copy), "utf8").toString("base64") });
}

export async function syncOwnVault(): Promise<void> { await bw(["sync", "--quiet"]); invalidateSecretCache(); }

// Forget the cached sessions: bw locks (when keyshroud uses it), and a
// passphrase vault needs its passphrase again. The next resolve unlocks again
// from the keychain, or asks.
export async function lock(): Promise<{ bw: boolean; local: boolean }> {
  const local = await lockLocal();
  const bwUsed = existsSync(SESSION_FILE) || await usesBw();
  if (bwUsed) await lockBw();
  return { bw: bwUsed, local };
}

async function lockBw(): Promise<void> {
  try { await unlink(SESSION_FILE); } catch {}
  try { await bw(["lock"]); } catch {}
  forgetBwSession();
}

// Append-only record of which names were used, by whom. Never values.
export async function audit(action: string, names: string[], consumer: string): Promise<void> {
  if (setting("AUDIT") === "0") return;
  try {
    await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
    await appendFile(AUDIT_FILE, `${JSON.stringify({ ts: new Date().toISOString(), action, names, consumer, cwd: process.cwd() })}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {}
}

export async function getStatus(): Promise<VaultStatus> {
  let status = "unavailable";
  let serverUrl: string | null = null;
  let version: string | null = null;
  let items: number | null = null;
  try {
    const parsed = JSON.parse(await bw(["status"])) as { status?: unknown; serverUrl?: unknown };
    status = typeof parsed.status === "string" ? parsed.status : status;
    serverUrl = typeof parsed.serverUrl === "string" ? parsed.serverUrl : null;
  } catch {}
  try { version = (await bw(["--version"])).trim() || null; } catch {}
  if (status === "unlocked") {
    try { items = (await vaultIndex()).byId.size; } catch {}
  }
  return { status, serverUrl, version, items };
}

// Resolves an auth.json / env-file value: references through the vault cache,
// other `!command` values through the shell (pi's auth.json convention), and
// anything else as a literal.
export async function resolveShellValue(raw: unknown): Promise<string | null> {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return null;
  const ref = parseRef(value);
  if (ref) return resolveRef(ref);
  if (!value.startsWith("!")) return value;
  // Any other `!keyshroud …` would ask keyshroud again, without end.
  if (isSelfCommand(value)) return null;
  const command = value.slice(1).trim();
  if (command.startsWith("bw ")) { try { await ensureBwSession(); } catch {} }
  try {
    const result = await runFile("/bin/sh", ["-c", command], { env: process.env, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    return result.stdout.trim() || null;
  } catch { return null; }
}

export function isSecretSource(raw: string): boolean {
  const value = raw.trim();
  return value.startsWith("!") || isRef(value);
}

export async function readAuthEntries(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

export function authEntryRaw(entry: unknown): string | undefined {
  const raw = typeof entry === "string" ? entry : entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as { key?: unknown }).key : undefined;
  return typeof raw === "string" ? raw : undefined;
}

// A lock: a directory holding its owner's token, so one holder at most finds its own there. It is
// held for milliseconds and broken after 30 s; a holder that lost it (a paused process) neither
// writes nor removes its successor's lock. Beside an auth.json it is the directory pi and omp
// lock too (proper-lockfile: `<file>.lock/`): they wait for it as for their own, and cannot break
// it, since they remove a stale lock with rmdir and this one is not empty. So no writer of theirs
// gets in while keyshroud holds it; they fail until the lock goes.
async function acquireLock(dir: string): Promise<{ held: () => Promise<boolean>; release: () => Promise<void> }> {
  const owner = join(dir, "owner");
  const token = randomBytes(8).toString("hex");
  const start = Date.now();
  for (;;) {
    try { await mkdir(dir, { mode: 0o700 }); await writeFile(owner, token, { mode: 0o600 }); break; } catch (error) {
      // ENOENT: the directory just made was taken over before its owner was written.
      if (!["EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      const lockedAt = await stat(dir).then((info) => info.mtimeMs, () => null);
      if (lockedAt !== null && Date.now() - lockedAt > 30000) { await rm(dir, { recursive: true, force: true }); continue; }
      if (Date.now() - start > 60000) throw new Error(`Timed out waiting for the lock ${dir}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  const held = async () => (await readFile(owner, "utf8").catch(() => "")) === token;
  return { held, release: async () => { if (await held()) await rm(dir, { recursive: true, force: true }); } };
}

// The lock of one file. Temp files found on taking it were left by a holder that lost it:
// removing them makes its late rename fail rather than replace the file (see writeVaultFile).
async function withFileLock<T>(file: string, dir: string, fn: (held: () => Promise<boolean>) => Promise<T>): Promise<T> {
  const lock = await acquireLock(dir);
  try {
    const temp = `${basename(file)}.tmp.`;
    for (const name of await readdir(dirname(file)).catch(() => [])) if (name.startsWith(temp)) await rm(join(dirname(file), name), { force: true }).catch(() => {});
    return await fn(lock.held);
  } finally { await lock.release(); }
}

// A path with the links of its directory followed, its last name kept.
async function spelledPath(path: string): Promise<string> {
  return join(await realpath(dirname(path)).catch(() => dirname(path)), basename(path));
}

// The file a path names once every link in it is followed (the path itself while the file does not exist yet).
async function resolvedPath(path: string): Promise<string> {
  return realpath(path).catch(() => spelledPath(path));
}

// A lock left by a keyshroud that was killed while it wrote: pi and omp cannot remove it (it is
// not empty), so it is taken over, which voids what that writer had pending, and let go.
async function clearAbandonedLock(given: string): Promise<void> {
  const path = absolutePath(given);
  for (const dir of new Set([`${await resolvedPath(path)}.lock`, `${await spelledPath(path)}.lock`])) {
    const lockedAt = await stat(dir).then((info) => info.mtimeMs, () => null);
    if (lockedAt === null || Date.now() - lockedAt <= 30000 || !(await readdir(dir).catch(() => [])).length) continue;
    await updateFile(path, async () => {}).catch(() => {});
    return;
  }
}

// Unlike readAuthEntries, a write must never start from an empty object just
// because the file was unreadable: that would wipe every provider login.
async function readAuthForUpdate(path: string): Promise<Record<string, unknown>> {
  let text: string;
  try { text = await readFile(path, "utf8"); } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return {};
    throw error;
  }
  let parsed: unknown;
  try { parsed = text.trim() ? JSON.parse(text) : {}; } catch { parsed = null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${path} is not a valid JSON object; refusing to overwrite it`);
  return parsed as Record<string, unknown>;
}

// One writer at a time for `path`: `fn` gets the file to read (a symlink's target, so the link is
// written through, not replaced) and a `write` that replaces it. The lock is the one beside that
// target, `<target>.lock`: every link to the file leads to it, and it is the directory pi and omp
// lock (pi up to 1.2 locks beside the path as it is spelled instead, so when the path's last name
// is itself a link, the lock beside it is taken as well, after the target's).
// A writer paused past the 30 s replaces nothing, whoever comes next and however its locks went,
// because of where its new text waits for the rename: inside the target's lock, and, when there
// is a lock beside a link, named through a link inside that one (`<link>.lock/via/pending.x`).
// Anyone's next write needs one of the two directories gone first (keyshroud removes them whole,
// pi can only once they are empty), and with either gone the rename has nothing to move.
// `write` takes the mode the file gets once it is in place (what waits is 0600 whatever that is).
export async function updateFile<T>(given: string, fn: (target: string, write: (content: string, mode?: number) => Promise<void>) => Promise<T>): Promise<T> {
  const path = absolutePath(given);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const target = await resolvedPath(path);
  const lock = await acquireLock(`${target}.lock`);
  try {
    const spelled = await spelledPath(path);
    const beside = spelled === target ? null : await acquireLock(`${spelled}.lock`);
    try {
      const held = async () => (await lock.held()) && (!beside || await beside.held());
      const lost = new Error(`This process lost the lock of ${path} (it was paused for over 30 seconds); nothing was written`);
      const through = beside ? join(`${spelled}.lock`, "via") : `${target}.lock`;
      if (beside) await symlink(`${target}.lock`, through, "junction").catch(() => { throw lost; });
      return await fn(target, async (content, mode = 0o600) => {
        const name = `pending.${randomBytes(6).toString("hex")}`;
        // Nothing is put into a directory that has become someone else's lock.
        if (!(await held())) throw lost;
        // A mode wider than 0600 is given to the very file that was staged, through a handle taken
        // before the rename: by the time it is set, the path may name a later writer's file.
        let staged: Awaited<ReturnType<typeof open>> | null = null;
        try {
          await writeFile(join(through, name), content, { encoding: "utf8", mode: 0o600, flag: "wx" });
          if (mode !== 0o600 && process.platform !== "win32") staged = await open(join(through, name), "r");
          if (!(await held())) throw lost;
          await rename(join(through, name), target);
          // The staged file was 0600 already; a filesystem without modes must not undo a finished write.
          await (staged ? staged.chmod(mode) : chmod(target, mode)).catch(() => {});
        } catch (error) {
          await rm(join(`${target}.lock`, name), { force: true }).catch(() => {});
          throw (error as NodeJS.ErrnoException).code === "ENOENT" ? lost : error;
        } finally { await staged?.close().catch(() => {}); }
      });
    } finally { await beside?.release(); }
  } finally { await lock.release(); }
}

async function updateAuthFile(path: string, update: (current: Record<string, unknown>) => Record<string, unknown> | null): Promise<boolean> {
  return updateFile(path, async (target, write) => {
    const next = update(await readAuthForUpdate(target));
    if (!next) return false;
    await write(`${JSON.stringify(next, null, 2)}\n`);
    return true;
  });
}

// `replaces`: the entry is written only over this one (what the caller read before): one changed since stays.
export async function writeAuthEntry(path: string, name: string, key: string, opts: { overwrite?: boolean; replaces?: string } = {}): Promise<{ ok: boolean; message: string }> {
  // Two of the files can be links to one: the entry the first write made is the second one's too.
  let same = false;
  const ok = await updateAuthFile(path, (current) => {
    const now = Object.hasOwn(current, name) ? authEntryRaw(current[name]) : undefined;
    const allowed = opts.replaces !== undefined ? now === opts.replaces : opts.overwrite === true || !Object.hasOwn(current, name);
    if (!allowed) { same = now === key; return null; }
    return { ...current, [name]: { type: "api_key", key } };
  });
  return ok || same ? { ok: true, message: "Entry saved." } : { ok: false, message: `${name} already exists in ${path}` };
}

export async function deleteAuthEntry(path: string, name: string): Promise<boolean> {
  return updateAuthFile(path, (current) => {
    if (!Object.hasOwn(current, name)) return null;
    const next = { ...current };
    delete next[name];
    return next;
  });
}

export interface ResolvedEnv {
  // Every resolved variable, literals included.
  values: Record<string, string>;
  // The subset that came from the vault or a shell command; these are redacted.
  secrets: Record<string, string>;
  // Names whose reference did not resolve.
  missing: string[];
}

export async function resolveEntries(entries: Array<{ name: string; raw: string }>, opts: { preferProcessEnv?: boolean; injected?: Record<string, string> } = {}): Promise<ResolvedEnv> {
  const result: ResolvedEnv = { values: {}, secrets: {}, missing: [] };
  // Resolvers share the session and the batched vault snapshot, so the whole
  // pass costs one `bw list items` however many entries there are.
  const resolved = await Promise.all(entries.map(async ({ name, raw }) => {
    // A value this process put into its own environment is resolved again, so a rotation reaches
    // it. From bw or a source, the old value stays while it cannot be read (a session that ended,
    // a server that is away); from the local vault it goes, so `lock` and the end of a session reach it.
    const own = opts.injected?.[name] !== undefined && opts.injected[name] === process.env[name] ? originOf(raw) : null;
    const kept = own !== null && own !== "local";
    const inherited = opts.preferProcessEnv && !own ? process.env[name] : undefined;
    if (inherited) return { name, value: inherited, secret: isSecretSource(raw) };
    if (!raw.trim()) return { name, value: "", secret: false };
    let value: string | null = null;
    try { value = await resolveShellValue(raw); } catch { return { name, value: kept ? process.env[name] ?? null : null, secret: true }; }
    if (!value && kept) value = process.env[name] ?? null;
    return { name, value, secret: isSecretSource(raw) };
  }));
  for (const { name, value, secret } of resolved) {
    // An empty literal (`NAME=`) is a value; only an empty secret is unresolved. A NUL cannot be
    // in a process environment, and the error for one would quote the value.
    if (value === null || (value === "" && secret) || value.includes("\0")) { result.missing.push(name); continue; }
    result.values[name] = value;
    if (secret) result.secrets[name] = value;
  }
  return result;
}

// Env files are data that may come from a cloned repo or an agent, so only
// references and literals are allowed; `!command` values would be code execution.
export async function envFileEntries(path: string): Promise<Array<{ name: string; raw: string }>> {
  return parseEnvFile(await readFile(path, "utf8")).map(({ name, value }) => {
    if (value.trim().startsWith("!")) throw new Error(`${path}: ${name} uses a shell command; env files accept only bw:// references, ${BRAND.refScheme}:// references, source references (vault://, …) and literals`);
    if (isLoaderEnvName(name)) throw new Error(`${path}: ${name} changes what programs load or run; env files cannot set it`);
    return { name, raw: value };
  });
}

// Every file that holds wiring; a later one wins when they disagree.
export function wiringFiles(): string[] {
  const targets = getAuthTargets();
  return [targets.own, targets.pi, targets.omp];
}

// Where a new name is written: env.json, plus the named agents' auth.json (default: the installed ones).
export function wiringTargets(only?: Array<"omp" | "pi">): string[] {
  const targets = getAuthTargets();
  return [targets.own, ...(["omp", "pi"] as const).filter((agent) => only ? only.includes(agent) : existsSync(dirname(targets[agent]))).map((agent) => targets[agent])];
}

export async function wiredEntries(): Promise<Record<string, unknown>> {
  let merged: Record<string, unknown> = {};
  for (const path of wiringFiles()) { await clearAbandonedLock(path); merged = { ...merged, ...(await readAuthEntries(path)) }; }
  return merged;
}

export async function authEnvEntries(): Promise<Array<{ name: string; raw: string }>> {
  const merged = await wiredEntries();
  const entries: Array<{ name: string; raw: string }> = [];
  for (const [name, entry] of Object.entries(merged)) {
    if (!ENV_NAME_RE.test(name) || PROVIDER_KEYS.has(name) || isLoaderEnvName(name)) continue;
    const raw = authEntryRaw(entry);
    if (raw !== undefined) entries.push({ name, raw });
  }
  return entries;
}

// A project's scope: `.keyshroud.json` in the working directory, or in the nearest directory
// above it, { "only": ["NAME", "PREFIX_*"] }. With one, only the wired names it lists are put
// into a command's environment, listed, or given by name there. It can only narrow: a name
// still has to be wired on this machine, and every value is masked as before. It is a default
// for the work in that directory, not a wall: whoever can write the file can widen it.
export const SCOPE_FILE = `.${BRAND.bin}.json`;
export interface Scope { path: string; only: string[] }
const SCOPE_PATTERN_RE = /^[A-Z0-9_*]+$/;
export function scopePatternOk(pattern: string): boolean { return SCOPE_PATTERN_RE.test(pattern); }

// The scope file that applies in `from`; null when there is none. One that cannot be read or is
// not what it should be is an error, so that a broken file never means "everything".
export async function projectScope(from: string = process.cwd()): Promise<Scope | null> {
  // The directories above where the work really is: a link to a project is that project.
  for (let dir = await realpath(from).catch(() => absolutePath(from)); ; dir = dirname(dir)) {
    const path = join(dir, SCOPE_FILE);
    let text: string | null = null;
    try { text = await readFile(path, "utf8"); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Not there at all, or there and not readable: a link to a file that is gone is the second.
      const there = code === "ENOENT" || code === "ENOTDIR" ? await lstat(path).then(() => true, () => false) : true;
      if (there) throw new Error(`${path} cannot be read (${code ?? "error"}): no secret is in scope here`);
    }
    if (text !== null) {
      let parsed: unknown = null;
      try { parsed = JSON.parse(text); } catch {}
      const only = parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length === 1 ? (parsed as { only?: unknown }).only : undefined;
      if (!Array.isArray(only) || !only.every((pattern): pattern is string => typeof pattern === "string" && scopePatternOk(pattern))) {
        throw new Error(`${path} is not a scope file ({ "only": ["NAME", "PREFIX_*"] }): no secret is in scope here`);
      }
      return { path, only };
    }
    if (dirname(dir) === dir) return null;
  }
}

// `*` stands for any run of characters. Matched piece by piece, left to right: a pattern from a
// cloned repository costs no more than its length.
function matchesPattern(pattern: string, name: string): boolean {
  const parts = pattern.split("*");
  const first = parts[0], last = parts[parts.length - 1];
  if (parts.length === 1) return pattern === name;
  if (name.length < first.length + last.length || !name.startsWith(first) || !name.endsWith(last)) return false;
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = name.indexOf(part, at);
    if (found < 0 || found + part.length > name.length - last.length) return false;
    at = found + part.length;
  }
  return true;
}

export function inScope(scope: Scope | null, name: string): boolean {
  return !scope || scope.only.some((pattern) => matchesPattern(pattern, name));
}

// The wired names of this project: all of them without a scope; `outside` are the others.
export async function scopedEnvEntries(from?: string): Promise<{ entries: Array<{ name: string; raw: string }>; outside: string[]; scope: Scope | null }> {
  const scope = await projectScope(from);
  const all = await authEnvEntries();
  const entries = all.filter((entry) => inScope(scope, entry.name));
  return { entries, outside: [...new Set(all.filter((entry) => !inScope(scope, entry.name)).map((entry) => entry.name))], scope };
}

// Environment wired through pi/omp auth.json. Values already present in the
// process environment win, matching earlier releases, except local vault values
// this process set itself (`injected`): those are resolved again, so `lock` and
// the end of a passphrase session reach them.
export async function buildEnvMap(injected: Record<string, string> = {}): Promise<Record<string, string>> {
  try { return (await resolveEntries((await scopedEnvEntries()).entries, { preferProcessEnv: true, injected })).values; } catch { return {}; }
}

// Values to redact in-process: wired secrets (labelled by variable name), the
// vault session token, a master password file, every other login password in
// the bw snapshot (when keyshroud uses bw), and every value in the local vault
// (when it opens without asking).
export async function redactionValues(wired: Record<string, string> = {}): Promise<Record<string, string>> {
  let local: LocalVault | null = null;
  try { local = await openLocal(); } catch {}
  const values = await indexedValues(wired);
  try { const master = (await readFile(MASTER_PASSWORD_FILE, "utf8")).trim(); if (master) addValue(values, "MASTER_PASSWORD", master); } catch {}
  // Without a session bw cannot list anything: asking it would only start a process that fails.
  if (await usesBw() && process.env.BW_SESSION?.trim()) {
    try {
      for (const item of (await vaultIndex()).byId.values()) if (item.password) addValue(values, item.name, item.password);
    } catch {}
  }
  for (const item of local?.data.items ?? []) if (item.value) addValue(values, item.name, item.value);
  return values;
}

// A label names one value: when another value has the name already (two items of one name, an
// item named like a variable), this one gets a number, so that neither is left out.
function addValue(values: Record<string, string>, name: string, value: string): void {
  let label = name;
  for (let n = 2; Object.hasOwn(values, label) && values[label] !== value; n++) label = `${name} (${n})`;
  values[label] = value;
}

// Values masked before stay masked when a name gets a new one (a rotation): a tool started
// earlier can still print the old one. `earlier` is what a long-lived process masked so far.
export function withEarlierValues(values: Record<string, string>, earlier: Record<string, string>): Record<string, string> {
  const known = new Set(Object.values(values));
  for (const [name, value] of Object.entries(earlier)) if (!known.has(value)) { addValue(values, name.replace(/ \(\d+\)$/, ""), value); known.add(value); }
  return values;
}

// A key as pi 1.5 reads it, token by token as pi does: `$NAME` and `${NAME}` stand for variables,
// `$$` and `$!` for the characters, a `${…}` that holds no name is text up to its brace, and any
// other `$` is one. null when a variable it names is not set (pi then has no key). `variable`
// looks a name up as pi does: in the entry's own `env` first, then in the environment.
function filledTemplate(raw: string, variable: (name: string) => string | undefined): string | null {
  let out = "";
  for (let at = 0; at < raw.length;) {
    const dollar = raw.indexOf("$", at);
    if (dollar < 0) { out += raw.slice(at); break; }
    out += raw.slice(at, dollar);
    const next = raw[dollar + 1];
    if (next === "$" || next === "!") { out += next; at = dollar + 2; continue; }
    let name: string | undefined, end: number;
    if (next === "{") {
      const close = raw.indexOf("}", dollar + 2);
      if (close < 0) { out += "$"; at = dollar + 1; continue; }
      name = raw.slice(dollar + 2, close); end = close + 1;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) { out += raw.slice(dollar, end); at = end; continue; }
    } else {
      name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(raw.slice(dollar + 1))?.[0];
      if (!name) { out += "$"; at = dollar + 1; continue; }
      end = dollar + 1 + name.length;
    }
    const value = variable(name);
    if (!value) return null;
    out += value; at = end;
  }
  return out;
}

// What the wiring files hold, whatever a command injects of it, masked like the injected entries:
// - every reference in every file, also one that another file or an env file overrides under
//   the same name, and one under a provider's name that pi alone uses. It is read from a vault
//   that is open: a bw reference only with a session this process opened that has not run out,
//   and without opening, renewing or asking for one (that can take seconds, or a Touch ID sheet,
//   for a value nobody asked for), a source's only when this process has read it already (no
//   request, no CLI and its sign-in); another program's `!command` is not run;
// - a key written out in a file (an API key pasted into pi's auth.json).
// An entry that cannot be read (a reference that is not one, an item that is gone) is left out
// by itself: the rest is still masked.
async function heldValue(ref: SecretRef): Promise<string | null> {
  const live = sessionVerifiedAt > 0 && Boolean(process.env.BW_SESSION) && (sessionExpiresAt === null || Date.now() < sessionExpiresAt);
  return refStore(ref) !== "bw" || live ? resolveRef(ref, { open: false }) : null;
}

async function wiringFileValues(): Promise<Array<[string, string]>> {
  const found: Array<[string, string]> = [];
  for (const path of wiringFiles()) for (const [name, entry] of Object.entries(await readAuthEntries(path))) {
    const raw = authEntryRaw(entry)?.trim();
    if (!raw) continue;
    if (isSecretSource(raw)) {
      try {
        const ref = parseRef(raw);
        const value = ref ? await heldValue(ref) : null;
        if (value) found.push([name, value]);
      } catch {}
      continue;
    }
    // A key that is nothing but a variable's name (`NAME`, and `$NAME` or `${NAME}` since pi 1.5)
    // is that variable's value; the name is not masked. A bare name with no such variable is
    // the key itself. Any other text is the key as older pi reads it, and with its variables
    // filled in as pi 1.5 does.
    // pi 1.5 takes a variable from the entry's own `env` (names to texts) before the environment.
    const own = entry && typeof entry === "object" ? (entry as { env?: unknown }).env : undefined;
    const variable = (wanted: string) => {
      const mine = own && typeof own === "object" && Object.hasOwn(own, wanted) ? (own as Record<string, unknown>)[wanted] : undefined;
      return (typeof mine === "string" && mine) || process.env[wanted];
    };
    const named = /^(?:\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*))$/.exec(raw);
    const values = named ? [(named[3] ? process.env[named[3]] : variable((named[1] ?? named[2])!)) || (named[3] ? raw : "")] : [raw, filledTemplate(raw, variable)];
    for (const value of new Set(values)) if (value) found.push([name, value]);
  }
  return found;
}

// What the hook index holds: wired values, what else the wiring files hold, and the session tokens.
export async function indexedValues(wired: Record<string, string> = {}): Promise<Record<string, string>> {
  const values = indexValues(wired);
  for (const [name, value] of await wiringFileValues().catch(() => [])) addValue(values, name, value);
  const helper = await helperToken().catch(() => null);
  if (helper) addValue(values, SOURCE_TOKEN_LABEL.vault, helper);
  // The sources' credentials, read from the vault they are kept in as the wiring's references
  // are (no sign-in to a source): one that was rotated is masked before it is next used.
  const { vault, infisical } = await readSources().catch(() => ({} as Sources));
  for (const reference of [vault?.token, vault?.secretId, infisical?.clientSecret]) {
    try {
      const ref = reference ? parseRef(reference) : null;
      const value = ref && refStore(ref) ? await heldValue(ref) : null;
      if (ref && value) addValue(values, ref.item, value);
    } catch {}
  }
  return values;
}

// The on-disk index (for out-of-process hooks) covers only wired secrets and
// the session tokens, so it never fingerprints the user's personal passwords.
export function indexValues(wired: Record<string, string> = {}): Record<string, string> {
  // Without a prototype: a label is whatever an item is called, `__proto__` included.
  const values: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(wired)) addValue(values, name, value);
  const session = process.env.BW_SESSION?.trim();
  if (session) addValue(values, "BW_SESSION", session);
  if (localOpen) addValue(values, "LOCAL_VAULT_KEY", localOpen.key.toString("hex"));
  if (localSessionSecret) addValue(values, "LOCAL_VAULT_SESSION", localSessionSecret);
  const passphrase = process.env[PASSPHRASE_ENV];
  if (passphrase) addValue(values, PASSPHRASE_ENV, passphrase);
  // The newest under the label itself, the ones before it as `label (2)`, …
  for (const [name, held] of sourceSecrets) for (const value of [...held].reverse()) addValue(values, name, value);
  return values;
}

// Merges into the existing index so values added by one command (for example
// an env file passed to `run`) stay covered for later hook invocations. Every
// unlock brings a new session token, so only the newest few of those are kept
// (entries are newest first).
const SESSION_INDEX_NAMES = new Set(["BW_SESSION", "LOCAL_VAULT_KEY", "LOCAL_VAULT_SESSION", "VAULT_SOURCE_TOKEN", "INFISICAL_SOURCE_TOKEN"]);
export async function writeRedactIndex(values: Record<string, string>): Promise<RedactIndex> {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  // Read, merge and write as one step, so two commands at once each keep the other's entries.
  return updateFile(REDACT_INDEX_FILE, (_target, write) => mergeRedactIndex(values, write));
}

async function mergeRedactIndex(values: Record<string, string>, write: (content: string) => Promise<void>): Promise<RedactIndex> {
  const previous = await readRedactIndex();
  const index = buildRedactIndex(values, previous ?? undefined);
  const kept = new Map<string, number>();
  index.entries = index.entries.filter(({ name }) => {
    // `NAME (2)` is an earlier value of NAME.
    const base = name.replace(/ \(\d+\)$/, "");
    if (!SESSION_INDEX_NAMES.has(base)) return true;
    kept.set(base, (kept.get(base) ?? 0) + 1);
    return kept.get(base)! <= 4;
  });
  // Nothing new (the usual case for `get` and `api-key`): the file is left alone.
  if (previous && previous.entries.length === index.entries.length && index.entries.every((entry) => previous.entries.some((old) => old.mac === entry.mac))) return previous;
  await write(`${JSON.stringify(index)}\n`);
  return index;
}

// Re-index after the wired set changes so hooks mask a new value right away.
export async function refreshRedactIndex(): Promise<void> {
  const env = await resolveEntries(await authEnvEntries());
  await writeRedactIndex(await indexedValues(env.secrets));
}

export async function readRedactIndex(): Promise<RedactIndex | null> {
  try {
    const parsed = JSON.parse(await readFile(REDACT_INDEX_FILE, "utf8")) as RedactIndex;
    return parsed?.v === 1 && Array.isArray(parsed.entries) ? parsed : null;
  } catch { return null; }
}

function mapItemError(error: unknown, name: string): Error {
  const text = error instanceof Error ? error.message : String(error);
  if (text.includes("More than one result was found")) return new Error(`Ambiguous vault item name: ${name}`);
  if (text.includes("Not found.")) return new Error(`Vault item not found: ${name}`);
  return error instanceof Error ? error : new Error(text);
}

export async function findItems(search: string, backend?: BackendName): Promise<Array<{ id: string; name: string }>> {
  if ((backend ?? await defaultBackend()) === "local") {
    const needle = search.toLowerCase();
    return ((await openLocal())?.data.items ?? []).filter((item) => item.name.toLowerCase().includes(needle)).map(({ id, name }) => ({ id, name }));
  }
  const parsed = await bwJson(["list", "items", "--search", search]);
  if (!Array.isArray(parsed)) return [];
  return parsed.map((item) => {
    const value = item as { id?: unknown; name?: unknown };
    return { id: String(value.id ?? ""), name: String(value.name ?? "") };
  }).filter((item) => item.id && item.name);
}

export async function getSecret(itemName: string, backend?: BackendName): Promise<string> {
  if ((backend ?? await defaultBackend()) === "local") {
    const item = findLocalItem((await openLocal())?.data ?? { items: [] }, itemName);
    if (!item) throw new Error(`Vault item not found: ${itemName}`);
    return item.value;
  }
  try { return await bw(["get", "password", itemName]); } catch (error) { throw mapItemError(error, itemName); }
}

// An agent can start add/rotate, so a dialog could be used to phish a vault's own password into
// an item it can then read. Whichever vault the item goes to, the bw master password and the
// local vault's passphrase are both refused outright.
async function refuseVaultPasswords(secret: string): Promise<void> {
  if (!secret) return;
  const refused = new Error("Refusing to store the vault master password as a secret");
  // A vault that is there but cannot be asked is no leave to store the value: nothing is stored.
  const unchecked = (what: string) => new Error(`Could not check this value against ${what}, so it was not stored; try again`);
  const own = await usesBw() || OWN_BW_LOGIN || [SESSION_FILE, MASTER_PASSWORD_FILE, MASTER_VERIFIER_FILE].some((path) => existsSync(path)) || await keychainHas(KEYCHAIN_MASTER_SERVICE);
  // A bw login on this machine that keyshroud has not used (the local vault was chosen) is tried as well.
  const shared = own ? true : await sharedBwLoggedIn();
  if (shared === null) throw unchecked("the master password of the bw vault (bw's data cannot be read)");
  if (shared) {
    // The stored value and the verifier only short-cut a match: an agent can replace either.
    if (own && (secret === await readMasterPassword() || await matchesMasterVerifier(secret))) throw refused;
    const answer = await unlocksVault(secret, own);
    if (answer === "yes") throw refused;
    if (answer === "unknown") throw unchecked("the master password of the bw vault (bw did not answer)");
  }
  // Tried against the vault file itself (or the vault about to be created), open or not.
  const file = (await readVaultFile().catch(() => { throw unchecked(`the passphrase of the local vault (${shownPath(VAULT_FILE)} cannot be read)`); }))?.file;
  let opens = false;
  if (file?.key.type === "passphrase") { try { opens = openVault(file, await derivePassphraseKey(secret, file.key)) !== null; } catch {} }
  else if (!file && localPending?.header.key.type === "passphrase") opens = timingSafeEqual(await derivePassphraseKey(secret, localPending.header.key), localPending.key);
  if (opens) throw new Error("Refusing to store the passphrase of the local vault as a secret");
}

// `created`: the notice to show when this item created the local vault.
export async function createSecretItem(opts: { itemName: string; secret: string; envName?: string; notes?: string; backend?: BackendName }): Promise<{ id: string; created?: string }> {
  const problem = itemNameProblem(opts.itemName);
  if (problem) throw new Error(`Vault item name ${problem}`);
  if ((opts.backend ?? await defaultBackend()) === "local") return createLocalItem(opts);
  await refuseVaultPasswords(opts.secret);
  const existing = await findItems(opts.itemName, "bw");
  if (existing.some((item) => item.name.toLowerCase() === opts.itemName.toLowerCase())) throw new Error(`Vault item already exists: ${opts.itemName}`);
  const item: Record<string, unknown> = {
    type: 1, name: opts.itemName, notes: opts.notes ?? null, favorite: false, reprompt: 0,
    login: { uris: [], username: "agent", password: opts.secret, totp: null },
  };
  if (opts.envName) item.fields = [{ type: 0, name: "env", value: opts.envName }];
  const output = await bw(["create", "item"], { input: Buffer.from(JSON.stringify(item), "utf8").toString("base64"), secrets: [opts.secret] });
  let created: { id?: unknown };
  try { created = JSON.parse(output) as { id?: unknown }; } catch { throw new Error("Vaultwarden create returned invalid JSON"); }
  if (!created.id) throw new Error("Vaultwarden create returned no item id");
  await bw(["sync", "--quiet"]); invalidateSecretCache();
  return { id: String(created.id) };
}

export async function rotateSecretItem(opts: { itemName: string; secret: string; backend?: BackendName }): Promise<{ id: string }> {
  if ((opts.backend ?? await defaultBackend()) === "local") return rotateLocalItem(opts);
  await refuseVaultPasswords(opts.secret);
  let parsed: Record<string, unknown>;
  try { parsed = await bwJson(["get", "item", opts.itemName]) as Record<string, unknown>; } catch (error) { throw mapItemError(error, opts.itemName); }
  const login = parsed.login && typeof parsed.login === "object" ? parsed.login as Record<string, unknown> : {};
  parsed.login = { ...login, password: opts.secret };
  const id = String(parsed.id ?? "");
  if (!id) throw new Error(`Vault item not found: ${opts.itemName}`);
  await bw(["edit", "item", id], { input: Buffer.from(JSON.stringify(parsed), "utf8").toString("base64"), secrets: [opts.secret] });
  await bw(["sync", "--quiet"]); invalidateSecretCache();
  return { id };
}

export async function deleteItem(id: string, permanent = false, backend?: BackendName): Promise<void> {
  if ((backend ?? await defaultBackend()) === "local") {
    if (!(await readVaultFile())) throw new Error(`Vault item not found: ${id}`);
    await updateLocal((data) => {
      const index = data.items.findIndex((item) => item.id === id);
      if (index < 0) throw new Error(`Vault item not found: ${id}`);
      data.items.splice(index, 1);
    });
    return;
  }
  await bw(["delete", "item", id, ...(permanent ? ["--permanent"] : [])]);
  await bw(["sync", "--quiet"]); invalidateSecretCache();
}

export async function readSecretFromInput(opts: { prompt: string; stdin: boolean }): Promise<string> {
  if (opts.stdin) {
    let input = "";
    for await (const chunk of process.stdin) input += String(chunk);
    input = input.replace(/\r?\n$/, "");
    if (!input) throw new Error("Empty secret");
    return input;
  }
  if (!process.stdin.isTTY) throw new Error("No terminal to prompt on; pipe the value with --stdin");
  const value = await readMasked(opts.prompt);
  if (!value) throw new Error("Empty secret");
  return value;
}

// Native hidden-input dialog for callers without a terminal (agent shells, MCP).
// An agent can open it, so the wording is fixed, says who asked, and warns
// against the master password; names are validated and passed as data (argv),
// never as script. One dialog at a time, with a pause after a cancel. Resolves
// null when no dialog can be shown (SSH, headless Linux, missing tools).
const DIALOG_LOCK = join(CONFIG_DIR, "dialog.lock");
const DIALOG_COOLDOWN_MS = 30_000;
const DIALOG_TIMEOUT_MS = 300_000;
const DIALOG_BUSY = "Another keyshroud dialog is already open";
// `dialog off` writes "off" here: nothing is asked in a window then, only in a terminal.
export const DIALOG_FILE = join(CONFIG_DIR, "dialog");
const DIALOG_ICON = fileURLToPath(new URL(`../src/${BRAND.bin}.${process.platform === "win32" ? "ico" : "icns"}`, import.meta.url));

// on: a window on the desktop. terminal: a terminal window that runs the command itself. off: neither.
export type DialogMode = "on" | "off" | "terminal";
export async function dialogMode(): Promise<DialogMode> {
  const value = setting("DIALOG") ?? (await readFile(DIALOG_FILE, "utf8").catch(() => "")).trim();
  return value === "off" || value === "terminal" ? value : "on";
}
export async function dialogsOff(): Promise<boolean> { return (await dialogMode()) === "off"; }
export async function setDialogs(mode: DialogMode): Promise<void> {
  if (mode === "on") await rm(DIALOG_FILE, { force: true });
  else await writePrivateFile(DIALOG_FILE, `${mode}\n`);
}

// What an agent sets for the commands it runs: the name a dialog gives for who asked.
const AGENT_MARKERS: Array<[string, string]> = [
  ["CLAUDECODE", "Claude Code"], ["GEMINI_CLI", "Gemini CLI"], ["CLINE_ACTIVE", "Cline"], ["OPENCODE", "OpenCode"],
  ["ANTIGRAVITY_AGENT", "Antigravity"], ["DSH_SESSION_ID", "DeepSeek Harness"],
];
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "env", "sudo", "login"]);
// One line of a dialog: no control characters (a folder's name could draw lines of its own), and not long.
function oneLine(text: string, max = 100): string {
  const plain = text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "?");
  return plain.length > max ? `…${plain.slice(1 - max)}` : plain;
}
// "Claude Code, in ~/project": the agent by its marker, else the first program above the shells
// that started this one (macOS, Linux), and the folder it was started in.
async function askedFrom(): Promise<string> {
  let who = AGENT_MARKERS.find(([name]) => process.env[name])?.[1];
  if (!who && process.platform !== "win32") {
    let pid = process.ppid;
    for (let i = 0; i < 6 && pid > 1 && !who; i++) {
      const row = await runFile("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { timeout: 2000, maxBuffer: 64 * 1024 }).then((r) => r.stdout.trim(), () => "");
      const match = /^(\d+)\s+(.+)$/.exec(row);
      if (!match) break;
      const name = basename(match[2]).replace(/^-/, "");
      if (!SHELLS.has(name)) who = name;
      pid = Number(match[1]);
    }
  }
  const home = homedir();
  const cwd = process.cwd();
  const where = cwd === home ? "~" : cwd.startsWith(home + sep) ? `~${cwd.slice(home.length)}` : cwd;
  return oneLine(`${who ?? "a program"}, in ${where}`);
}
// `dialog terminal`: what would be asked in a window is asked in a terminal window instead, by the
// command itself. That window runs `argv` (add, rotate, unlock, source add) as the person would
// have typed it; the value is entered there and never passes through this process, which only
// waits for how it ended and what it printed (names, no values). null: no terminal window can
// be opened here, or the mode is another. A window that is closed counts as a cancel.
const SELF_CLI = STANDALONE ? process.execPath : fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? (process.features.typescript ? "./cli.ts" : "../dist/cli.js") : "./cli.js", import.meta.url));
// This CLI as a program and its arguments.
export function selfCommand(args: string[]): [string, string[]] {
  return [process.execPath, STANDALONE ? args : [...process.execArgv, SELF_CLI, ...args]];
}
const ASKED_IN_TERMINAL = "The session was opened in a terminal window";
export const TERMINAL_COMMANDS = ["add", "rotate", "unlock", "source"];

function terminalOpeners(script: string): Array<[string, string[]]> {
  if (process.platform === "darwin") return [["open", [script]]];
  if (process.platform === "win32") return /["%^&]/.test(script) ? [] : [[join(SYSTEM32, "cmd.exe"), ["/d", "/s", "/c", `"start "${BRAND.name}" "${script}""`]]];
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return [];
  const run = ["sh", script];
  return [
    ...(process.env.TERMINAL ? [[process.env.TERMINAL, ["-e", ...run]] as [string, string[]]] : []),
    ["x-terminal-emulator", ["-e", ...run]], ["gnome-terminal", ["--", ...run]], ["konsole", ["-e", ...run]],
    ["xfce4-terminal", ["-x", ...run]], ["kitty", run], ["alacritty", ["-e", ...run]], ["xterm", ["-e", ...run]],
  ];
}

// A terminal where the person already is: a popup of the tmux session the command runs in, a tab of
// Orca. Unlike a window on the desktop, these reach someone who works on this machine from another one.
function sessionOpeners(script: string): Array<[string, string[]]> {
  if (process.platform === "win32") return [];
  const quoted = `'${script.replaceAll("'", "'\\''")}'`;
  return [
    // tmux before 3.2 has no popup: a pane then, unless the popup already ran the request.
    ...(process.env.TMUX ? [["sh", ["-c", 'tmux display-popup -E -w 90% -h 60% sh "$1" 2>/dev/null || { [ -e "${1%.command}.json" ] && tmux split-window sh "$1"; }', "sh", script]] as [string, string[]]] : []),
    ...(process.env.ORCA_TERMINAL_HANDLE ? [[process.env.ORCA_CLI_COMMAND || "orca", ["terminal", "create", "--title", BRAND.name, "--focus", "--command", ` sh ${quoted}; exit`]] as [string, string[]]] : []),
  ];
}
// A window on this machine's desktop is seen by nobody: an SSH session, or Linux without a display.
function awayFromDesktop(): boolean {
  return Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY) || (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
}

// `dialog terminal` asks in a terminal: the session's own (tmux, Orca) or a window on the desktop.
// Without it the session's own terminal is still used where a dialog would not be seen: over SSH,
// without a display, and in Orca, whose tabs are often watched from another machine.
export async function runInTerminal(argv: string[]): Promise<{ code: number; output: string } | null> {
  const mode = await dialogMode();
  if (mode === "off") return null;
  const base = join(CONFIG_DIR, `terminal-${randomBytes(8).toString("hex")}`);
  const script = `${base}.${process.platform === "win32" ? "cmd" : "command"}`;
  const ssh = Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
  const openers = mode === "terminal" ? [...sessionOpeners(script), ...(ssh ? [] : terminalOpeners(script))]
    : awayFromDesktop() || process.env.ORCA_TERMINAL_HANDLE ? sessionOpeners(script) : [];
  if (!openers.length || !existsSync(SELF_CLI)) return null;
  const quote = (text: string) => process.platform === "win32" ? `"${text}"` : `'${text.replaceAll("'", "'\\''")}'`;
  const words = selfCommand(["_terminal", `${base}.json`]).flat();
  // cmd.exe has no quoting that holds for these.
  if (process.platform === "win32" && words.some((word) => /["%^&\r\n]/.test(word))) return null;
  const line = words.map(quote).join(" ");
  // cmd.exe reads a script in the console's code page, where a user name such as "Đình" is not what was
  // written: the script is ASCII, and the paths come from the environment and from its own name.
  const self = words.slice(0, -2).map(quote).join(" ");
  const clean = () => Promise.all(["json", "command", "cmd", "pid", "out", "code"].map((ext) => rm(`${base}.${ext}`, { force: true })));
  return withDialogLock(async () => {
    try {
      // Settings of this process that a window started by the desktop would not have.
      const env = Object.fromEntries(["CONFIG_DIR", "BACKEND", "VAULT_KEY"].flatMap((name) => { const value = setting(name); return value ? [[`${P}_${name}`, value]] : []; }));
      await writePrivateFile(`${base}.json`, JSON.stringify({ argv, from: await askedFrom(), cwd: process.cwd(), env }));
      await writePrivateFile(script, process.platform === "win32" ? `@echo off\r\n%${P}_SELF% _terminal "%~dpn0.json"\r\npause\r\n` : `#!/bin/sh\nexec ${line}\n`);
      if (process.platform !== "win32") await chmod(script, 0o700);
      let opened = false;
      // The opener ended with an error before anything ran: nothing was shown.
      let refused = false;
      for (const [command, args] of openers) {
        const started = await new Promise<boolean>((resolve) => {
          const child = spawn(command, args, { detached: true, stdio: "ignore", env: childEnv(process.platform === "win32" ? { [`${P}_SELF`]: self } : {}), windowsVerbatimArguments: true });
          child.once("error", () => resolve(false));
          child.once("exit", (status) => { if (status) refused = true; });
          child.once("spawn", () => { child.unref(); resolve(true); });
        });
        if (started) { opened = true; break; }
      }
      if (!opened) return null;
      const deadline = Date.now() + DIALOG_TIMEOUT_MS;
      const began = Date.now();
      let goneAt = 0;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        const code = await readFile(`${base}.code`, "utf8").then((text) => Number(text.trim()), () => null);
        if (code !== null && Number.isInteger(code)) return { code, output: await readFile(`${base}.out`, "utf8").catch(() => "") };
        const pid = await readFile(`${base}.pid`, "utf8").then((text) => Number(text.trim()), () => 0);
        // No window came up at all: as where none can be opened.
        if (!pid && (Date.now() - began > 20_000 || (refused && existsSync(`${base}.json`)))) return null;
        let alive = !pid; if (pid) try { process.kill(pid, 0); alive = true; } catch {}
        if (alive) goneAt = 0; else if (!goneAt) goneAt = Date.now();
        if ((goneAt && Date.now() - goneAt > 1500) || Date.now() > deadline) throw new Error("Cancelled");
      }
    } finally { await clean(); }
  });
}

// The way that needs no trust in a window: the same thing, started by the person in a terminal.
function ownTerminal(command: string): string[] {
  return ["", "Not sure about this window? Press Cancel and run this in a terminal yourself:", command];
}

// macOS asks the person at the Mac with Touch ID (or the Mac's password). The
// reason reaches the script as data (argv). One prompt at a time, as dialogs.
const TOUCH_ID_SCRIPT = [
  "function run(argv) {",
  "  ObjC.import('LocalAuthentication');",
  "  let result = null;",
  "  $.LAContext.alloc.init.evaluatePolicyLocalizedReasonReply(2, argv[0], (ok) => { result = ok ? 'ok' : 'denied'; });",
  `  const until = Date.now() + ${DIALOG_TIMEOUT_MS};`,
  "  while (result === null && Date.now() < until) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.2));",
  "  return result ?? 'timeout';",
  "}",
].join("\n");

export async function approveWithTouchId(reason: string): Promise<void> {
  if (process.platform !== "darwin" || process.env.SSH_CONNECTION || process.env.SSH_TTY) throw new Error("Cancelled");
  await withDialogLock(async () => {
    const result = await runFile("osascript", ["-l", "JavaScript", "-e", TOUCH_ID_SCRIPT, "--", reason], { timeout: DIALOG_TIMEOUT_MS + 10_000, maxBuffer: 1024 * 1024 }).catch(() => null);
    if (result?.stdout.trim() !== "ok") throw new Error("Cancelled");
  });
}

// command: what the person can run in a terminal instead (shown in the dialog).
export async function readSecretFromDialog(opts: { itemName: string; envName?: string; command?: string }): Promise<string | null> {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY || await dialogsOff()) return null;
  const problem = itemNameProblem(opts.itemName);
  if (problem) throw new Error(`Vault item name ${problem}`);
  if (opts.envName !== undefined && !ENV_NAME_RE.test(opts.envName)) throw new Error("Variable names must be UPPER_SNAKE_CASE");
  const text = [
    opts.envName ? "A program on this computer, usually an AI agent, asked to store a NEW secret." : "A program on this computer, usually an AI agent, asked to REPLACE the value of a secret.",
    "",
    ...(opts.envName ? [`Variable: ${opts.envName}`] : []),
    `Vault item: ${opts.itemName}`,
    `Asked from: ${await askedFrom()}`,
    "",
    "This is not a login prompt. Never enter your vault master password or this computer's password here.",
    ...(opts.command && opts.command === oneLine(opts.command, 300) ? ownTerminal(opts.command) : []),
  ].join("\n");
  return nativePasswordDialog(text, "Save");
}

async function nativePasswordDialog(text: string, button: "Save" | "Unlock"): Promise<string | null> {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY || await dialogsOff()) return null;
  const icon = existsSync(DIALOG_ICON) ? DIALOG_ICON : "";
  const candidates: Array<[string, string[]]> = process.platform === "darwin"
    ? [["osascript", ["-e", "on run argv", "-e", 'activate', "-e",
        `text returned of (display dialog (item 1 of argv) default answer "" with hidden answer with title "keyshroud" buttons {"Cancel", "${button}"} default button "${button}" cancel button "Cancel" with icon ${icon ? "(POSIX file (item 2 of argv))" : "note"})`,
        "-e", "end run", "--", text, icon]]]
    : process.platform === "win32"
    ? [[POWERSHELL, ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(windowsDialogScript(button), "utf16le").toString("base64")]]]
    : process.env.DISPLAY || process.env.WAYLAND_DISPLAY
      ? [["zenity", ["--entry", "--hide-text", "--no-markup", "--title=keyshroud", `--text=${text}`]], ["kdialog", ["--title", "keyshroud", "--password", text.replace(/[<>]/g, "")]]]
      : [];
  if (!candidates.length) return null;
  return withDialogLock(async () => {
    for (const [command, args] of candidates) {
      const result = await new Promise<{ code: number | string | null; stdout: string; stderr: string }>((resolve) => {
        // Windows: the text reaches the dialog script as data, through the environment.
        execFile(command, args, { timeout: DIALOG_TIMEOUT_MS, env: childEnv({ [`${P}_DIALOG_TEXT`]: text, [`${P}_DIALOG_ICON`]: icon }) }, (error, stdout, stderr) => resolve({ code: error ? ((error as NodeJS.ErrnoException).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
      });
      if (result.code === "ENOENT") continue;
      if (result.code === 0) return result.stdout.replace(/\r?\n$/, "");
      // powershell exits 2 on Cancel; other failures (no desktop session) mean no dialog.
      if (command === POWERSHELL ? result.code === 2 : command !== "osascript" || /-128/.test(result.stderr)) throw new Error("Cancelled");
      return null;
    }
    return null;
  });
}

// A small Windows Forms password dialog. The value goes to stdout as UTF-8.
function windowsDialogScript(button: "Save" | "Unlock"): string {
  return [
    loadAssembly("System.Windows.Forms", "b77a5c561934e089"),
    loadAssembly("System.Drawing", "b03f5f7f11d50a3a"),
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "[Windows.Forms.Application]::EnableVisualStyles()",
    "$f = [Windows.Forms.Form]::new()",
    "$f.Text = 'keyshroud'; $f.TopMost = $true; $f.FormBorderStyle = 'FixedDialog'; $f.MaximizeBox = $false; $f.MinimizeBox = $false",
    `if ($env:${P}_DIALOG_ICON) { try { $f.Icon = [Drawing.Icon]::new($env:${P}_DIALOG_ICON) } catch {} }`,
    "$f.StartPosition = 'CenterScreen'; $f.AutoSize = $true; $f.AutoSizeMode = 'GrowAndShrink'; $f.Padding = [Windows.Forms.Padding]::new(12)",
    "$p = [Windows.Forms.FlowLayoutPanel]::new(); $p.FlowDirection = 'TopDown'; $p.AutoSize = $true",
    `$l = [Windows.Forms.Label]::new(); $l.Text = $env:${P}_DIALOG_TEXT; $l.AutoSize = $true; $l.MaximumSize = [Drawing.Size]::new(440, 0)`,
    "$t = [Windows.Forms.TextBox]::new(); $t.UseSystemPasswordChar = $true; $t.Width = 440",
    "$r = [Windows.Forms.FlowLayoutPanel]::new(); $r.AutoSize = $true",
    `$ok = [Windows.Forms.Button]::new(); $ok.Text = '${button}'; $ok.DialogResult = 'OK'`,
    "$no = [Windows.Forms.Button]::new(); $no.Text = 'Cancel'; $no.DialogResult = 'Cancel'",
    "$r.Controls.AddRange(@($ok, $no)); $p.Controls.AddRange(@($l, $t, $r)); $f.Controls.Add($p)",
    "$f.AcceptButton = $ok; $f.CancelButton = $no",
    "$f.Add_Shown({ $f.Activate(); $t.Focus() })",
    "if ($f.ShowDialog() -ne 'OK') { exit 2 }",
    "[Console]::Out.Write($t.Text)",
  ].join("\n");
}

async function withDialogLock<T>(fn: () => Promise<T>): Promise<T> {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const raw = await readFile(DIALOG_LOCK, "utf8").catch(() => null);
  let held = raw ?? "";
  // Empty: another process has just created it and not yet written its time. It is live, not stale.
  if (raw !== null && !held.trim()) held = await stat(DIALOG_LOCK).then((s) => `open:${Math.floor(s.mtimeMs)}`, () => "");
  const [kind, at] = held.trim().split(":");
  const age = Date.now() - Number(at);
  const live = (kind === "open" || kind === "cancelled") && age >= 0 && age < (kind === "cancelled" ? DIALOG_COOLDOWN_MS : DIALOG_TIMEOUT_MS + 30_000);
  // Remove only the stale lock read above. One that was missing then, or has changed since, is another
  // process's that it has just taken; removing it would open a second dialog.
  if (raw !== null && !live && (await readFile(DIALOG_LOCK, "utf8").catch(() => null)) === raw) await rm(DIALOG_LOCK, { force: true });
  try { await writeFile(DIALOG_LOCK, `open:${Date.now()}\n`, { flag: "wx", mode: 0o600 }); }
  catch { throw new Error(kind === "cancelled" ? "The last dialog was cancelled; wait 30 seconds before asking again" : DIALOG_BUSY); }
  try {
    const value = await fn();
    await rm(DIALOG_LOCK, { force: true });
    return value;
  } catch (error) {
    if (error instanceof Error && error.message === "Cancelled") await writeFile(DIALOG_LOCK, `cancelled:${Date.now()}\n`, { mode: 0o600 });
    else await rm(DIALOG_LOCK, { force: true });
    throw error;
  }
}

// Raw-mode prompt that echoes one "*" per character (capped, then a count), so
// the user sees typing and pastes land without the value ever reaching the screen.
function readMasked(prompt: string): Promise<string> {
  const stdin = process.stdin;
  const chars: string[] = [];
  const draw = () => {
    const shown = "*".repeat(Math.min(chars.length, 24)) + (chars.length > 24 ? ` (${chars.length} chars)` : "");
    process.stderr.write(`\r\x1b[2K${prompt}${shown}`);
  };
  return new Promise((resolve, reject) => {
    // After Enter, keep reading briefly: the rest of a multi-line paste must be
    // consumed here (or it would reach the parent shell) and is then refused.
    let ending: ReturnType<typeof setTimeout> | undefined;
    let multiline = false;
    const settle = () => {
      clearTimeout(ending);
      ending = setTimeout(() => finish(multiline ? new Error("Multi-line values are not supported in the prompt; pipe them with --stdin") : undefined), 100);
    };
    const finish = (error?: Error) => {
      clearTimeout(ending);
      stdin.off("data", onData); stdin.setRawMode(false); stdin.pause();
      process.stderr.write("\n");
      if (error) reject(error); else resolve(chars.join(""));
    };
    const onData = (chunk: string) => {
      if (ending) { if (/[^\r\n]/.test(chunk)) multiline = true; return settle(); }
      const clean = [...chunk.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b./g, "")];
      for (const [index, ch] of clean.entries()) {
        if (ch === "\r" || ch === "\n") { if (/[^\r\n]/.test(clean.slice(index + 1).join(""))) multiline = true; return settle(); }
        if (ch === "\x03") return finish(new Error("Cancelled"));
        if (ch === "\x04") return chars.length ? finish() : finish(new Error("Cancelled"));
        if (ch === "\x7f" || ch === "\b") chars.pop();
        else if (ch === "\x15") chars.length = 0;
        else if (ch >= " ") chars.push(ch);
      }
      draw();
    };
    stdin.setRawMode(true); stdin.setEncoding("utf8"); stdin.resume(); stdin.on("data", onData);
    draw();
  });
}

// ---------------------------------------------------------------------------
// The local vault: the default backend on a machine keyshroud has not used
// with bw. Its key lives in the macOS keychain, the Linux Secret Service or
// Windows DPAPI, so it opens without asking; where none of them works, the key
// is derived from a passphrase. On a Mac it can instead be wrapped to a key in
// the Secure Enclave, so it opens only after Touch ID. A passphrase or Touch ID
// vault stays open for a session (30 minutes) after the person approves.

export type BackendName = "bw" | "local";
export interface BackendChoice { backend: BackendName; reason: string }

let backendChoice: Promise<BackendChoice> | null = null;
// Set once this process opens bw or resolves a bw reference.
let bwInUse = false;

export async function defaultBackend(): Promise<BackendName> { return (await backendInfo()).backend; }

// Where unqualified item names go, never asking bw itself: a machine set up
// by 0.7 (any trace of it) stays on bw; a new one gets the local vault, and
// that choice is written down so later traces (an index, an audit log) cannot
// flip it. A 0.7 setup that left no trace at all looks like a new machine.
export function backendInfo(): Promise<BackendChoice> { return backendChoice ??= detectBackend(); }

async function detectBackend(): Promise<BackendChoice> {
  const forced = setting("BACKEND");
  if (forced === "bw" || forced === "local") return { backend: forced, reason: `${P}_BACKEND` };
  const written = await readFile(BACKEND_FILE, "utf8").then((text) => text.trim(), () => "");
  if (written === "bw" || written === "local") return { backend: written, reason: `${BACKEND_FILE} says ${written}` };
  // Written down, so a signal that comes and goes (BW_SESSION, the session file) cannot flip it later.
  const choose = async (backend: BackendName, reason: string): Promise<BackendChoice> => {
    await writePrivateFile(BACKEND_FILE, `${backend}\n`).catch(() => {});
    return { backend, reason };
  };
  if (existsSync(join(OWN_BW_DIR, "data.json"))) return choose("bw", `${BRAND.name}'s own bw login`);
  if (existsSync(VAULT_FILE)) return choose("local", "the local vault exists");
  const traces = [SESSION_FILE, MASTER_PASSWORD_FILE, MASTER_VERIFIER_FILE, ACCOUNT_FILE, AUDIT_FILE, REDACT_INDEX_FILE].filter((path) => existsSync(path));
  if (traces.length) return choose("bw", `${BRAND.name} 0.7 files (${traces.map((path) => path.slice(CONFIG_DIR.length + 1)).join(", ")})`);
  if (process.env.BW_SESSION?.trim()) return choose("bw", "BW_SESSION is set");
  for (const path of wiringFiles()) {
    for (const entry of Object.values(await readAuthEntries(path))) if (isBwSource(authEntryRaw(entry) ?? "")) return choose("bw", `bw references in ${path}`);
  }
  if (await sharedBwLoggedIn()) return choose("bw", "bw is logged in");
  for (const service of [KEYCHAIN_MASTER_SERVICE, KEYCHAIN_CLIENT_ID_SERVICE]) if (await keychainHas(service)) return choose("bw", `the keychain entry ${service}`);
  return choose("local", "no bw setup found");
}

// bw's default login (the one 0.7 used before `setup`), read without spawning bw.
// null: bw's data is there but cannot be read, so whether somebody is logged in is not known.
async function sharedBwLoggedIn(): Promise<boolean | null> {
  const configured = process.env.BITWARDENCLI_APPDATA_DIR;
  const dir = configured ? configured
    : process.platform === "darwin" ? join(homedir(), "Library", "Application Support", "Bitwarden CLI")
    : process.platform === "win32" ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Bitwarden CLI")
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "Bitwarden CLI");
  let text: string;
  try { text = await readFile(join(dir, "data.json"), "utf8"); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null; }
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    return typeof data.global_account_activeAccountId === "string" || typeof data.activeUserId === "string";
  } catch { return null; }
}

// A path as people read it: ~ for the home directory (not on Windows, where cmd has no ~).
export function shownPath(path: string): string {
  const home = homedir();
  if (process.platform === "win32" || !home || !path.startsWith(`${home}/`)) return path;
  return `~${path.slice(home.length)}`;
}

// `setup`: new items go to the agent account from now on.
export async function rememberBackend(backend: BackendName): Promise<void> {
  await writePrivateFile(BACKEND_FILE, `${backend}\n`);
  backendChoice = Promise.resolve({ backend, reason: `${BACKEND_FILE} says ${backend}` });
}

// bw:// references and `!bw …` / `!…/bw-get …` commands.
function isBwSource(raw: string): boolean {
  const value = raw.trim();
  return value.startsWith("bw://") || /^!\s*(?:\S*[\\/])?bw(?:-get|\.cmd|\.exe)?(?:\s|$)/i.test(value);
}

// Whether an entry exists, without reading it: a macOS entry stored with
// `setup --confirm-unlock` would ask first.
async function keychainHas(service: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  if (process.platform !== "darwin") return (await readKeychain(service)) !== null;
  const user = process.env.USER || process.env.LOGNAME || "";
  return runFile("security", ["find-generic-password", "-a", user, "-s", service], { timeout: 10000, maxBuffer: 1024 * 1024 }).then(() => true, () => false);
}

async function usesBw(): Promise<boolean> {
  return bwInUse || Boolean(process.env.BW_SESSION?.trim()) || (await defaultBackend()) === "bw";
}

// `keyshroud://Name` (or `local://Name`) or `bw://Name` picks the backend; a plain name uses the default one.
export async function parseItemArg(arg: string): Promise<{ backend: BackendName; name: string }> {
  if (isSourceRef(arg)) throw new Error(`${arg} is a secret in another system: ${BRAND.name} reads it (${BRAND.bin} wire --env NAME --item '${arg}') and never stores or changes it there`);
  for (const [prefix, backend] of [[`${BRAND.refScheme}://`, "local"], ["local://", "local"], ["bw://", "bw"]] as const) {
    if (!arg.startsWith(prefix)) continue;
    const ref = parseRef(arg);
    if (!ref || ref.field !== "password") throw new Error(`An item is a name, or ${prefix}NAME`);
    return { backend, name: ref.item };
  }
  return { backend: await defaultBackend(), name: arg };
}

interface LocalVault { file: VaultFile; key: Buffer; data: VaultData; stamp: string }
let localOpen: LocalVault | null = null;
// A vault prepared in memory: its file is written, and its key stored, with its first change.
let localPending: { header: VaultHeader; key: Buffer } | null = null;
let localSessionSecret: string | null = null;
let lastLocalError: string | null = null;

// A passphrase or Touch ID vault without a session, when nobody may be asked.
export class LocalLockedError extends Error {}
const LOCAL_LOCKED = `The local vault is locked: run \`${BRAND.bin} unlock\` in a terminal`;
const LOCAL_NEEDS_TERMINAL = `No local vault yet, and creating one here needs a passphrase: run \`${BRAND.bin} unlock\` in a terminal to create it`;
const LOCAL_LOCKED_TOUCH_ID = `The local vault is locked: it opens with Touch ID at the Mac when a command needs a secret (or run \`${BRAND.bin} unlock\` there)`;
const LOCAL_TOUCH_ID_NOT_HERE = `The local vault opens with Touch ID at the Mac, and nobody can be asked from here (SSH, a sandbox, a locked screen or no desktop session): run \`${BRAND.bin} unlock\` at the Mac; its session then serves every process`;
const LOCAL_NEEDS_TOUCH_ID = `No local vault yet, and creating one with Touch ID needs the person at the Mac: run \`${BRAND.bin} unlock\` there to create it`;
const NO_ENCLAVE = "A Touch ID vault needs a Mac with a Secure Enclave (Apple silicon or a T2 chip), and this machine has none";
const NO_TOOLS = "A Touch ID vault needs the Xcode Command Line Tools once: run `xcode-select --install`, then try again; nothing was changed";
const TOUCH_ID_SOURCE = fileURLToPath(new URL("../src/touchid.swift", import.meta.url)); // resolves from src/, dist/ and the pi extension
const TOUCH_ID_TIMEOUT_MS = 60_000;

// Key types whose vault opens for a session (after an approval), not silently.
export function keyHasSessions(type: VaultKeyType | null | undefined): boolean { return type === "passphrase" || type === "secure-enclave"; }

function localFileError(error: unknown): Error {
  if (error instanceof VaultVersionError) return new Error(`The local vault ${shownPath(VAULT_FILE)} was written by a newer ${BRAND.name}; update it (${UPDATE})`);
  if (error instanceof VaultFormatError) return new Error(`The local vault ${shownPath(VAULT_FILE)} failed its integrity check; nothing was changed`);
  return error instanceof Error ? error : new Error(String(error));
}

// The stamp is a digest of the text: a file given back its inode, size and mtime is still another file.
function vaultStamp(text: string): string { return createHash("sha256").update(text).digest("hex"); }
async function readVaultFile(): Promise<{ file: VaultFile; stamp: string } | null> {
  let text: string;
  try { text = await readFile(VAULT_FILE, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try { return { file: parseVaultFile(text), stamp: vaultStamp(text) }; } catch (error) { throw localFileError(error); }
}

// The key of an existing vault: from the keychain or DPAPI without asking; a
// passphrase or Touch ID vault from its session, else (opts.prompt) by asking.
async function localKey(file: VaultFile, opts: SessionOptions = {}): Promise<Buffer> {
  if (localOpen?.file.id === file.id && !keyHasSessions(file.key.type) && !keyHasSessions(localOpen.file.key.type)) return localOpen.key;
  const spec = file.key;
  if (spec.type === "keychain") {
    const hex = await readKeychain(spec.service);
    if (hex && /^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, "hex");
    if (await keychainLocked()) throw new Error(KEYRING_LOCKED);
    throw new Error(`The key of the local vault (keychain entry ${spec.service}) is missing, so ${shownPath(VAULT_FILE)} cannot be opened; move that file aside to start a new vault`);
  }
  if (spec.type === "dpapi") {
    const hex = await dpapi("unprotect", spec.blob, file.id);
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`Windows could not unprotect the key of the local vault ${shownPath(VAULT_FILE)} (DPAPI): it opens only for the Windows user who created it`);
    return Buffer.from(hex, "hex");
  }
  // Passphrase and Touch ID: from the session, else (opts.prompt) by asking once.
  if (!opts.unattended) { const key = await readLocalSession(file.id); if (key) return key; }
  if (!opts.prompt && !opts.unattended) throw new LocalLockedError(spec.type === "secure-enclave" ? LOCAL_LOCKED_TOUCH_ID : LOCAL_LOCKED);
  if (spec.type === "secure-enclave" && opts.unattended && !(process.stdin.isTTY && process.stderr.isTTY)) throw new Error("An unattended session needs a terminal: run this command in one");
  const span = opts.unattended ? "with no time limit" : `for ${Math.round(SESSION_TTL_MS / 60000)} minutes`;
  for (;;) {
    try {
      if (spec.type === "secure-enclave") return await enclaveKey(file, spec, `open the ${BRAND.name} vault ${span}`, {
        ready: async () => opts.unattended ? null : readLocalSession(file.id),
        keep: (key) => writeLocalSession(file.id, key, Boolean(opts.unattended)),
      });
      const key = await derivePassphraseKey(await askPassphrase(opts), spec);
      if (!openVault(file, key)) throw new Error("Wrong passphrase; nothing was unlocked");
      await writeLocalSession(file.id, key, Boolean(opts.unattended));
      return key;
    } catch (error) {
      if (opts.unattended || !(error instanceof Error && (error.message === DIALOG_BUSY || error.message === ASKED_IN_TERMINAL))) throw error;
      const waited = await waitForLocalSession(file.id);
      if (waited) return waited;
    }
  }
}

// Touch ID helper: built on first use from src/touchid.swift (see the header
// there), cached by source hash and arch. Never built or run by callers that
// cannot ask (hooks, status, doctor).
function touchIdTools(): Promise<"ok" | "no-mac" | "no-tools"> {
  return new Promise((resolve) => execFile("xcode-select", ["-p"], { timeout: 10_000, env: childEnv() }, (error) =>
    resolve(!error ? "ok" : (error as NodeJS.ErrnoException).code === "ENOENT" ? "no-mac" : "no-tools")));
}
async function touchIdHelperPath(): Promise<{ source: Buffer; helper: string }> {
  const source = await readFile(TOUCH_ID_SOURCE).catch(() => { throw new Error(`The Touch ID helper's source ${TOUCH_ID_SOURCE} is missing; reinstall ${BRAND.bin}`); });
  const dir = join(CONFIG_DIR, "touchid", `${createHash("sha256").update(source).digest("hex").slice(0, 16)}-${process.arch}`);
  return { source, helper: join(dir, `${BRAND.bin}-touchid`) };
}
// Built once per version of touchid.swift, from the exact bytes hashed. Called only inside
// withDialogLock (one builder at a time), and only on paths that may ask. Without the
// Command Line Tools xcrun would pop their installer, so it runs only after xcode-select -p.
async function touchIdHelper(): Promise<string> {
  const { source, helper } = await touchIdHelperPath();
  if (existsSync(helper)) return helper;
  const tools = await touchIdTools();
  if (tools !== "ok") throw new Error(tools === "no-mac" ? NO_ENCLAVE : NO_TOOLS);
  process.stderr.write(`${BRAND.name}: building the Touch ID helper (once per version; up to a minute)\n`);
  const parent = dirname(dirname(helper));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const tmp = await mkdtemp(join(parent, ".build-"));
  try {
    await writeFile(join(tmp, "touchid.swift"), source);
    await runFile("xcrun", ["swiftc", "-O", "-swift-version", "5", "-o", join(tmp, "helper"), join(tmp, "touchid.swift")], { timeout: 180_000, maxBuffer: 4 * 1024 * 1024, env: childEnv() })
      .catch((error: Error) => { throw new Error(`Could not build the Touch ID helper (${error.message.split("\n")[0].slice(0, 200)}); nothing was changed`); });
    await chmod(join(tmp, "helper"), 0o700);
    await mkdir(dirname(helper), { recursive: true, mode: 0o700 });
    await rename(join(tmp, "helper"), helper);
  } finally { await rm(tmp, { recursive: true, force: true }); }
  return helper;
}
// doctor: never builds.
export async function touchIdHelperState(): Promise<string> {
  const path = await touchIdHelperPath().then((p) => p.helper, () => "");
  if (path && existsSync(path)) return "built";
  const tools = await touchIdTools();
  return tools === "ok" ? "not built yet (built on first use)" : tools === "no-tools" ? "cannot be built: run xcode-select --install" : "needs a Mac with a Secure Enclave";
}

// The request goes on stdin, the answer comes on stdout. stdout is never shown or
// logged: for `agree` it holds the shared secret.
async function touchId(op: "create" | "agree", request: Record<string, string>): Promise<Record<string, string>> {
  const helper = await touchIdHelper();
  const body = JSON.stringify(op === "agree" ? { ...request, timeoutMs: TOUCH_ID_TIMEOUT_MS } : request);
  const result = await new Promise<{ code: number | string | null; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(helper, [op], { timeout: TOUCH_ID_TIMEOUT_MS + 15_000, maxBuffer: 1024 * 1024, env: childEnv() }, (error, stdout, stderr) =>
      resolve({ code: error ? ((error as NodeJS.ErrnoException).code ?? null) : 0, stdout: String(stdout), stderr: String(stderr) }));
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stdin?.end(body);
  });
  if (result.code === 0) {
    // JSON.parse errors quote their input: never let one carry z.
    try { return JSON.parse(result.stdout) as Record<string, string>; } catch { throw new Error("The Touch ID helper gave an unreadable answer"); }
  }
  if (result.code === 2) throw new Error(NO_ENCLAVE);
  if (result.code === 3 || result.code === null) throw new Error("Cancelled"); // declined, or killed when its time was up
  if (result.code === 4) throw new Error(`The Touch ID key of the local vault ${shownPath(VAULT_FILE)} does not work on this Mac (made on another Mac, or this Mac was erased or repaired); nothing can open it here`);
  if (result.code === 5) throw new LocalLockedError(LOCAL_TOUCH_ID_NOT_HERE);
  if (typeof result.code === "string") { await rm(helper, { force: true }); throw new Error(`The Touch ID helper could not start (${result.code}); it is built again on the next try`); }
  throw new Error(`The Touch ID helper failed (${result.stderr.split("\n")[0].slice(0, 120) || `exit ${result.code}`})`);
}

// Opens a Touch ID vault: the person at the Mac approves the enclave's half of the key agreement. One sheet at a time.
// `session` runs while that lock is held: `ready` takes a session another process opened just before, `keep`
// saves this one before the lock goes, so a caller arriving as the sheet closes never asks again.
async function enclaveKey(file: VaultFile, spec: EnclaveKey, reason: string, session?: { ready: () => Promise<Buffer | null>; keep: (key: Buffer) => Promise<void> }): Promise<Buffer> {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) throw new LocalLockedError(LOCAL_TOUCH_ID_NOT_HERE);
  return withDialogLock(async () => {
    const ready = await session?.ready();
    if (ready) return ready;
    const { z } = await touchId("agree", { handle: spec.handle, epk: spec.epk, reason });
    const key = typeof z === "string" ? unwrapFromEnclave(file.id, spec, Buffer.from(z, "base64")) : null;
    if (!key || !openVault(file, key)) throw localFileError(new VaultFormatError("not opened by its key"));
    await session?.keep(key);
    return key;
  });
}

// A new Touch ID key for vault `id`. The enclave makes it without asking, the vault key is wrapped to it,
// and one approval proves it opens before anything is written. `reuse` (rekey SE to SE): no sheet.
async function newEnclaveKey(id: string, key: Buffer, reuse?: EnclaveKey): Promise<EnclaveKey> {
  if (reuse) return wrapForEnclave(id, reuse.handle, reuse.pub, key);
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) throw new LocalLockedError(LOCAL_TOUCH_ID_NOT_HERE);
  return withDialogLock(async () => {
    const made = await touchId("create", {});
    const spec = wrapForEnclave(id, made.handle, made.pub, key);
    const { z } = await touchId("agree", { handle: spec.handle, epk: spec.epk, reason: `turn on Touch ID for the ${BRAND.name} vault` });
    if (!unwrapFromEnclave(id, spec, Buffer.from(z ?? "", "base64"))?.equals(key)) throw new Error("The new Touch ID key did not open the vault; nothing was changed");
    return spec;
  });
}

// Another process is asking already: use the session it opens. null once its sheet or dialog closed without one.
async function waitForLocalSession(vaultId: string): Promise<Buffer | null> {
  const deadline = Date.now() + DIALOG_TIMEOUT_MS + 30_000;
  let closedAt = 0;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const key = await readLocalSession(vaultId);
    if (key) return key;
    const held = await readFile(DIALOG_LOCK, "utf8").catch(() => "");
    if (held.startsWith("cancelled:")) throw new Error("Cancelled");
    const open = held.startsWith("open:") && Date.now() - Number(held.slice(5)) < DIALOG_TIMEOUT_MS + 30_000;
    if (open) closedAt = 0;
    else if (!closedAt) closedAt = Date.now();
    else if (Date.now() - closedAt > 5_000) return null;
  }
  throw new Error(DIALOG_BUSY);
}

// The local vault, opened, or null when there is none yet. A passphrase or
// Touch ID vault is open only while its session lasts, checked on every call, so `lock` and
// the session's end also close it in long-lived processes (MCP, pi).
async function openLocal(opts: SessionOptions = {}): Promise<LocalVault | null> {
  const read = await readVaultFile();
  if (!read) return null;
  let key: Buffer | null = null;
  if (!opts.unattended) {
    // Whether a session is needed is said by the vault this process opened: the header just read
    // has not been checked against any key yet. Session files are anyone's to write, so only a
    // session that holds that vault's key keeps it open.
    const cached = localOpen;
    if (cached && keyHasSessions(cached.file.key.type) && !(await readLocalSession(cached.file.id))?.equals(cached.key)) localOpen = null;
    // The cached vault is returned for the very bytes it was opened from, and for nothing else.
    if (localOpen?.stamp === read.stamp) return localOpen;
    if (keyHasSessions(read.file.key.type)) key = await readLocalSession(read.file.id);
  }
  let data: VaultData | null = null;
  try {
    // A session whose key does not open the vault was not made with it: it is no session.
    if (key && !(data = openVault(read.file, key))) { await lockLocal(); key = null; }
    if (!key) data = openVault(read.file, key = await localKey(read.file, opts));
  } catch (error) { throw localFileError(error); }
  if (!data) throw localFileError(new VaultFormatError("not opened by its key"));
  localOpen = { file: read.file, key, data, stamp: read.stamp };
  return localOpen;
}

// With no local vault yet: decide how its key is kept, and (opts.prompt, in a
// terminal) ask for a new passphrase if one is needed, before any value is
// read. Nothing is written.
export async function prepareLocalVault(opts: { prompt?: boolean } = {}): Promise<void> {
  if (localPending || await readVaultFile()) return;
  const mode = await vaultKeyMode();
  if (mode === "passphrase" && !opts.prompt) throw new Error(LOCAL_NEEDS_TERMINAL);
  if (mode === "secure-enclave" && !opts.prompt) throw new Error(LOCAL_NEEDS_TOUCH_ID);
  localPending = await newVaultKey(mode, newVaultId());
}

// A new key of this type for vault `id`, not stored yet (commitVaultKey stores keychain/DPAPI keys).
async function newVaultKey(mode: VaultKeyType, id: string, reuse?: EnclaveKey): Promise<{ header: VaultHeader; key: Buffer }> {
  const header = (key: VaultKeySpec): VaultHeader => ({ v: formatVersion(key.type), kind: VAULT_KIND, id, key });
  if (mode === "passphrase") {
    const spec = newPassphraseKey();
    return { header: header(spec), key: await derivePassphraseKey(await askNewPassphrase(), spec) };
  }
  const key = randomBytes(32);
  if (mode === "secure-enclave") return { header: header(await newEnclaveKey(id, key, reuse)), key };
  // The DPAPI blob is made when the file is written.
  return { header: header(mode === "keychain" ? { type: "keychain", service: keychainService(id) } : { type: "dpapi", blob: "" }), key };
}

async function vaultKeyMode(): Promise<VaultKeyType> {
  const forced = setting("VAULT_KEY");
  if (forced === "keychain" && process.platform === "win32") throw new Error(`${P}_VAULT_KEY=keychain: Windows has no keychain here; use dpapi or passphrase`);
  if (forced === "keychain" || forced === "dpapi" || forced === "passphrase" || forced === "secure-enclave") return forced;
  if (forced) throw new Error(`${P}_VAULT_KEY=${forced}: use keychain, dpapi, passphrase or secure-enclave`);
  if (process.platform === "win32") return "dpapi";
  if (process.platform === "darwin") return "keychain";
  return await secretServiceReady() ? "keychain" : "passphrase";
}

// Linux: only a Secret Service that answers and is unlocked (not over SSH
// without a desktop login, not in a container).
async function secretServiceReady(): Promise<boolean> {
  const onPath = (name: string) => (process.env.PATH ?? "").split(delimiter).some((dir) => dir && existsSync(join(dir, name)));
  if (!onPath("secret-tool")) return false;
  try {
    const result = await runFile("busctl", ["--user", "get-property", "org.freedesktop.secrets", "/org/freedesktop/secrets/aliases/default", "org.freedesktop.Secret.Collection", "Locked"], { timeout: 5000, maxBuffer: 1024 * 1024 });
    return result.stdout.trim() === "b false";
  } catch { return false; }
}

// Read, change and write the vault under its lock, so concurrent writers each
// keep the other's items. With `create`, a missing vault is created here.
// Everything slow (asking, the OS key store, DPAPI) happens before the lock,
// which is held only to read, seal and write.
async function updateLocal(change: (data: VaultData) => void, opts: SessionOptions & { create?: boolean } = {}): Promise<{ created: string | null }> {
  for (let attempt = 1; ; attempt++) {
    const opened = await openLocal(opts);
    let fresh: { header: VaultHeader; key: Buffer } | null = null;
    if (!opened) {
      if (!opts.create) throw new Error(`There is no local vault yet (${shownPath(VAULT_FILE)})`);
      await prepareLocalVault(opts);
      fresh = await commitVaultKey(localPending!);
    }
    let outcome: { created: string | null } | null;
    try {
      await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
      outcome = await withVaultLock(async (held) => {
        const current = await readVaultFile();
        let header: VaultHeader, key: Buffer, data: VaultData | null;
        if (current) {
          // Created or replaced since it was opened: start over with that vault.
          if (!opened || opened.file.id !== current.file.id) return null;
          header = current.file;
          key = opened.key;
          try { data = openVault(current.file, key); } catch (error) { throw localFileError(error); }
          if (!data) throw localFileError(new VaultFormatError("not opened by its key"));
        } else {
          if (!fresh) return null;
          ({ header, key } = fresh);
          data = { items: [] };
        }
        change(data);
        const file = sealVault(header, data, key);
        const text = serializeVault(file);
        await writeVaultFile(text, held);
        localOpen = { file, key, data, stamp: vaultStamp(text) };
        return { created: current ? null : creationNotice(header) };
      });
    } catch (error) {
      // A vault that was not written leaves no key behind.
      if (fresh && await vaultIsNot(fresh.header.id)) {
        localPending = null;
        if (fresh.header.key.type === "keychain") await forgetVaultKey(fresh.header.key.service);
      }
      throw error;
    }
    if (fresh) localPending = null;
    if (outcome) {
      if (outcome.created && fresh && keyHasSessions(fresh.header.key.type)) await writeLocalSession(fresh.header.id, fresh.key, false);
      return outcome;
    }
    // Another process created the vault first: its key is the one to use.
    if (fresh?.header.key.type === "keychain") await forgetVaultKey(fresh.header.key.service);
    if (attempt >= 3) throw new Error("The local vault kept changing while this command ran; nothing was written");
  }
}

// Store a prepared vault's key: in the keychain, or protected by DPAPI (the blob goes in the header).
async function commitVaultKey(pending: { header: VaultHeader; key: Buffer }): Promise<{ header: VaultHeader; key: Buffer }> {
  const { header, key } = pending;
  if (header.key.type === "keychain") await storeVaultKey(header.key.service, key);
  if (header.key.type === "dpapi") return { header: { ...header, key: { type: "dpapi", blob: await dpapi("protect", key.toString("hex"), header.id) } }, key };
  return pending;
}

async function forgetVaultKey(service: string): Promise<void> {
  const user = process.env.USER || process.env.LOGNAME || "";
  const [command, args]: [string, string[]] = process.platform === "darwin"
    ? ["security", ["delete-generic-password", "-a", user, "-s", service]]
    : ["secret-tool", ["clear", "service", service, "account", user]];
  await runFile(command, args, { timeout: 10000, maxBuffer: 1024 * 1024 }).catch(() => {});
}

// The vault's lock. Exported for tests.
export function withVaultLock<T>(fn: (held: () => Promise<boolean>) => Promise<T>): Promise<T> { return withFileLock(VAULT_FILE, `${VAULT_FILE}.lock`, fn); }

// The lock must still be held once the new text is on disk. A successor that
// broke it after that removed the temp file, so the rename either lands before
// the successor reads the vault or fails.
async function writeVaultFile(text: string, held: () => Promise<boolean>): Promise<void> {
  const tmp = `${VAULT_FILE}.tmp.${randomBytes(6).toString("hex")}`;
  const handle = await open(tmp, "wx", 0o600);
  try { await handle.writeFile(text, "utf8"); await handle.sync(); } finally { await handle.close(); }
  await chmod(tmp, 0o600);
  const lost = new Error("This process lost the lock of the local vault (it was paused for over 30 seconds); nothing was written");
  if (!(await held())) { await rm(tmp, { force: true }); throw lost; }
  // Windows: a reader holding the file open makes the rename fail for a moment.
  for (let attempt = 1; ; attempt++) {
    try { await rename(tmp, VAULT_FILE); break; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "ENOENT") throw lost;
      if (process.platform !== "win32" || attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes(code)) { await rm(tmp, { force: true }); throw error; }
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
  // The file was 0600 before the rename: from here on the new vault is the vault, and nothing fails.
  await chmod(VAULT_FILE, 0o600).catch(() => {});
  // The rename itself reaches the disk with its directory (not on Windows, which cannot open one).
  if (process.platform !== "win32") {
    const dir = await open(CONFIG_DIR, "r").catch(() => null);
    if (dir) { try { await dir.sync(); } catch {} finally { await dir.close().catch(() => {}); } }
  }
}

// Whether the vault on disk is known to be another one than `id` (or none). A file that cannot
// be read is not known: the key made for `id` is then kept, since it may be the only one.
async function vaultIsNot(id: string): Promise<boolean> {
  try { return (await readVaultFile())?.file.id !== id; } catch { return false; }
}

function creationNotice(header: VaultHeader): string {
  return `${BRAND.bin}: created the local vault ${shownPath(VAULT_FILE)}; ${keyDescription(header)}.`;
}

function keyDescription(header: VaultHeader): string {
  return header.key.type === "keychain"
    ? `its key is in the ${process.platform === "darwin" ? "macOS keychain" : "Secret Service keyring"} (${header.key.service}), so programs running as you can open it without asking`
    : header.key.type === "dpapi" ? "its key is protected by Windows DPAPI for your account, so programs running as you can open it without asking"
    : header.key.type === "secure-enclave" ? `it opens with Touch ID (or your Mac's password) on this Mac only; sessions end after ${Math.round(SESSION_TTL_MS / 60000)} minutes; nothing recovers it on another Mac (run \`${BRAND.bin} rekey --to passphrase\` before moving)`
    : `it opens with your passphrase; sessions end after ${Math.round(SESSION_TTL_MS / 60000)} minutes`;
}

// The key goes to the keychain tool on stdin, never in argv; its output (which
// could echo the line) never reaches an error.
async function storeVaultKey(service: string, key: Buffer): Promise<void> {
  const user = process.env.USER || process.env.LOGNAME || "";
  const hex = key.toString("hex");
  const failed = new Error(`Could not store the key of the local vault in the ${process.platform === "darwin" ? "macOS keychain" : "Secret Service keyring"} (locked, or none in this session); nothing was created. Unlock it, or use a passphrase instead: ${P}_VAULT_KEY=passphrase ${BRAND.bin} unlock`);
  if (/["\\\r\n]/.test(user)) throw failed;
  if (process.platform === "darwin") {
    await runFile("security", ["-i"], { timeout: 20000, maxBuffer: 1024 * 1024 }, `add-generic-password -U -a "${user}" -s "${service}" -l "${BRAND.name} vault" -w ${hex}\n`).catch(() => { throw failed; });
  } else {
    if (await keychainLocked()) throw new Error(KEYRING_LOCKED);
    await runFile("secret-tool", ["store", `--label=${BRAND.name} vault`, "service", service, "account", user], { timeout: 20000, maxBuffer: 1024 * 1024 }, hex).catch(() => { throw failed; });
  }
  if ((await readKeychain(service)) !== hex) { await forgetVaultKey(service); throw failed; }
}

// Windows DPAPI through PowerShell 5.1 (on every Windows 10/11). The key or
// blob goes on stdin and comes back on stdout; the vault id (the entropy) in
// the environment. "" when it fails; an error when PowerShell does not answer in time.
const DPAPI_TIMEOUT_MS = 120_000;
function dpapi(op: "protect" | "unprotect", input: string, id: string): Promise<string> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    loadAssembly("System.Security", "b03f5f7f11d50a3a"),
    "$in = [Console]::In.ReadToEnd().Trim()",
    `$e = [Text.Encoding]::UTF8.GetBytes($env:${P}_VAULT_ID)`,
    op === "protect"
      ? "$b = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::ASCII.GetBytes($in), $e, 'CurrentUser'); [Console]::Out.Write([Convert]::ToBase64String($b))"
      : "$b = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in), $e, 'CurrentUser'); [Console]::Out.Write([Text.Encoding]::ASCII.GetString($b))",
  ].join("\n");
  return new Promise((resolve, reject) => {
    const child = execFile(POWERSHELL, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      // Long: PowerShell itself can be slow to start on a busy machine.
      { windowsHide: true, timeout: DPAPI_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: childEnv({ [`${P}_VAULT_ID`]: id }) }, (error, stdout, stderr) => {
        const out = String(stdout ?? "").trim();
        // A key-based SSH login has no Windows password, so DPAPI may not reach the account's key; seen on Windows 10,
        // where it came and went while the same user was signed in over RDP.
        if (error && (process.env.SSH_CONNECTION || process.env.SSH_TTY) && /access is denied|key not valid for use in specified state/i.test(String(stderr ?? ""))) reject(new Error(`Windows refused DPAPI to this SSH session: an SSH login with a key carries no Windows password, so DPAPI cannot reach your account's key. Run the command in your Windows desktop or RDP session; for a machine used only over SSH, give the vault a passphrase there with \`${BRAND.bin} rekey --to passphrase\``));
        else if (error?.killed) reject(new Error(`Windows PowerShell, which keyshroud uses for DPAPI, did not answer within ${DPAPI_TIMEOUT_MS / 1000} seconds; ${op === "protect" ? "nothing was created" : "the vault is unchanged"}. Try again once the machine is less busy`));
        else if (op === "protect" && (error || !out)) reject(new Error("Windows DPAPI could not protect the key of the local vault; nothing was created"));
        else resolve(error ? "" : out);
      });
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

// Terminal only: a new passphrase is never typed into a dialog an agent opened.
async function askNewPassphrase(): Promise<string> {
  if (!(process.stdin.isTTY && process.stderr.isTTY)) throw new Error(LOCAL_NEEDS_TERMINAL);
  process.stderr.write(`${BRAND.name}: a passphrase protects the new local vault ${shownPath(VAULT_FILE)}. Nothing can recover it.\n`);
  const passphrase = await readMasked("New passphrase for the local vault: ");
  const problem = passphraseProblem(passphrase);
  if (problem) throw new Error(`The passphrase ${problem}; nothing was created`);
  if ((await readMasked("Repeat it: ")) !== passphrase) throw new Error("The passphrases differ; nothing was created");
  return passphrase;
}

async function askPassphrase(opts: SessionOptions): Promise<string> {
  if (opts.passphrase !== undefined) return opts.passphrase;
  const span = opts.unattended ? "with no time limit (unattended)" : `for ${Math.round(SESSION_TTL_MS / 60000)} minutes`;
  const tty = process.stdin.isTTY && process.stderr.isTTY;
  if (opts.unattended && !tty) throw new Error("An unattended session needs a terminal: run this command in one");
  if (tty) {
    process.stderr.write(`${BRAND.name}: unlocking the local vault ${span}.\n`);
    const value = await readMasked("Passphrase of the local vault: ");
    if (!value) throw new Error("Cancelled");
    return value;
  }
  await unlockInTerminal();
  const value = await nativePasswordDialog([
    "A program on this computer, usually an AI agent, needs a secret and the local vault is locked.",
    "",
    `Unlock it ${span}?`,
    "",
    "Enter the passphrase of the local vault.",
    `Asked from: ${await askedFrom()}`,
    ...ownTerminal(`${BRAND.bin} unlock`),
  ].join("\n"), "Unlock");
  if (value === null) throw new LocalLockedError(LOCAL_LOCKED);
  if (value === "") throw new Error("Cancelled");
  return value;
}

// vault.token holds "<session id> <secret>"; vault.session the key sealed under
// that secret, with its end. A pair caught mid-write (ids differ) is left alone.
async function readLocalSession(vaultId: string): Promise<Buffer | null> {
  let token: string, wrap: string;
  try { [token, wrap] = await Promise.all([readFile(VAULT_TOKEN_FILE, "utf8"), readFile(VAULT_SESSION_FILE, "utf8")]); } catch { return null; }
  const [id = "", secret = ""] = token.trim().split(" ");
  if (!/^[0-9a-f]{64}$/.test(secret)) return null;
  let wrapId: unknown;
  try { wrapId = (JSON.parse(wrap) as { id?: unknown }).id; } catch {}
  if (wrapId !== id) return null;
  const opened = openSession(wrap, Buffer.from(secret, "hex"), vaultId, Date.now());
  if (!opened) { await lockLocal(id); return null; }
  localSessionSecret = secret;
  return opened.key;
}

async function writeLocalSession(vaultId: string, key: Buffer, unattended: boolean): Promise<void> {
  const secret = randomBytes(32);
  const expires = unattended ? null : Date.now() + SESSION_TTL_MS;
  const wrap = sealSession(vaultId, expires, secret, key);
  // The two files are one session: two unlocks at once must not leave half of each.
  const lock = await acquireLock(`${VAULT_SESSION_FILE}.lock`);
  try {
    await writePrivateFile(VAULT_SESSION_FILE, `${JSON.stringify(wrap)}\n`);
    await writePrivateFile(VAULT_TOKEN_FILE, `${wrap.id} ${secret.toString("hex")}\n`);
  } finally { await lock.release(); }
  localSessionSecret = secret.toString("hex");
  if (expires !== null) armLocalLockTimer(wrap.id, expires);
}

// Deletes the sealed key when the session ends, even if nothing calls
// keyshroud then, so a copied token stops working. A newer session is left alone.
function armLocalLockTimer(id: string, expiresAt: number): void {
  if (setting("LOCK_TIMER") === "0") return;
  const child = spawn(...lockTimer("local"), {
    detached: true, stdio: "ignore", windowsHide: true,
    env: childEnv({ [`${P}_LOCK_AT`]: String(expiresAt), [`${P}_LOCK_FILE`]: VAULT_SESSION_FILE, [`${P}_LOCK_ID`]: id }),
  });
  child.on("error", () => {});
  child.unref();
}

// true when a passphrase or Touch ID session was ended. With `id`, only that session: one
// another process wrote meanwhile is left alone.
async function lockLocal(id?: string): Promise<boolean> {
  const idOf = { [VAULT_SESSION_FILE]: (text: string) => (JSON.parse(text) as { id?: unknown }).id, [VAULT_TOKEN_FILE]: (text: string) => text.trim().split(" ")[0] };
  let ended = false;
  for (const path of [VAULT_SESSION_FILE, VAULT_TOKEN_FILE]) {
    if (id !== undefined && await readFile(path, "utf8").then(idOf[path]).catch(() => null) !== id) continue;
    try { await unlink(path); ended = true; } catch {}
  }
  if (keyHasSessions(localOpen?.file.key.type)) localOpen = null;
  localSessionSecret = null;
  return ended;
}

export interface LocalStatus { path: string; key: VaultKeyType | null; status: "none" | "unlocked" | "locked" | "error"; items: number | null; error: string | null; expiresAt?: number | null }

// Never asks.
export async function localStatus(): Promise<LocalStatus> {
  const base = { path: shownPath(VAULT_FILE), key: null, items: null, error: null };
  let read;
  try { read = await readVaultFile(); } catch (error) { return { ...base, status: "error", error: error instanceof Error ? error.message : String(error) }; }
  if (!read) return { ...base, status: "none" };
  const key = read.file.key.type;
  let expiresAt: number | null | undefined;
  if (keyHasSessions(key)) { try { expiresAt = (JSON.parse(await readFile(VAULT_SESSION_FILE, "utf8")) as { expires?: number | null }).expires; } catch {} }
  try {
    const opened = await openLocal();
    return { ...base, key, status: "unlocked", items: opened?.data.items.length ?? 0, expiresAt };
  } catch (error) {
    if (error instanceof LocalLockedError) return { ...base, key, status: "locked" };
    return { ...base, key, status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

// `unlock` with the local vault as the default: a passphrase or Touch ID vault asks
// (and is created here when there is none yet); a keychain or DPAPI vault has nothing to unlock.
export async function unlockLocal(opts: { unattended?: boolean; passphrase?: string } = {}): Promise<{ key: VaultKeyType; created: string | null; expiresAt: number | null }> {
  const read = await readVaultFile();
  // --stdin only opens an existing passphrase vault; a new passphrase is chosen in a terminal.
  if (opts.passphrase !== undefined && !read) throw new Error(`No local vault here: --stdin opens an existing one. Create it with \`${BRAND.bin} unlock\` in a terminal, or copy its ${shownPath(VAULT_FILE)} here`);
  if (opts.passphrase !== undefined && read!.file.key.type !== "passphrase") throw new Error(`--stdin is for a passphrase vault; this one opens with its ${read!.file.key.type} key`);
  if (!read) {
    const mode = await vaultKeyMode();
    if (!keyHasSessions(mode)) return { key: mode, created: null, expiresAt: null };
    if (opts.unattended && !(process.stdin.isTTY && process.stderr.isTTY)) throw new Error("An unattended session needs a terminal: run this command in one");
    await prepareLocalVault({ prompt: true });
    const { created } = await updateLocal(() => {}, { create: true });
    if (opts.unattended) await writeLocalSession(localOpen!.file.id, localOpen!.key, true);
    return { key: mode, created, expiresAt: opts.unattended ? null : (await localStatus()).expiresAt ?? null };
  }
  await openLocal({ prompt: true, unattended: opts.unattended, passphrase: opts.passphrase });
  return { key: read.file.key.type, created: null, expiresAt: opts.unattended ? null : (await localStatus()).expiresAt ?? null };
}

async function resolveLocalRef(ref: SecretRef): Promise<string | null> {
  let opened: LocalVault | null;
  try { opened = await openLocal(); lastLocalError = null; } catch (error) { lastLocalError = error instanceof Error ? error.message : String(error); return null; }
  const item = opened ? findLocalItem(opened.data, ref.item) : null;
  if (!item) return null;
  const field = ref.field;
  if (typeof field === "object") return item.fields?.[field.custom] ?? null;
  switch (field) {
    case "password": return item.value;
    case "username": return item.username ?? null;
    case "notes": return item.notes ?? null;
    case "uri": return item.uris?.[0] ?? null;
    case "id": return item.id;
    case "totp": return null;
  }
}

async function createLocalItem(opts: { itemName: string; secret: string; envName?: string; notes?: string }): Promise<{ id: string; created?: string }> {
  await refuseVaultPasswords(opts.secret);
  const id = randomUUID();
  const now = new Date().toISOString();
  const { created } = await updateLocal((data) => {
    if (findLocalItem(data, opts.itemName)) throw new Error(`Vault item already exists: ${opts.itemName}`);
    data.items.push({ id, name: opts.itemName, value: opts.secret, ...(opts.envName ? { env: opts.envName } : {}), ...(opts.notes ? { notes: opts.notes } : {}), created: now, updated: now });
  }, { create: true });
  return created ? { id, created } : { id };
}

async function rotateLocalItem(opts: { itemName: string; secret: string }): Promise<{ id: string }> {
  if (!(await readVaultFile())) throw new Error(`Vault item not found: ${opts.itemName}`);
  await refuseVaultPasswords(opts.secret);
  let id = "";
  await updateLocal((data) => {
    const item = findLocalItem(data, opts.itemName);
    if (!item) throw new Error(`Vault item not found: ${opts.itemName}`);
    item.value = opts.secret;
    item.updated = new Date().toISOString();
    id = item.id;
  });
  return { id };
}

// `rekey` and `backup`: the current key, proven now (never from a session), since rekey can turn
// Touch ID off and a backup holds every item.
async function currentKey(file: VaultFile, reason: string): Promise<Buffer> {
  const spec = file.key;
  if (spec.type === "secure-enclave") return enclaveKey(file, spec, reason);
  if (spec.type === "passphrase") {
    const key = await derivePassphraseKey(await readMasked("Passphrase of the local vault: "), spec);
    if (!openVault(file, key)) throw new Error("Wrong passphrase; nothing was changed");
    return key;
  }
  return localKey(file); // keychain / DPAPI: readable without asking anyway
}

// A new vault key and a new vault id, so old sessions, the old keychain entry
// and old copies of the file stop opening it. Terminal only.
export async function rekeyLocal(to?: VaultKeyType): Promise<{ from: VaultKeyType; to: VaultKeyType; items: number; notice: string }> {
  if (!(process.stdin.isTTY && process.stderr.isTTY)) throw new Error(`${BRAND.bin} rekey asks for the vault's current key: run it in a terminal`);
  const read = await readVaultFile();
  if (!read) throw new Error(`There is no local vault yet (${shownPath(VAULT_FILE)})`);
  const from = read.file.key.type, target = to ?? from;
  if (target === "keychain" && process.platform === "win32") throw new Error("Windows has no keychain here; use dpapi or passphrase");
  if (target === "dpapi" && process.platform !== "win32") throw new Error("dpapi keeps keys on Windows only; use keychain, secure-enclave or passphrase");
  process.stderr.write(`${BRAND.name}: giving the local vault ${shownPath(VAULT_FILE)} a new key (${target}); first it needs its current key (${from}).\n`);
  const oldKey = await currentKey(read.file, target === "secure-enclave" ? `give the ${BRAND.name} vault a new key`
    : target === "passphrase" ? `move the ${BRAND.name} vault from Touch ID to a passphrase` : `turn off Touch ID for the ${BRAND.name} vault`);
  const fresh = await commitVaultKey(await newVaultKey(target, newVaultId(), read.file.key.type === "secure-enclave" && target === "secure-enclave" ? read.file.key : undefined));
  let items = 0;
  try {
    await withVaultLock(async (held) => {
      const current = await readVaultFile();
      if (current?.file.id !== read.file.id) throw new Error("The local vault changed while this command ran; nothing was changed");
      let data: VaultData | null;
      try { data = openVault(current.file, oldKey); } catch (error) { throw localFileError(error); }
      if (!data) throw localFileError(new VaultFormatError("not opened by its key"));
      await writeVaultFile(serializeVault(sealVault(fresh.header, data, fresh.key)), held);
      items = data.items.length;
    });
  } catch (error) {
    // The new key goes only while the vault on disk is not the one sealed with it.
    if (fresh.header.key.type === "keychain" && await vaultIsNot(fresh.header.id)) await forgetVaultKey(fresh.header.key.service);
    throw error;
  }
  localOpen = null;
  await lockLocal();
  if (keyHasSessions(target)) await writeLocalSession(fresh.header.id, fresh.key, false);
  let notice = `${BRAND.bin}: the local vault ${shownPath(VAULT_FILE)} has a new key; ${keyDescription(fresh.header)}.`;
  if (read.file.key.type === "keychain") {
    await forgetVaultKey(read.file.key.service);
    if (await keychainHas(read.file.key.service)) notice += ` The old key is still in the keychain (${read.file.key.service}): delete that entry.`;
  }
  await audit("rekey", [], "cli");
  return { from, to: target, items, notice };
}

// `backup`: every item of the local vault in one file of the vault's own format, sealed under a
// passphrase asked now, so it opens on any machine and without this one's key store. Terminal only.
export async function backupLocal(path: string): Promise<{ items: number }> {
  if (!(process.stdin.isTTY && process.stderr.isTTY)) throw new Error(`${BRAND.bin} backup asks for the vault's current key and a passphrase for the backup: run it in a terminal`);
  const read = await readVaultFile();
  if (!read) throw new Error(`There is no local vault yet (${shownPath(VAULT_FILE)})`);
  process.stderr.write(`${BRAND.name}: copying the local vault ${shownPath(VAULT_FILE)} into a backup file; first it needs its current key (${read.file.key.type}).\n`);
  const key = await currentKey(read.file, `back up the ${BRAND.name} vault`);
  let data: VaultData | null;
  try { data = openVault(read.file, key); } catch (error) { throw localFileError(error); }
  if (!data) throw localFileError(new VaultFormatError("not opened by its key"));
  process.stderr.write("A passphrase of its own protects the backup: whoever has the file and that passphrase has every secret in it. Nothing can recover it.\n");
  const passphrase = await readMasked("New passphrase for the backup: ");
  const problem = passphraseProblem(passphrase);
  if (problem) throw new Error(`The passphrase ${problem}; nothing was written`);
  if ((await readMasked("Repeat it: ")) !== passphrase) throw new Error("The passphrases differ; nothing was written");
  const spec = newPassphraseKey();
  const text = serializeVault(sealVault({ v: formatVersion("passphrase"), kind: VAULT_KIND, id: newVaultId(), key: spec }, data, await derivePassphraseKey(passphrase, spec)));
  const handle = await open(path, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    throw new Error(error.code === "EEXIST" ? `${path} is there already; nothing was written` : `${path} could not be created (${error.code ?? "error"}); nothing was written`);
  });
  try { await handle.writeFile(text, "utf8"); await handle.sync(); } finally { await handle.close(); }
  await audit("backup", [], "cli");
  return { items: data.items.length };
}

export interface RestorePlan { add: string[]; same: string[]; differ: string[]; wire: string[] }

// `restore`: the items of a backup that the local vault lacks. One that is here under the same
// name with another value stays as it is, unless `replace`. The name an item was stored for is
// wired to it again when nothing is wired under that name. Terminal only; without `apply` it
// only says what it would do.
export async function restoreLocal(path: string, opts: { apply?: boolean; replace?: boolean } = {}): Promise<RestorePlan> {
  if (!(process.stdin.isTTY && process.stderr.isTTY)) throw new Error(`${BRAND.bin} restore asks for the passphrase of the backup: run it in a terminal`);
  const notOne = new Error(`${path} is not a ${BRAND.name} backup; nothing was changed`);
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => { throw new Error(`${path} could not be read (${error.code ?? "error"})`); });
  let file: VaultFile;
  try { file = parseVaultFile(text); } catch (error) {
    throw error instanceof VaultVersionError ? new Error(`${path} was written by a newer ${BRAND.name}; update it (${UPDATE})`) : notOne;
  }
  if (file.key.type !== "passphrase") throw new Error(`${path} is a vault whose key stays on the machine it was made on (${file.key.type}); \`${BRAND.bin} backup\` writes a file that opens anywhere`);
  const key = await derivePassphraseKey(await readMasked("Passphrase of the backup: "), file.key);
  let backup: VaultData | null;
  try { backup = openVault(file, key); } catch { throw notOne; }
  if (!backup) throw new Error("Wrong passphrase; nothing was changed");
  if (backup.items.some((item) => itemNameProblem(item.name))) throw notOne;

  const secrets = (item: LocalItem) => JSON.stringify([item.value, item.fields ?? {}]);
  const now = new Date().toISOString();
  // With `change`, also done: under the vault's lock, on the items as they are then.
  const sort = (data: VaultData, change: boolean) => {
    const plan: RestorePlan = { add: [], same: [], differ: [], wire: [] };
    const settled: LocalItem[] = [];
    for (const item of backup.items) {
      // By name only: a name is never taken for the id of another item, here or in the backup.
      const name = item.name.trim().toLowerCase();
      if (data.items.some((other) => other.id === item.name && other.name.trim().toLowerCase() !== name)) throw new Error(`The backup's item ${item.name} is named like the id of another item of the local vault; nothing was changed`);
      const mine = data.items.find((other) => other.name.trim().toLowerCase() === name);
      if (!mine) {
        plan.add.push(item.name);
        settled.push(item);
        // With an id of its own: no id of a backup is taken over.
        if (change) data.items.push({ ...item, id: randomUUID() });
      } else if (secrets(mine) === secrets(item)) { plan.same.push(item.name); settled.push(item); }
      else {
        plan.differ.push(item.name);
        if (opts.replace) settled.push(item);
        if (change && opts.replace) Object.assign(mine, item, { id: mine.id, created: mine.created, updated: now });
      }
    }
    return { plan, settled };
  };
  const wiring = async (settled: LocalItem[]) => {
    const wired = new Set(Object.keys(await wiredEntries()));
    const names = new Map<string, string>();
    for (const item of settled) {
      if (item.env && ENV_NAME_RE.test(item.env) && !PROVIDER_KEYS.has(item.env) && !isLoaderEnvName(item.env) && !wired.has(item.env) && !names.has(item.env)) names.set(item.env, item.name);
    }
    return names;
  };

  if (!opts.apply) {
    const { plan, settled } = sort({ items: (await openLocal({ prompt: true }))?.data.items ?? [] }, false);
    return { ...plan, wire: [...(await wiring(settled)).keys()] };
  }
  await prepareLocalVault({ prompt: true });
  let done: ReturnType<typeof sort> | null = null;
  await updateLocal((data) => { done = sort(data, true); }, { prompt: true, create: true });
  const { plan, settled } = done!;
  for (const [env, item] of await wiring(settled)) {
    if ((await writeAuthEntry(getAuthTargets().own, env, referenceFor(item, "local"))).ok) plan.wire.push(env);
  }
  await audit("restore", [...plan.add, ...(opts.replace ? plan.differ : [])], "cli");
  await refreshRedactIndex();
  return plan;
}

// ---------------------------------------------------------------------------
// Sources (sources.ts): the secret managers keyshroud reads and never writes. `source add`
// writes which server it is and under which reference its credential is kept in keyshroud's own
// vault. A secret reference never names a server, so one in a file from a cloned repo cannot
// send a credential anywhere else.

// Where `vault login` and `bao login` leave the token they got.
const VAULT_TOKEN_HELPER = join(homedir(), ".vault-token");
const SOURCE_TOKEN_LABEL = { vault: "VAULT_SOURCE_TOKEN", infisical: "INFISICAL_SOURCE_TOKEN" } as const;
// A login's token, used until shortly before it ends; one login at a time for each source.
interface SourceLogin { token: Promise<string>; until: number }
const sourceLogins = new Map<string, SourceLogin>();
// The credentials and tokens of the sources this process holds, by the label each is masked
// under: a credential's item, and a source's login tokens. A label keeps its last few values
// (a rotation; a new login while a read still uses the token before it).
const sourceSecrets = new Map<string, string[]>();
// What was read, by reference without its #key: a KV secret's fields, or a value's text. Kept
// as long as the other vault's items are, a failed read for half a minute from when it failed;
// a timer takes out what is past that, and the oldest goes when there are too many.
interface SourceRead { at: number; failed?: boolean; timer?: NodeJS.Timeout; read: Promise<Record<string, unknown> | string> }
const sourceCache = new Map<string, SourceRead>();
function forgetSourceRead(key: string): void {
  clearTimeout(sourceCache.get(key)?.timer);
  sourceCache.delete(key);
}
const SOURCE_CACHE_MAX = 256;
const SOURCE_CACHE_MAX_CHARS = 256 * 1024;
const sourceReadOver = (entry: SourceRead) => Date.now() - entry.at >= (entry.failed ? 30000 : SECRET_CACHE_TTL_MS);
// Why a read failed, for "unresolved" messages: by reference, for as long as a failed read is
// kept, the last few. keyshroud's own words (sourceFailure), never a source's.
const sourceErrors = new Map<string, { text: string; timer: NodeJS.Timeout }>();
function sourceError(ref: string, text: string | null): void {
  clearTimeout(sourceErrors.get(ref)?.timer);
  sourceErrors.delete(ref);
  if (text === null) return;
  while (sourceErrors.size >= 64) sourceError(sourceErrors.keys().next().value!, null);
  sourceErrors.set(ref, { text, timer: setTimeout(() => sourceError(ref, null), 30000).unref() });
}

export async function readSources(): Promise<Sources> { return await readAuthEntries(SOURCES_FILE) as Sources; }

export async function writeSource<K extends keyof Sources>(name: K, source: Sources[K] | null): Promise<void> {
  // Settled before this command leaves its first file: a config directory with files and no
  // choice written down reads as a 0.7 (bw) setup.
  await defaultBackend();
  await updateFile(SOURCES_FILE, async (target, write) => {
    const next = await readAuthForUpdate(target);
    if (source) next[name] = source; else delete next[name];
    await write(`${JSON.stringify(next, null, 2)}\n`);
  });
  sourceLogins.delete(name);
  for (const key of [...sourceCache.keys()]) forgetSourceRead(key);
  for (const key of [...sourceErrors.keys()]) sourceError(key, null);
}

function holdSourceSecret(label: string, value: string): string {
  const earlier = (sourceSecrets.get(label) ?? []).filter((held) => held !== value);
  sourceSecrets.delete(label);
  sourceSecrets.set(label, [...earlier, value].slice(-4));
  while (sourceSecrets.size > 16) sourceSecrets.delete(sourceSecrets.keys().next().value!);
  return value;
}

// A source's credential, from the reference `source add` kept it under (masked under its item's name).
async function sourceCredential(name: keyof typeof SOURCE_TOKEN_LABEL, reference: string, opts: { open?: boolean }): Promise<string> {
  const ref = parseRef(reference);
  const value = ref && refStore(ref) ? await resolveRef(ref, opts) : null;
  if (!ref || !value) throw new Error(`the credential of the ${name} source (${reference}) could not be read: ${BRAND.bin} source add ${name} sets it again`);
  return holdSourceSecret(ref.item, value);
}

// A login with the credential kept under `reference`.
function sourceLogin(name: keyof typeof SOURCE_TOKEN_LABEL, reference: string, opts: { open?: boolean }, login: (credential: string) => Promise<{ token: string; ttl: number }>): SourceLogin {
  const held = sourceLogins.get(name);
  if (held && Date.now() < held.until) return held;
  const entry: SourceLogin = { until: Infinity, token: sourceCredential(name, reference, opts).then(login).then(({ token, ttl }) => {
    if (ttl) entry.until = Date.now() + Math.max(0, ttl - 30) * 1000;
    return holdSourceSecret(SOURCE_TOKEN_LABEL[name], token);
  }) };
  entry.token.catch(() => { if (sourceLogins.get(name) === entry) sourceLogins.delete(name); });
  sourceLogins.set(name, entry);
  return entry;
}

// A read with a login's token. One the server no longer takes (revoked, or ended early) is not
// used again; a later login is left alone.
async function readWithLogin<T>(name: keyof typeof SOURCE_TOKEN_LABEL, login: SourceLogin, read: (token: string) => Promise<T>): Promise<T> {
  try { return await read(await login.token); } catch (error) {
    const status = (error as { status?: number }).status;
    if ((status === 401 || status === 403) && sourceLogins.get(name) === login) sourceLogins.delete(name);
    throw error;
  }
}

// Why a source could not be read, on one line. The words are keyshroud's (sources.ts: a status,
// a kind of failure); a reference's own path and a KV secret's field names are what else is in them.
function sourceFailure(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim().slice(0, 300);
}

// The token `vault login` left, when that is what the Vault source is read with.
async function helperToken(): Promise<string | null> {
  const vault = (await readSources()).vault;
  if (!vault || vault.token || vault.roleId) return null;
  return (await readFile(VAULT_TOKEN_HELPER, "utf8").catch(() => "")).trim() || null;
}

async function vaultToken(source: VaultSource, opts: { open?: boolean }): Promise<string> {
  if (source.token) return sourceCredential("vault", source.token, opts);
  const token = await helperToken();
  if (!token) throw new Error(`no token in ${shownPath(VAULT_TOKEN_HELPER)}: run \`vault login\` (or \`bao login\`) first`);
  return holdSourceSecret(SOURCE_TOKEN_LABEL.vault, token);
}

// A vendor's CLI, with its own sign-in and without keyshroud's vault credentials.
async function sourceCli(command: string, args: string[]): Promise<string> {
  try {
    const target = invocation(command, args);
    return (await execRun(target.command, target.args, { env: childEnv(), timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsVerbatimArguments: target.verbatim })).stdout;
  } catch (error) {
    if ((error as { spawnCode?: string }).spawnCode === "ENOENT") throw new Error(`the ${command} command is not installed (or not on PATH)`);
    throw new Error(cliFailure(command, error instanceof Error ? error.message : String(error)));
  }
}

async function readSource(ref: SecretRef, opts: { open?: boolean }): Promise<Record<string, unknown> | string> {
  if (ref.scheme !== "vault" && ref.scheme !== "infisical") {
    const { command, args, value } = sourceCommand(ref);
    return value(await sourceCli(command, args));
  }
  // The server is the one `source add` was given, never one a reference names (vals' ?address=).
  if (ref.params && Object.keys(ref.params).length) throw new Error(`${ref.scheme}://${ref.item} takes no ?parameters`);
  const sources = await readSources();
  const source = sources[ref.scheme];
  if (!source) throw new Error(`no ${ref.scheme} source is set up: ${BRAND.bin} source add ${ref.scheme}`);
  const ca = source.caFile ? await readFile(source.caFile) : undefined;
  if ("clientSecret" in source) return readWithLogin("infisical", sourceLogin("infisical", source.clientSecret, opts, (secret) => infisicalLogin(source, secret, ca)), (token) => infisicalRead(source, token, ref.item, ca));
  if (source.roleId && source.secretId) return readWithLogin("vault", sourceLogin("vault", source.secretId, opts, (secret) => vaultLogin(source, secret, ca)), (token) => vaultRead(source, token, ref.item, ca));
  return vaultRead(source, await vaultToken(source, opts), ref.item, ca);
}

// `open: false`: only what this process has read already (no request, no CLI).
async function resolveSourceRef(ref: SecretRef, opts: { open?: boolean }): Promise<string | null> {
  const what = formatRef({ ...ref, field: "password" });
  const asked = formatRef(ref);
  let entry = sourceCache.get(what);
  if (entry && sourceReadOver(entry)) { forgetSourceRead(what); entry = undefined; }
  if (!entry) {
    if (opts.open === false) return null;
    const fresh: SourceRead = { at: Date.now(), read: readSource(ref, opts) };
    // Gone when its time is over, also from a process that reads nothing more (one that went
    // before it was read needs no timer).
    const until = (ms: number) => { if (sourceCache.get(what) === fresh) fresh.timer = setTimeout(() => { if (sourceCache.get(what) === fresh) sourceCache.delete(what); }, Math.min(ms, 2 ** 31 - 1)).unref(); };
    // Not kept: anything with the cache off, and an answer of a size no secret has.
    fresh.read.then((read) => until(SECRET_CACHE_TTL_MS && (typeof read === "string" ? read : JSON.stringify(read)).length <= SOURCE_CACHE_MAX_CHARS ? SECRET_CACHE_TTL_MS : 0),
      () => { fresh.failed = true; fresh.at = Date.now(); until(30000); });
    while (sourceCache.size >= SOURCE_CACHE_MAX) forgetSourceRead(sourceCache.keys().next().value!);
    sourceCache.set(what, entry = fresh);
  }
  try {
    const read = await entry.read;
    const key = typeof ref.field === "object" ? ref.field.custom : null;
    const value = typeof read !== "string" ? fieldOf(read, key, what) : key === null ? read : jsonField(read, key, what);
    sourceError(asked, null);
    return value;
  } catch (error) {
    sourceError(asked, sourceFailure(error));
    return null;
  }
}

// `source add`: whether the server takes what was just set up. Throws why not.
export async function checkSource(name: "vault" | "infisical"): Promise<void> {
  const sources = await readSources();
  try {
    if (name === "vault" && sources.vault) {
      const ca = sources.vault.caFile ? await readFile(sources.vault.caFile) : undefined;
      const source = sources.vault;
      await vaultCheck(source, source.roleId && source.secretId ? await sourceLogin(name, source.secretId, {}, (secret) => vaultLogin(source, secret, ca)).token : await vaultToken(source, {}), ca);
    } else if (name === "infisical" && sources.infisical) {
      const source = sources.infisical;
      const ca = source.caFile ? await readFile(source.caFile) : undefined;
      await sourceLogin(name, source.clientSecret, {}, (secret) => infisicalLogin(source, secret, ca)).token;
    }
  } catch (error) {
    throw new Error(sourceFailure(error));
  }
}

// The wiring entry of a source reference (`vault://…`): read through keyshroud, as a local item's is.
export function sourceReferenceFor(reference: string): string {
  parseRef(reference);
  if (reference.includes("'")) throw new Error("A reference wired to a name cannot contain a single quote");
  return `!${BRAND.bin} get '${reference}'`;
}

// `list` and `rm`: names, ids and the auth.json entries wired to them; never a value.
export interface ItemRow { backend: BackendName; id: string; name: string; ref: string; duplicate: boolean; wired: string[] }

async function allItems(backend: BackendName): Promise<Array<{ id: string; name: string }>> {
  if (backend === "local") return ((await openLocal())?.data.items ?? []).map(({ id, name }) => ({ id, name }));
  const parsed = await bwJson(["list", "items"]);
  return (Array.isArray(parsed) ? parsed : []).map((item) => ({ id: String((item as { id?: unknown }).id ?? ""), name: String((item as { name?: unknown }).name ?? "") })).filter((item) => item.id);
}

async function authReferences(): Promise<Array<{ path: string; name: string; ref: SecretRef }>> {
  const out: Array<{ path: string; name: string; ref: SecretRef }> = [];
  for (const path of wiringFiles()) for (const [name, entry] of Object.entries(await readAuthEntries(path))) {
    try { const ref = parseRef(authEntryRaw(entry) ?? ""); if (ref) out.push({ path, name, ref }); } catch {}
  }
  return out;
}

// By id, or by name when the name is unique (as lookups resolve). Any field of the item counts.
function refersTo(ref: SecretRef, row: Pick<ItemRow, "backend" | "id" | "name" | "duplicate">): boolean {
  if (refStore(ref) !== row.backend) return false;
  return ref.item === row.id || (!row.duplicate && normalizeItemName(ref.item) === normalizeItemName(row.name));
}

export async function listItems(backend: BackendName): Promise<ItemRow[]> {
  const items = await allItems(backend);
  const count = new Map<string, number>();
  for (const { name } of items) count.set(normalizeItemName(name), (count.get(normalizeItemName(name)) ?? 0) + 1);
  const refs = await authReferences();
  return items.map(({ id, name }) => {
    const duplicate = (count.get(normalizeItemName(name)) ?? 0) > 1;
    const row = { backend, id, name, duplicate, ref: refFor(duplicate ? id : name, backend), wired: [] as string[] };
    row.wired = [...new Set(refs.filter((r) => refersTo(r.ref, row)).map((r) => r.name))];
    return row;
  }).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

export async function findItemToRemove(nameOrId: string, backend: BackendName): Promise<ItemRow> {
  const rows = await listItems(backend);
  const byId = rows.filter((r) => r.id === nameOrId);
  if (byId.length === 1) return byId[0];
  const byName = rows.filter((r) => normalizeItemName(r.name) === normalizeItemName(nameOrId));
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new Error(`Ambiguous vault item name: ${nameOrId} (remove one by id: ${byName.map((r) => r.id).join(", ")})`);
  throw new Error(`Vault item not found: ${nameOrId}`);
}

// Deletes the item, then unwires every auth.json entry that refers to it. Matches are recomputed under each file's lock.
export async function removeItem(row: ItemRow): Promise<{ unwired: string[]; targets: string[]; failed: Array<{ path: string; error: string }> }> {
  await deleteItem(row.id, false, row.backend);
  const unwired = new Set<string>(), targets: string[] = [], failed: Array<{ path: string; error: string }> = [];
  for (const path of wiringFiles()) {
    if (!existsSync(path)) continue;
    try {
      const changed = await updateAuthFile(path, (current) => {
        const next = { ...current };
        let hit = false;
        for (const [name, entry] of Object.entries(current)) {
          let ref: SecretRef | null = null;
          try { ref = parseRef(authEntryRaw(entry) ?? ""); } catch {}
          if (ref && refersTo(ref, row)) { delete next[name]; unwired.add(name); hit = true; }
        }
        return hit ? next : null;
      });
      if (changed) targets.push(path);
    } catch (error) { failed.push({ path, error: error instanceof Error ? error.message : String(error) }); }
  }
  return { unwired: [...unwired], targets, failed };
}
