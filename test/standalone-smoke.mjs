// Smoke test of the standalone keyshroud executable: node standalone-smoke.mjs PATH_TO_KEYSHROUD_EXECUTABLE
// Every value here is fake. No prompt can appear: KEYSHROUD_DIALOG=off and every child has a time limit.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

if (!process.argv[2]) { console.error("usage: node standalone-smoke.mjs PATH_TO_KEYSHROUD_EXECUTABLE"); process.exit(2); }
const WIN = process.platform === "win32";
const EXE = fs.realpathSync.native(resolve(process.argv[2]));
const ROOT = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "ks-smoke-")));
const MARK = randomBytes(8).toString("hex");
const SYS = process.env.SystemRoot ?? "C:\\Windows";
const SYSTEM32 = join(SYS, "System32");
const VALUE = "smoke-FAKE-value-0123456789abcdef";
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const SHA = sha256(VALUE);
const MASK = "<redacted:SMOKE_SECRET>";
// An empty local vault under a fake passphrase (made once by `keyshroud unlock`), so that
// `unlock --stdin` opens a session without a terminal.
const PASS = "fake smoke passphrase only";
const VAULT = { v: 1, kind: "keyshroud-vault", id: "0e4a30c13e63bbbc", key: { type: "passphrase", kdf: "scrypt", N: 131072, r: 8, p: 1, salt: "NE8s9atgKsfUS0P+9Gk3Ww==" }, nonce: "7eP4y+yyPKZkUfqd", data: "DlPdfegTuo/AzR5L9oAFA4Z1Jt9PlWlHP8n5Pg==" };

const CHILD = join(ROOT, "child.cjs");
fs.writeFileSync(CHILD, `const v = process.env.SMOKE_SECRET || "", [mode, code] = process.argv.slice(2);
if (mode === "sha") console.log("sha=" + require("crypto").createHash("sha256").update(process.env[code] || "").digest("hex"));
else if (mode === "stdin") { let s = ""; process.stdin.on("data", (c) => { s += c; }).on("end", () => console.log("stdin=" + s)); }
else { console.log("value=" + v); console.error("err=" + v); console.log("sha=" + require("crypto").createHash("sha256").update(v).digest("hex")); process.exitCode = Number(code || 0); }
`);
// PATH without Node.js: nothing at all on Windows but System32, an empty directory elsewhere.
const EMPTY = join(ROOT, "nopath");
fs.mkdirSync(EMPTY);

// A throwaway home, as test/helpers.ts makes one.
function sandbox(extra = {}) {
  const dir = fs.mkdtempSync(join(ROOT, "box-"));
  const at = (name) => { const path = join(dir, name); fs.mkdirSync(path, { recursive: true, mode: 0o700 }); return path; };
  const env = {};
  if (WIN) for (const name of ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ALLUSERSPROFILE", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "USERNAME", "USERDOMAIN", "COMPUTERNAME"]) if (process.env[name]) env[name] = process.env[name];
  Object.assign(env, {
    PATH: WIN ? SYSTEM32 : EMPTY, HOME: at("home"), USERPROFILE: at("home"), USER: "tester", APPDATA: at("appdata"), LOCALAPPDATA: at("localappdata"), TEMP: at("tmp"), TMP: at("tmp"), TMPDIR: at("tmp"),
    XDG_CONFIG_HOME: at("xdg-config"), XDG_DATA_HOME: at("xdg-data"), XDG_STATE_HOME: at("xdg-state"), XDG_CACHE_HOME: at("xdg-cache"), XDG_RUNTIME_DIR: at("run"),
    KEYSHROUD_CONFIG_DIR: join(dir, "config"), KEYSHROUD_DIALOG: "off", KEYSHROUD_LOCK_TIMER: "0", PI_CODING_AGENT_DIR: join(dir, "home", ".omp", "agent"), SMOKE_MARK: MARK, ...extra,
  });
  return { dir, env, config: env.KEYSHROUD_CONFIG_DIR };
}

function killTree(child) {
  try { if (WIN) spawn(join(SYSTEM32, "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" }); else process.kill(-child.pid, "SIGKILL"); } catch {}
}
// Every output of the running check, shown if it fails.
let log = [];
function start(command, args, box, opts = {}) {
  const child = spawn(command, args, { env: box.env, cwd: box.dir, detached: !WIN, windowsHide: true, ...opts });
  const out = { stdout: "", stderr: "", code: null };
  const shown = `$ ${[command, ...args].join(" ")}`;
  child.stdout.on("data", (chunk) => { out.stdout += chunk; });
  child.stderr.on("data", (chunk) => { out.stderr += chunk; });
  child.stdin.on("error", () => {});
  const done = new Promise((finish) => {
    const end = (note) => { clearTimeout(timer); out.code ??= child.exitCode ?? child.signalCode ?? note; log.push(`${shown}\n  exit: ${out.code}${note ? ` (${note})` : ""}\n  stdout: ${out.stdout}\n  stderr: ${out.stderr}`); finish(out); };
    const timer = setTimeout(() => { killTree(child); child.stdout.destroy(); child.stderr.destroy(); end("timed out"); }, opts.limit ?? 60000);
    child.on("error", (error) => end(`spawn error ${error.code}`));
    child.on("close", () => end());
  });
  return { child, out, done };
}
function run(command, args, box, input = "", opts = {}) {
  const started = start(command, args, box, opts);
  started.child.stdin.end(input);
  return started.done;
}
const ks = (box, args, input, opts) => run(EXE, args, box, input, opts);
function ok(condition, what) { if (!condition) throw new Error(what); }
async function good(box, args, input) {
  const result = await ks(box, args, input);
  ok(result.code === 0, `keyshroud ${args.join(" ")} ended with ${result.code}`);
  return result;
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const hidden = (result) => ok(!`${result.stdout}${result.stderr}`.includes(VALUE), "the secret value appears in the output");

let failed = 0;
const clip = (text) => text.length > 4000 ? `${text.slice(0, 1500)}\n[...]\n${text.slice(-2500)}` : text;
async function check(name, body) {
  log = [];
  const began = Date.now();
  try {
    const note = await body();
    console.log(`${note?.startsWith("skip") ? "skip" : "ok  "} ${name}${note ? ` (${note})` : ""} [${Date.now() - began} ms]`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}: ${error.message} [${Date.now() - began} ms]\n${clip(log.join("\n")).replace(/^/gm, "     | ")}`);
  }
}

const version = () => JSON.parse(fs.readFileSync(join(dirname(EXE), "..", "package.json"), "utf8")).version;
await check("--version matches ../package.json", async () => {
  const result = await good(sandbox(), ["--version"]);
  ok(result.stdout.trim() === version(), `printed ${result.stdout.trim()}, package.json has ${version()}`);
});
await check("no arguments: usage, exit 0", async () => {
  const result = await ks(sandbox(), []);
  ok(result.stdout.includes("Usage: keyshroud"), "no usage on stdout");
  ok(result.code === 0, `exit ${result.code}, not 0`);
});
await check("unknown command: exit 2", async () => {
  const result = await ks(sandbox(), ["no-such-command"]);
  ok(result.code === 2, `exit ${result.code}, not 2`);
});

await check("copied alone, without the files beside it: --version and mcp answer", async () => {
  const box = sandbox();
  const alone = join(box.dir, "alone", WIN ? "keyshroud.exe" : "keyshroud");
  fs.mkdirSync(dirname(alone));
  fs.copyFileSync(EXE, alone);
  const printed = await run(alone, ["--version"], box);
  ok(printed.code === 0 && printed.stdout.trim() === version(), `--version ended with ${printed.code}`);
  const served = await run(alone, ["mcp"], box, `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } })}\n`);
  ok(served.code === 0 && JSON.parse(served.stdout).result.serverInfo.version === version(), "mcp did not answer initialize");
});

// The vault of the checks below: DPAPI on Windows (the default there), the passphrase vault elsewhere.
const main = sandbox();
function passphraseVault(box) {
  fs.mkdirSync(box.config, { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(box.config, "vault.json"), `${JSON.stringify(VAULT, null, 2)}\n`, { mode: 0o600 });
}
await check(`add --stdin to the local vault (${WIN ? "DPAPI" : "passphrase"}); list and env show the name only`, async () => {
  if (!WIN) { passphraseVault(main); await good(main, ["unlock", "--stdin"], `${PASS}\n`); }
  const added = await good(main, ["add", "--env", "SMOKE_SECRET", "--item", "Smoke item", "--stdin"], VALUE);
  hidden(added);
  const vault = fs.readFileSync(join(main.config, "vault.json"), "utf8");
  ok(!vault.includes(VALUE), "the vault file holds the value in the clear");
  ok(JSON.parse(vault).key.type === (WIN ? "dpapi" : "passphrase"), "unexpected key type");
  for (const command of ["list", "env"]) {
    const result = await good(main, [command]);
    ok(result.stdout.includes("SMOKE_SECRET"), `${command} does not name SMOKE_SECRET`);
    hidden(result);
  }
});
await check("run: the child gets the value, output is masked, exit code passes through", async () => {
  const began = Date.now();
  const result = await ks(main, ["run", "--", process.execPath, CHILD, "print", "7"]);
  // A new profile has no module cache: a cmdlet in the DPAPI script would take 12 s and more here.
  ok(Date.now() - began < 8000, `it took ${Date.now() - began} ms`);
  hidden(result);
  ok(result.code === 7, `exit ${result.code}, not 7`);
  ok(result.stdout.includes(`value=${MASK}`) && result.stderr.includes(`err=${MASK}`), "stdout or stderr is not masked");
  ok(result.stdout.includes(`sha=${SHA}`), "the child did not receive the value");
});
await check("run: standard input reaches the child", async () => {
  const result = await good(main, ["run", "--", process.execPath, CHILD, "stdin"], "hello over stdin");
  ok(result.stdout.includes("stdin=hello over stdin"), "input did not arrive");
});

await check("mcp: initialize, tools/list, secrets_run masked, ends when stdin closes", async () => {
  const server = start(EXE, ["mcp"], main, { limit: 90000 });
  const send = (message) => server.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const reply = async (id) => {
    for (const deadline = Date.now() + 45000; Date.now() < deadline && server.out.code === null; await sleep(50)) {
      const found = server.out.stdout.split("\n").slice(0, -1).map((line) => JSON.parse(line)).find((message) => message.id === id);
      if (found) return found.result;
    }
    throw new Error(`no answer to request ${id}`);
  };
  try {
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } });
    ok((await reply(1)).serverInfo.version === version(), "serverInfo.version differs from package.json");
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });
    const names = (await reply(2)).tools.map((tool) => tool.name).sort().join();
    ok(names === "secrets_list,secrets_request,secrets_run,vault_status", `tools: ${names}`);
    send({ id: 3, method: "tools/call", params: { name: "secrets_run", arguments: { command: `"${process.execPath}" "${CHILD}" print`, only: ["SMOKE_SECRET"] } } });
    const text = (await reply(3)).content[0].text;
    ok(text.includes(`value=${MASK}`) && text.includes(`sha=${SHA}`), "secrets_run output is wrong");
    ok(!server.out.stdout.includes(VALUE), "the secret value appears in an answer");
    server.child.stdin.end();
    const ended = await Promise.race([server.done, sleep(15000)]);
    ok(ended && ended.code === 0, `the server did not end cleanly after stdin closed (${ended?.code ?? "still running"})`);
  } finally {
    if (server.out.code === null) killTree(server.child);
    await server.done;
  }
});

// The .cmd file npm (cmd-shim) writes for a script starting with `#!/usr/bin/env node`.
const shim = (target) => ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`, ""].join("\r\n");
for (const where of ["on PATH", "beside the shim", "nowhere"]) {
  await check(`npm .cmd shim, node.exe ${where}`, async () => {
    if (!WIN) return "skip: Windows only";
    const box = sandbox();
    const tools = join(box.dir, "npm prefix"), nodeDir = join(box.dir, "nodejs");
    fs.mkdirSync(join(tools, "node_modules", "faketool"), { recursive: true });
    fs.mkdirSync(nodeDir);
    fs.writeFileSync(join(tools, "faketool.cmd"), shim("node_modules\\faketool\\cli.js"));
    fs.writeFileSync(join(tools, "node_modules", "faketool", "cli.js"), "#!/usr/bin/env node\nconsole.log('faketool ' + JSON.stringify([process.execPath, process.argv.slice(2)]));\n");
    // "beside": another node.exe is on PATH too, and the one beside the shim wins, as in the shim itself.
    if (where !== "nowhere") fs.copyFileSync(process.execPath, join(nodeDir, "node.exe"));
    if (where === "beside the shim") fs.copyFileSync(process.execPath, join(tools, "node.exe"));
    box.env.PATH = [tools, ...(where === "nowhere" ? [] : [nodeDir]), SYSTEM32].join(delimiter);
    const args = ["a", "b c", "d&e", "%PATH%"];
    const result = await ks(box, ["run", "--", "faketool", ...args]);
    if (where === "nowhere") {
      ok(typeof result.code === "number" && result.code !== 0, `exit ${result.code}`);
      ok(!/Usage: |faketool \[/.test(result.stdout + result.stderr), "something ran the script: keyshroud started itself, or a node was found");
      return;
    }
    ok(result.code === 0, `exit ${result.code}`);
    const [execPath, got] = JSON.parse(result.stdout.trim().replace(/^faketool /, ""));
    const expected = join(where === "on PATH" ? nodeDir : tools, "node.exe");
    ok(fs.realpathSync.native(execPath).toLowerCase() === fs.realpathSync.native(expected).toLowerCase(), `ran with ${execPath}, not ${expected}`);
    ok(JSON.stringify(got) === JSON.stringify(args), `arguments arrived as ${JSON.stringify(got)}`);
  });
}

await check("the lock timer removes an ended session with no other keyshroud command", async () => {
  const box = sandbox({ KEYSHROUD_LOCK_TIMER: "1", KEYSHROUD_SESSION_TTL_MS: "5000" });
  passphraseVault(box);
  // Started by a \\?\ path, as some programs do: it must still know itself, or no timer starts.
  const unlocked = await run(WIN ? `\\\\?\\${EXE}` : EXE, ["unlock", "--stdin"], box, `${PASS}\n`);
  ok(unlocked.code === 0, `unlock ended with ${unlocked.code}`);
  const session = join(box.config, "vault.session");
  ok(fs.existsSync(session), "unlock left no session file");
  for (const deadline = Date.now() + 25000; fs.existsSync(session) && Date.now() < deadline;) await sleep(200);
  ok(!fs.existsSync(session), "vault.session is still there 25 s after unlock (5 s session)");
});

const hook = (event) => ["hook", "claude", event];
const toolResult = JSON.stringify({ tool_response: { stdout: `got ${VALUE}` } });
await check("hook claude session-start names the secret; post-tool-use masks it", async () => {
  if (!WIN) await good(main, ["unlock", "--stdin"], `${PASS}\n`);
  const began = await good(main, hook("session-start"), JSON.stringify({ hook_event_name: "SessionStart" }));
  hidden(began);
  ok(JSON.parse(began.stdout).hookSpecificOutput.additionalContext.includes("SMOKE_SECRET"), "the context does not name SMOKE_SECRET");
  const after = await good(main, hook("post-tool-use"), toolResult);
  hidden(after);
  ok(JSON.parse(after.stdout).hookSpecificOutput.updatedToolOutput.stdout === `got ${MASK}`, "the tool result is not masked");
});

await check("claude-setup writes a helper that Claude Code's shell can run", async () => {
  const settings = join(main.dir, "settings.json");
  await good(main, ["claude-setup", "--item", "Smoke item", "--settings", settings]);
  const helper = JSON.parse(fs.readFileSync(settings, "utf8")).apiKeyHelper;
  // As Node.js runs a command with `shell: true`: cmd.exe on Windows, /bin/sh elsewhere.
  const got = WIN ? await run(join(SYSTEM32, "cmd.exe"), ["/d", "/s", "/c", `"${helper}"`], main, "", { windowsVerbatimArguments: true }) : await run("/bin/sh", ["-c", helper], main);
  ok(got.code === 0 && got.stdout.trim() === VALUE, `the helper ended with ${got.code}, or gave another value: ${helper}`);
});

const bash = join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe");
await check("Git Bash started by run hands a value that looks like a path on unchanged", async () => {
  if (!WIN) return "skip: Windows only";
  if (!fs.existsSync(bash)) return `skip: ${bash} not found`;
  const value = "/smoke+FAKE/0123456789abcdef/==";
  await good(main, ["add", "--env", "SMOKE_PATHLIKE", "--item", "Smoke pathlike", "--stdin"], value);
  const result = await good(main, ["run", "--", bash, "--noprofile", "--norc", "-c", '"$0" "$1" sha SMOKE_PATHLIKE', process.execPath, CHILD]);
  ok(result.stdout.includes(`sha=${sha256(value)}`), "the program that Git Bash started got another value");
});
const shells = [
  ["cmd.exe", join(SYSTEM32, "cmd.exe"), (line) => ["/d", "/c", line]],
  ["powershell.exe", join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe"), (line) => ["-NoProfile", "-NonInteractive", "-Command", line]],
  ["Git Bash", bash, (line) => ["--noprofile", "--norc", "-c", line]],
];
for (const [name, path, args] of shells) {
  await check(`${name}: keyshroud found by bare name`, async () => {
    if (!WIN) return "skip: Windows only";
    if (!fs.existsSync(path)) return `skip: ${path} not found`;
    const box = sandbox();
    box.env.PATH = [dirname(EXE), SYSTEM32].join(delimiter);
    const result = await run(path, args("keyshroud --version"), box);
    ok(result.code === 0 && result.stdout.trim() === version(), `exit ${result.code}`);
    // The hook command of hooks/hooks.json, as Claude Code runs it.
    if (name === "Git Bash") {
      const hooked = await run(path, args("keyshroud hook claude post-tool-use"), { ...box, env: { ...main.env, PATH: box.env.PATH } }, toolResult);
      ok(hooked.code === 0 && hooked.stdout.includes(MASK), "the hook did not mask through Git Bash");
    }
  });
}

// Processes of the executable: by its path on Windows; elsewhere by the marker every child inherited.
async function leftovers() {
  if (WIN) {
    const query = "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $env:SMOKE_EXE } | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }";
    const result = await run(join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", query], { dir: ROOT, env: { ...process.env, SMOKE_EXE: EXE } });
    ok(result.code === 0, "could not list processes");
    return result.stdout.split(/\r?\n/).filter(Boolean);
  }
  if (process.platform !== "linux") {
    const result = await run("/bin/ps", ["-axo", "pid=,command="], { dir: ROOT, env: {} });
    ok(result.code === 0, "could not list processes");
    return result.stdout.split("\n").filter((line) => line.includes(dirname(EXE)) && !line.includes("standalone-smoke"));
  }
  return fs.readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).flatMap((pid) => {
    try {
      if (!fs.readFileSync(`/proc/${pid}/environ`, "utf8").includes(`SMOKE_MARK=${MARK}`)) return [];
      const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
      return command ? [`${pid} ${command}`] : [];
    } catch { return []; }
  });
}
await check("no process of the executable is left", async () => {
  let left = await leftovers();
  for (const deadline = Date.now() + 10000; left.length && Date.now() < deadline; left = await leftovers()) await sleep(500);
  for (const line of left) { try { process.kill(Number.parseInt(line, 10)); } catch {} }
  ok(!left.length, `still running (now killed):\n${left.join("\n")}`);
});

try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (error) { console.log(`note: could not remove ${ROOT} (${error.code})`); }
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
