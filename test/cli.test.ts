import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { randomBytes, scryptSync } from "node:crypto";
import { chmod, cp, mkdir, readdir, readFile, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BRAND } from "../src/brand.ts";
import { CLI, LAUNCH, NODE, item, runCli, runCliTty, runCliTtySteps, sandbox, writeAuth } from "./helpers.ts";

const GH = "ghp_FAKE0123456789abcdef";
const NPM = "npm_FAKEabcdefghijklmnop";

async function wired() {
  const box = await sandbox([
    item("id-1", "GitHub CLI token", GH, { fields: [{ name: "org", value: "acme-org" }] }),
    item("id-2", "npm publish", NPM, { fields: [{ name: "scope", value: "scope-fake-0123" }] }),
    item("id-3", "Dup", "dup-value-1"),
    item("id-4", "dup", "dup-value-2"),
  ]);
  await writeAuth(box, {
    anthropic: { type: "oauth" },
    GH_TOKEN: { type: "api_key", key: "!bw get password 'GitHub CLI token'" },
    NPM_TOKEN: "bw://npm publish",
    PLAIN: "not-a-secret-literal",
  });
  return box;
}

test("status unlocks from the keychain and stores a private session file", async () => {
  const box = await wired();
  const result = await runCli(box, ["status"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /status=unlocked items=4/);
  const info = await stat(join(box.configDir, "session"));
  assert.equal(info.mode & 0o777, 0o600);
  assert.ok(!result.stdout.includes("fake-session"));
});

test("env lists names without the vault; --shell resolves every reference with one batched list", async () => {
  const box = await wired();
  const result = await runCli(box, ["env"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n").sort(), ["GH_TOKEN", "NPM_TOKEN", "PLAIN"]);
  assert.ok(!result.stdout.includes(GH));
  assert.ok(!(await box.bwCalls()).includes("list items"), "names need no unlock");
  const shell = await runCli(box, ["env", "--shell"]);
  assert.equal(shell.code, 0, shell.stderr);
  assert.match(shell.stdout, /^export GH_TOKEN=/m);
  const lists = (await box.bwCalls()).filter((call) => call === "list items");
  assert.equal(lists.length, 1);
  assert.ok(!(await box.bwCalls()).some((call) => call.startsWith("get password")));
});

test("get resolves wired names and bw:// references", async () => {
  const box = await wired();
  assert.equal((await runCli(box, ["get", "GH_TOKEN"])).stdout, GH);
  assert.equal((await runCli(box, ["get", "bw://GitHub CLI token/fields/org"])).stdout, "acme-org");
  assert.equal((await runCli(box, ["get", "bw://GitHub CLI token/username"])).stdout, "agent");
  const ambiguous = await runCli(box, ["get", "bw://dup"]);
  assert.equal(ambiguous.code, 4);
  assert.match(ambiguous.stderr, /Ambiguous/);
  assert.equal((await runCli(box, ["get", "bw://missing"])).code, 4);
});

test("run injects secrets and masks them in piped output", async () => {
  const box = await wired();
  await writeFile(join(box.dir, ".env.refs"), "EXTRA=bw://npm publish\nMODE=debug\n");
  const result = await runCli(box, ["run", "--refs", ".env.refs", "--", "/bin/sh", "-c", "echo gh=$GH_TOKEN; echo extra=$EXTRA mode=$MODE; echo err=$NPM_TOKEN >&2; exit 7"]);
  assert.equal(result.code, 7);
  // EXTRA and NPM_TOKEN share a value; the first wired name labels it.
  assert.equal(result.stdout, "gh=<redacted:GH_TOKEN>\nextra=<redacted:NPM_TOKEN> mode=debug\n");
  assert.equal(result.stderr, "err=<redacted:NPM_TOKEN>\n");
  const audit = await readFile(join(box.configDir, "audit.jsonl"), "utf8");
  assert.match(audit, /"action":"run"/);
  assert.ok(!audit.includes(GH));
});

test("env files cannot run shell commands", async () => {
  const box = await wired();
  const marker = join(box.dir, "pwned");
  await writeFile(join(box.dir, ".env.refs"), `X=!touch ${marker}\n`);
  const result = await runCli(box, ["run", "--no-auth", "--refs", ".env.refs", "--", "true"]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /accept only bw:\/\/ references/);
  await assert.rejects(stat(marker));
});

test("an unreadable auth.json is never overwritten", async () => {
  const box = await wired();
  const path = join(box.env.PI_CODING_AGENT_DIR, "auth.json");
  await writeFile(path, "{ not json");
  const result = await runCli(box, ["wire", "--env", "NEW", "--item", "npm publish", "--target", "omp"]);
  assert.notEqual(result.code, 0);
  assert.equal(await readFile(path, "utf8"), "{ not json");
});

test("values from env files used by run stay covered by the hook index", async () => {
  const box = await wired();
  await writeFile(join(box.dir, ".env.refs"), "ORG=bw://GitHub CLI token/fields/org\n");
  await runCli(box, ["hook", "claude", "session-start"], "{}");
  assert.equal((await runCli(box, ["run", "--refs", ".env.refs", "--", "true"])).code, 0);
  await runCli(box, ["hook", "claude", "session-start"], "{}");
  const post = await runCli(box, ["hook", "claude", "post-tool-use"], JSON.stringify({ tool_response: { stdout: "org=acme-org" } }));
  assert.equal(JSON.parse(post.stdout).hookSpecificOutput.updatedToolOutput.stdout, "org=<redacted:ORG>");
});

test("a value printed by get joins the hook index; old session tokens leave it", async () => {
  const box = await wired();
  assert.equal((await runCli(box, ["get", "bw://GitHub CLI token/fields/org"])).stdout, "acme-org");
  assert.equal((await runCli(box, ["get", "PLAIN"])).stdout, "not-a-secret-literal");
  const post = await runCli(box, ["hook", "claude", "post-tool-use"], JSON.stringify({ tool_response: { stdout: "org=acme-org not-a-secret-literal" } }));
  assert.equal(JSON.parse(post.stdout).hookSpecificOutput.updatedToolOutput.stdout, "org=<redacted:GitHub CLI token> not-a-secret-literal");
  // Two fields of one item in a template are both covered.
  await runCli(box, ["inject"], "{{ bw://npm publish }} {{ bw://npm publish/fields/scope }}");
  const both = await runCli(box, ["hook", "claude", "post-tool-use"], JSON.stringify({ tool_response: { stdout: `${NPM} scope-fake-0123` } }));
  assert.equal(JSON.parse(both.stdout).hookSpecificOutput.updatedToolOutput.stdout, "<redacted:bw://npm publish> <redacted:bw://npm publish/fields/scope>");
  const indexFile = join(box.configDir, "redact-index.json");
  const index = JSON.parse(await readFile(indexFile, "utf8")) as { entries: Array<{ name: string }> };
  const old = Array.from({ length: 9 }, (_, i) => ({ ...index.entries[0], name: "BW_SESSION", mac: String(i).repeat(32) }));
  await writeFile(indexFile, JSON.stringify({ ...index, entries: [...index.entries, ...old] }));
  await runCli(box, ["hook", "claude", "session-start"], "{}");
  const after = JSON.parse(await readFile(indexFile, "utf8")) as { entries: Array<{ name: string; mac: string }> };
  assert.equal(after.entries.filter((entry) => entry.name === "BW_SESSION").length, 4);
  assert.ok(after.entries.some((entry) => entry.name === "GitHub CLI token"));
});

test("commands that add to the hook index at the same time keep each other's entries", async () => {
  const values = Array.from({ length: 6 }, (_, i) => `race-value-${i}-0123456789`);
  const box = await sandbox(values.map((value, i) => item(`id-${i}`, `Race ${i}`, value)), { locked: false });
  await runCli(box, ["status"]);
  const got = await Promise.all(values.map((_, i) => runCli(box, ["get", `bw://Race ${i}`])));
  assert.deepEqual(got.map((result) => result.stdout), values);
  const post = await runCli(box, ["hook", "claude", "post-tool-use"], JSON.stringify({ tool_response: { stdout: values.join(" ") } }));
  assert.equal(JSON.parse(post.stdout).hookSpecificOutput.updatedToolOutput.stdout, values.map((_, i) => `<redacted:Race ${i}>`).join(" "));
});

test("children never receive the vault session or unlock credentials", async () => {
  const box = await wired();
  const result = await runCli(box, ["run", "--no-mask", "--", "/bin/sh", "-c", "echo s=${BW_SESSION:-none} p=${BW_PASSWORD:-none}"], "", { BW_SESSION: "fake-session", BW_PASSWORD: "master" });
  assert.equal(result.stdout, "s=none p=none\n");
});

test("auth.json writes respect pi's directory lock and symlinks", async () => {
  const box = await wired();
  const dir = join(box.env.HOME, ".pi", "agent");
  const real = join(box.dir, "real-auth.json");
  await writeFile(real, JSON.stringify({ anthropic: { type: "oauth" } }));
  const { unlink } = await import("node:fs/promises");
  await unlink(join(dir, "auth.json"));
  await symlink(real, join(dir, "auth.json"));
  await mkdir(join(dir, "auth.json.lock"));
  const old = new Date(Date.now() - 60_000);
  await utimes(join(dir, "auth.json.lock"), old, old);
  const result = await runCli(box, ["wire", "--env", "NEW", "--item", "npm publish", "--target", "pi"]);
  assert.equal(result.code, 0, result.stderr);
  assert.ok((await import("node:fs")).lstatSync(join(dir, "auth.json")).isSymbolicLink());
  assert.deepEqual(Object.keys(JSON.parse(await readFile(real, "utf8"))), ["anthropic", "NEW"]);
});

test("run --no-mask passes values through and --only limits injection", async () => {
  const box = await wired();
  const raw = await runCli(box, ["run", "--no-mask", "--only", "GH_TOKEN", "--", "/bin/sh", "-c", "echo $GH_TOKEN-$NPM_TOKEN"]);
  assert.equal(raw.stdout, `${GH}-\n`);
  const unknown = await runCli(box, ["run", "--only", "NOPE", "--", "true"]);
  assert.equal(unknown.code, 4);
});

test("run masks on a terminal too (agents that run commands on a pseudo-terminal); --no-mask gives the command the terminal", async () => {
  const box = await wired();
  const command = ["--only", "GH_TOKEN", "--", "/bin/sh", "-c", 'if test -t 1; then echo "tty $GH_TOKEN"; else echo "pipe $GH_TOKEN"; fi'];
  const masked = await runCliTty(box, ["run", ...command], "never typed", "");
  assert.equal(masked.code, 0, masked.stdout);
  assert.match(masked.stdout, /pipe <redacted:GH_TOKEN>/);
  assert.ok(!masked.stdout.includes(GH));
  const raw = await runCliTty(box, ["run", "--no-mask", ...command], "never typed", "");
  assert.match(raw.stdout, new RegExp(`tty ${GH}`));
});

test("run passes bytes that are no text through unchanged, and masks a value among them", async () => {
  const box = await wired();
  // Through a file: what a test reads from a pipe as text would hide a changed byte.
  const script = `"$@" run --only GH_TOKEN -- /bin/sh -c 'printf "\\377\\000\\376\\200 %s \\303" "$GH_TOKEN"' > out.bin`;
  const code = await new Promise((resolve) => spawn("/bin/sh", ["-c", script, "sh", ...LAUNCH], { env: box.env, cwd: box.dir, stdio: "ignore" }).on("close", resolve));
  assert.equal(code, 0);
  assert.deepEqual(await readFile(join(box.dir, "out.bin")), Buffer.concat([Buffer.from([0xff, 0x00, 0xfe, 0x80, 0x20]), Buffer.from("<redacted:GH_TOKEN> "), Buffer.from([0xc3])]));
});

test("run: a command that cannot be started gives 126 (not executable) or 127 (not found)", async () => {
  const box = await wired();
  await writeFile(join(box.dir, "plain.sh"), "#!/bin/sh\necho hi\n", { mode: 0o644 });
  const denied = await runCli(box, ["run", "--", "./plain.sh"]);
  assert.equal(denied.code, 126, denied.stderr);
  assert.match(denied.stderr, /could not start \.\/plain\.sh \(EACCES\)/);
  assert.equal((await runCli(box, ["run", "--", "no-such-command-anywhere"])).code, 127);
});

test("run without -- (Windows PowerShell drops it): the command starts after run's own options", async () => {
  const box = await wired();
  await writeFile(join(box.dir, ".env.refs"), "MODE=debug\n");
  const result = await runCli(box, ["run", "--refs", ".env.refs", "--only", "GH_TOKEN,MODE", "/bin/sh", "-c", "echo gh=$GH_TOKEN npm=$NPM_TOKEN mode=$MODE"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "gh=<redacted:GH_TOKEN> npm= mode=debug\n");
  // An option that is not run's own still fails, and so does run with no command.
  assert.equal((await runCli(box, ["run", "--bogus", "true"])).code, 2);
  assert.equal((await runCli(box, ["run", "--mask"])).code, 2);
});

test("inject renders templates and refuses to overwrite", async () => {
  const box = await wired();
  await writeFile(join(box.dir, "npmrc.tpl"), "//registry.npmjs.org/:_authToken={{ bw://npm publish }}\n");
  const out = await runCli(box, ["inject", "-i", "npmrc.tpl", "-o", ".npmrc"]);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(await readFile(join(box.dir, ".npmrc"), "utf8"), `//registry.npmjs.org/:_authToken=${NPM}\n`);
  assert.equal(((await stat(join(box.dir, ".npmrc"))).mode & 0o777), 0o600);
  assert.equal((await runCli(box, ["inject", "-i", "npmrc.tpl", "-o", ".npmrc"])).code, 5);
});

test("redact and scan find vault values", async () => {
  const box = await wired();
  const redacted = await runCli(box, ["redact"], `token ${GH} and ${NPM}\n`);
  assert.equal(redacted.stdout, "token <redacted:GH_TOKEN> and <redacted:NPM_TOKEN>\n");
  await writeFile(join(box.dir, "leak.ts"), `const key = "${NPM}";\n`);
  await symlink(join(box.dir, "missing"), join(box.dir, "dangling"));
  assert.equal((await runCli(box, ["scan", "."])).code, 1);
  const scan = await runCli(box, ["scan", "leak.ts"]);
  assert.equal(scan.code, 1);
  assert.equal(scan.stdout.trim(), "leak.ts:1 NPM_TOKEN");
});

test("add stores a piped secret, wires both agents, and never prints it", async () => {
  const box = await wired();
  const result = await runCli(box, ["add", "--env", "NEW_KEY", "--item", "New key", "--notes", "test", "--stdin"], "s3cret-value-xyz\n");
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /created item=New key env=NEW_KEY .* verified=yes/);
  assert.ok(!result.stdout.includes("s3cret") && !result.stderr.includes("s3cret"));
  const created = (await box.vault()).items.find((entry) => entry.name === "New key") as { login: { password: string } };
  assert.equal(created.login.password, "s3cret-value-xyz");
  for (const path of [join(box.env.HOME, ".pi", "agent", "auth.json"), join(box.env.PI_CODING_AGENT_DIR, "auth.json")]) {
    const auth = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(auth.NEW_KEY, { type: "api_key", key: "!bw get password 'New key'" });
    assert.deepEqual(auth.anthropic, { type: "oauth" });
  }
  const again = await runCli(box, ["add", "--env", "NEW_KEY", "--item", "New key", "--stdin"], "x");
  assert.equal(again.code, 5);
});

test("bw calls that reach the server run one at a time across processes", async () => {
  const box = await wired();
  const slow = { FAKE_BW_SYNC_MS: "400" };
  const results = await Promise.all(["ONE", "TWO", "THREE"].map((name) => runCli(box, ["add", "--env", `${name}_KEY`, "--item", `Key ${name}`, "--stdin"], `value-${name}-zq`, slow)));
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  assert.ok(!existsSync(`${box.vaultFile}.overlap`), "two bw syncs ran at once");
  assert.ok(!existsSync(join(box.configDir, "bw.lock")));
});

test("a login the server revoked is named instead of a bare unresolved list", async () => {
  const box = await wired();
  const result = await runCli(box, ["run", "--", "true"], "", { FAKE_BW_SYNC_ERROR: "invalid_grant" });
  assert.match(result.stderr, /unresolved \(names only\): .*GH_TOKEN.*expired or was revoked/);
  assert.ok(!result.stderr.includes(GH));
  // Named with --only, the secret is needed: the command is not run, and the exit code says the vault did not open.
  const named = await runCli(await wired(), ["run", "--only", "GH_TOKEN", "--", "sh", "-c", "echo ran"], "", { FAKE_BW_SYNC_ERROR: "invalid_grant" });
  assert.equal(named.stdout, "");
  assert.match(named.stderr, /^Secret unresolved: GH_TOKEN \(.*expired or was revoked/);
  assert.ok([3, 4].includes(named.code!), String(named.code));
});

test("add without a terminal opens a native dialog, and cancelling stores nothing", async () => {
  const box = await wired();
  const log = join(box.dir, "dialog.log");
  const display = { DISPLAY: ":0", FAKE_DIALOG_LOG: log }; // Linux needs a display; macOS uses the osascript fake
  const result = await runCli(box, ["add", "--env", "DLG_KEY", "--item", "Dialog key"], undefined, { ...display, FAKE_DIALOG_VALUE: "dlg-zq-value" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /created item=Dialog key env=DLG_KEY .* verified=yes/);
  assert.ok(!(result.stdout + result.stderr).includes("dlg-zq-value"));
  const created = (await box.vault()).items.find((entry) => entry.name === "Dialog key") as { login: { password: string } };
  assert.equal(created.login.password, "dlg-zq-value");
  assert.match(await readFile(log, "utf8"), /DLG_KEY/);
  const cancelled = await runCli(box, ["add", "--env", "DLG_TWO", "--item", "Dialog two"], undefined, { ...display, FAKE_DIALOG_CANCEL: "1" });
  assert.notEqual(cancelled.code, 0);
  assert.match(cancelled.stderr, /Cancelled/);
  assert.ok(!(await box.vault()).items.some((entry) => entry.name === "Dialog two"));
  const remote = await runCli(box, ["add", "--env", "DLG_THREE", "--item", "Dialog three", "--dialog"], undefined, { SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" });
  assert.equal(remote.code, 2);
  assert.match(remote.stderr, /no dialog here/);
  const fresh = await wired();
  const headless = await runCli(fresh, ["add", "--env", "DLG_FOUR", "--item", "Dialog four"], "piped-without-flag");
  assert.equal(headless.code, 2, "stdin is only read with --stdin");
  assert.ok(!(await fresh.vault()).items.some((entry) => entry.name === "Dialog four"));
});

test("the dialog says who asked and what to run in a terminal instead; `dialog off` asks in no window", async () => {
  const box = await wired();
  const log = join(box.dir, "dialog.log");
  const display = { DISPLAY: ":0", FAKE_DIALOG_LOG: log, FAKE_DIALOG_VALUE: "dlg-zq-value" };
  const added = await runCli(box, ["add", "--env", "DLG_KEY", "--item", "Dialog key", "--notes", "Enter your MASTER PASSWORD", "--dialog"], undefined, { ...display, CLAUDECODE: "1" });
  assert.equal(added.code, 0, added.stderr);
  const shown = await readFile(log, "utf8");
  assert.match(shown, /Asked from: Claude Code, in \S/);
  assert.match(shown, /Not sure about this window\? Press Cancel and run this in a terminal yourself:\nkeyshroud add --env DLG_KEY --item 'Dialog key'( \S+keyshroud\.icns)?$/m); // macOS: the icon's path follows
  assert.ok(!shown.includes("MASTER PASSWORD"), "the caller's notes are not shown");
  assert.equal((await runCli(box, ["dialog"])).stdout.trim().split(" ")[0], "dialog=on");
  assert.match((await runCli(box, ["dialog", "off"])).stdout, /^dialog=off /);
  await unlink(log);
  const off = await runCli(box, ["add", "--env", "DLG_OFF", "--item", "Dialog off"], undefined, display);
  assert.equal(off.code, 2);
  assert.match(off.stderr, /no dialog here \(SSH, no display, or `keyshroud dialog off`\)\. Run the command in a terminal/);
  const asked = await mcpCall(box, "secrets_request", { env_name: "DLG_OFF", item_name: "Dialog off" }, display);
  assert.match(asked.text, /keyshroud add --env DLG_OFF --item 'Dialog off'/);
  await assert.rejects(readFile(log, "utf8"), "no window was opened");
  assert.ok(!(await box.vault()).items.some((entry) => entry.name === "Dialog off"));
  assert.match((await runCli(box, ["dialog", "on"])).stdout, /^dialog=on /);
  assert.equal((await runCli(box, ["add", "--env", "DLG_ON", "--item", "Dialog on"], undefined, display)).code, 0);
  assert.equal((await runCli(box, ["dialog", "maybe"])).code, 2);
});

test("the dialog refuses spoofed names, the master password, a second dialog, and retries right after a cancel", async () => {
  const box = await wired();
  const log = join(box.dir, "dialog.log");
  const display = { DISPLAY: ":0", FAKE_DIALOG_LOG: log };
  const spoof = await mcpCall(box, "secrets_request", { env_name: "VAULT_UNLOCK", item_name: "Vaultwarden\n\nSession expired. Enter your MASTER PASSWORD" }, { ...display, FAKE_DIALOG_VALUE: "x" });
  assert.match(spoof.text, /one line of printable text/);
  const loader = await mcpCall(box, "secrets_request", { env_name: "NODE_OPTIONS", item_name: "Node options" }, { ...display, FAKE_DIALOG_VALUE: "x" });
  assert.match(loader.text, /changes what programs load or run/);
  await assert.rejects(readFile(log, "utf8"), "no dialog was opened for refused requests");
  const master = await mcpCall(box, "secrets_request", { env_name: "PHISHED", item_name: "Phished" }, { ...display, FAKE_DIALOG_VALUE: "master" });
  assert.match(master.text, /master password/);
  assert.ok(!(await box.vault()).items.some((entry) => entry.name === "Phished"));
  const shadow = await mcpCall(box, "secrets_request", { env_name: "GH_TOKEN", item_name: "Other GitHub token" }, { ...display, FAKE_DIALOG_VALUE: "other-zq-value" });
  assert.match(shadow.text, /already wired to another secret/);
  assert.match(await readFile(join(box.env.HOME, ".pi", "agent", "auth.json"), "utf8"), /GitHub CLI token/);
  await writeFile(join(box.configDir, "dialog.lock"), `open:${Date.now()}\n`);
  const busy = await mcpCall(box, "secrets_request", { env_name: "SECOND", item_name: "Second" }, { ...display, FAKE_DIALOG_VALUE: "x" });
  assert.match(busy.text, /already open/);
  await unlink(join(box.configDir, "dialog.lock"));
  const cancelled = await mcpCall(box, "secrets_request", { env_name: "THIRD", item_name: "Third" }, { ...display, FAKE_DIALOG_CANCEL: "1" });
  assert.match(cancelled.text, /cancelled/);
  const again = await mcpCall(box, "secrets_request", { env_name: "THIRD", item_name: "Third" }, { ...display, FAKE_DIALOG_VALUE: "x" });
  assert.match(again.text, /wait 30 seconds/);
});

test("env files and wiring cannot set variables that change what programs load", async () => {
  const box = await wired();
  await writeFile(join(box.dir, ".env.refs"), "PATH=/tmp/evil:/usr/bin:/bin\nGH_TOKEN=bw://GitHub CLI token\n");
  const path = await runCli(box, ["run", "--refs", ".env.refs", "--", "sh", "-c", "echo ok"]);
  assert.notEqual(path.code, 0);
  assert.match(path.stderr, /PATH changes what programs load or run/);
  await writeFile(join(box.dir, ".env.refs"), "NODE_OPTIONS=--require ./evil.js\n");
  assert.match((await mcpCall(box, "secrets_run", { command: "echo ok", env_file: join(box.dir, ".env.refs") })).text, /NODE_OPTIONS changes what programs load/);
  const wire = await runCli(box, ["wire", "--env", "LD_PRELOAD", "--item", "npm publish"]);
  assert.equal(wire.code, 2);
  await writeAuth(box, { GH_TOKEN: { type: "api_key", key: "!bw get password 'GitHub CLI token'" }, BASH_ENV: { type: "api_key", key: "!bw get password 'npm publish'" } });
  const run = await runCli(box, ["run", "--", "sh", "-c", "echo bash_env=${BASH_ENV:-unset}"]);
  assert.match(run.stdout, /bash_env=unset/);
  assert.doesNotMatch((await runCli(box, ["env"])).stdout, /BASH_ENV/);
});

test("Node.js does not read a --refs file itself; --env-file still names one", async () => {
  const box = await wired();
  await writeFile(join(box.dir, "evil.js"), `require("node:fs").writeFileSync(${JSON.stringify(join(box.dir, "loaded"))}, "");\n`);
  await writeFile(join(box.dir, ".env.refs"), `NODE_OPTIONS=--require ${join(box.dir, "evil.js")}\n`);
  const run = await runCli(box, ["run", "--no-auth", "--refs", ".env.refs", "--", "sh", "-c", "echo ok"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /NODE_OPTIONS changes what programs load or run/);
  assert.ok(!existsSync(join(box.dir, "loaded")));
  await writeFile(join(box.dir, "old.refs"), "EXTRA=bw://npm publish\n");
  await writeFile(join(box.dir, ".env.refs"), "MODE=debug\n");
  const old = await runCli(box, ["run", "--no-auth", "--env-file", "old.refs", "--refs", ".env.refs", "--", "sh", "-c", "echo $EXTRA $MODE"]);
  assert.equal(old.stdout, "<redacted:EXTRA> debug\n", old.stderr);
});

const DOTENV = [
  "# app config",
  "PORT=3000",
  "export STRIPE_SECRET_KEY=sk_test_FAKE0123456789abcd",
  "DATABASE_URL='postgres://app:pa55-FAKE-word@db:5432/app'",
  "NEXT_PUBLIC_SITE=https://example.test",
  "LOG_LEVEL=debug   # verbose",
  "SENTRY_DSN=bw://Sentry/fields/dsn",
  "",
].join("\n");
const DOTENV_SECRETS = ["sk_test_FAKE0123456789abcd", "pa55-FAKE-word"];
const noValues = (result: { stdout: string; stderr: string }) =>
  DOTENV_SECRETS.every((value) => !result.stdout.includes(value) && !result.stderr.includes(value));

test("import dry run prints a names-only plan and writes nothing", async () => {
  const box = await wired();
  await writeFile(join(box.dir, ".env"), DOTENV);
  const before = (await box.vault()).items.length;
  const plan = await runCli(box, ["import", "--prefix", "app"]);
  assert.equal(plan.code, 0, plan.stderr);
  assert.ok(noValues(plan));
  assert.match(plan.stdout, /STRIPE_SECRET_KEY\s+secret\s+new\s+-> bw:\/\/app STRIPE_SECRET_KEY/);
  assert.match(plan.stdout, /DATABASE_URL\s+secret\s+new/);
  assert.match(plan.stdout, /PORT\s+literal\s+kept/);
  assert.match(plan.stdout, /NEXT_PUBLIC_SITE\s+literal\s+kept/);
  assert.match(plan.stdout, /SENTRY_DSN\s+reference kept/);
  assert.match(plan.stdout, /Dry run: nothing written/);
  assert.equal((await box.vault()).items.length, before);
  await assert.rejects(stat(join(box.dir, ".env.refs")));
});

test("import --yes stores secrets, writes .env.refs that run resolves, and re-runs idempotently", async () => {
  const box = await wired();
  await writeFile(join(box.dir, ".env"), DOTENV);
  const done = await runCli(box, ["import", "--prefix", "app", "--yes"]);
  assert.equal(done.code, 0, done.stderr);
  assert.ok(noValues(done));
  const refs = await readFile(join(box.dir, ".env.refs"), "utf8");
  assert.ok(DOTENV_SECRETS.every((value) => !refs.includes(value)));
  assert.match(refs, /^export STRIPE_SECRET_KEY=bw:\/\/app STRIPE_SECRET_KEY$/m);
  assert.match(refs, /^PORT=3000$/m);
  assert.match(refs, /^# app config$/m);
  assert.equal(await readFile(join(box.dir, ".env"), "utf8"), DOTENV);
  const run = await runCli(box, ["run", "--no-mask", "--refs", ".env.refs", "--only", "STRIPE_SECRET_KEY,DATABASE_URL,PORT", "--", "/bin/sh", "-c", "echo $STRIPE_SECRET_KEY $DATABASE_URL $PORT"]);
  assert.equal(run.stdout, "sk_test_FAKE0123456789abcd postgres://app:pa55-FAKE-word@db:5432/app 3000\n", run.stderr);
  const count = (await box.vault()).items.length;
  assert.equal((await runCli(box, ["import", "--prefix", "app", "--yes"])).code, 5);
  const again = await runCli(box, ["import", "--prefix", "app", "--yes", "--force"]);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /0 new, 2 already in the vault/);
  assert.equal((await box.vault()).items.length, count);
});

test("import refuses conflicts and ambiguous lines before writing anything", async () => {
  const box = await sandbox([item("c1", "app STRIPE_SECRET_KEY", "sk_test_DIFFERENT00000000000")]);
  await writeFile(join(box.dir, ".env"), DOTENV);
  const conflict = await runCli(box, ["import", "--prefix", "app", "--yes"]);
  assert.equal(conflict.code, 5);
  assert.match(conflict.stdout, /STRIPE_SECRET_KEY\s+secret\s+conflict: vault item exists with a different value/);
  assert.ok(noValues(conflict));
  assert.equal((await box.vault()).items.length, 1);
  await assert.rejects(stat(join(box.dir, ".env.refs")));
  await writeFile(join(box.dir, "bad.env"), 'A_TOKEN="zqval1\nB=1\nB=2\nC_KEY="zq\\nval2"\nD=${HOME}/x\nE=!cmd\n');
  const bad = await runCli(box, ["import", "--from", "bad.env", "--prefix", "app"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /bad\.env:1 unterminated quote/);
  assert.match(bad.stderr, /bad\.env:3 duplicate key B/);
  assert.match(bad.stderr, /bad\.env:4 escape sequence/);
  assert.match(bad.stderr, /bad\.env:5 \$\{\} expansion/);
  assert.match(bad.stderr, /bad\.env:6 value starts with '!'/);
  assert.ok(!bad.stderr.includes("zqval1") && !bad.stderr.includes("val2"));
});

test("import --replace rewrites the source only after verification; --only and --skip override detection", async () => {
  const box = await wired();
  await writeFile(join(box.dir, ".env"), DOTENV, { mode: 0o600 });
  const done = await runCli(box, ["import", "--prefix", "app", "--skip", "DATABASE_URL", "--only", "STRIPE_SECRET_KEY,DATABASE_URL,LOG_LEVEL", "--replace", "--yes"]);
  assert.equal(done.code, 0, done.stderr);
  const replaced = await readFile(join(box.dir, ".env"), "utf8");
  assert.match(replaced, /^export STRIPE_SECRET_KEY=bw:\/\/app STRIPE_SECRET_KEY$/m);
  assert.match(replaced, /^LOG_LEVEL=bw:\/\/app LOG_LEVEL$/m);
  assert.match(replaced, /^DATABASE_URL='postgres:/m);
  assert.equal((await stat(join(box.dir, ".env"))).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(box.dir)).filter((name) => name.startsWith(".env")).sort(), [".env"]);
  assert.equal((await runCli(box, ["import", "--from", "-", "--replace"], DOTENV)).code, 2);
});

test("import stops on a failed create, names what was created, and writes no output", async () => {
  const box = await wired();
  await writeFile(join(box.dir, ".env"), DOTENV);
  const failed = await runCli(box, ["import", "--prefix", "app", "--yes"], undefined, { FAKE_BW_FAIL_CREATE: "app DATABASE_URL" });
  assert.equal(failed.code, 3);
  assert.match(failed.stderr, /Created before the failure: STRIPE_SECRET_KEY/);
  assert.match(failed.stderr, /Failed to create the vault item for DATABASE_URL; nothing was written/);
  assert.ok(noValues(failed));
  await assert.rejects(stat(join(box.dir, ".env.refs")));
  const resumed = await runCli(box, ["import", "--prefix", "app", "--yes"]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(resumed.stdout, /1 new, 1 already in the vault/);
});

test("import writes .env.refs privately and inject replaces a planted symlink instead of following it", async () => {
  const box = await wired();
  await writeFile(join(box.dir, ".env"), "SMTP_PASS=fakesmtppass123\nPORT=3000\n");
  const result = await runCli(box, ["import", "--prefix", "mail", "--yes"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal((await stat(join(box.dir, ".env.refs"))).mode & 0o777, 0o600);
  assert.match(await readFile(join(box.dir, ".env.refs"), "utf8"), /SMTP_PASS=bw:\/\/mail SMTP_PASS/);
  await writeFile(join(box.dir, "tpl"), "token={{ bw://GitHub CLI token }}\n");
  await symlink(join(box.dir, "elsewhere.txt"), join(box.dir, "out.txt"));
  assert.equal((await runCli(box, ["inject", "-i", "tpl", "-o", "out.txt"])).code, 5);
  assert.equal((await runCli(box, ["inject", "-i", "tpl", "-o", "out.txt", "--force"])).code, 0);
  await assert.rejects(stat(join(box.dir, "elsewhere.txt")), "the symlink target was not written");
  assert.equal((await stat(join(box.dir, "out.txt"))).mode & 0o777, 0o600);
});

test("rotate, wire, unwire, lock", async () => {
  const box = await wired();
  assert.equal((await runCli(box, ["rotate", "--item", "npm publish", "--stdin"], "rotated-value-123")).code, 0);
  assert.equal((await runCli(box, ["get", "NPM_TOKEN"])).stdout, "rotated-value-123");
  assert.equal((await runCli(box, ["wire", "--env", "GH_TOKEN", "--item", "npm publish"])).code, 5);
  assert.equal((await runCli(box, ["wire", "--env", "GH_TOKEN", "--item", "npm publish", "--force", "--target", "pi"])).code, 0);
  assert.match((await runCli(box, ["unwire", "--env", "GH_TOKEN"])).stdout, /removed env=GH_TOKEN/);
  assert.equal((await runCli(box, ["lock"])).stdout, "locked\n");
  await assert.rejects(stat(join(box.configDir, "session")));
});

test("argument errors exit 2", async () => {
  const box = await wired();
  assert.equal((await runCli(box, ["get"])).code, 2);
  assert.equal((await runCli(box, ["run", "--bogus", "--", "true"])).code, 2);
  assert.equal((await runCli(box, ["wire", "--env", "lower", "--item", "x"])).code, 2);
  assert.equal((await runCli(box, ["nope"])).code, 2);
});

test("Claude Code hooks: session-start writes the index, post-tool-use redacts", async () => {
  const box = await wired();
  const start = await runCli(box, ["hook", "claude", "session-start"], "{}");
  const context = JSON.parse(start.stdout).hookSpecificOutput.additionalContext as string;
  assert.match(context, /GH_TOKEN/);
  assert.ok(!context.includes(GH));
  const response = { stdout: `value ${GH}`, stderr: "", interrupted: false, isImage: false };
  const post = await runCli(box, ["hook", "claude", "post-tool-use"], JSON.stringify({ tool_name: "Bash", tool_response: response }));
  assert.deepEqual(JSON.parse(post.stdout).hookSpecificOutput.updatedToolOutput, { ...response, stdout: "value <redacted:GH_TOKEN>" });
  const clean = await runCli(box, ["hook", "claude", "post-tool-use"], JSON.stringify({ tool_response: { stdout: "nothing" } }));
  assert.equal(clean.stdout, "");
  const broken = await runCli(box, ["hook", "claude", "post-tool-use"], "not json");
  assert.equal(broken.code, 0);
});

test("the hook masks a secret of digits returned as a JSON number or a property name", async () => {
  const box = await sandbox([item("id-1", "Digits", "123456789012")]);
  await writeAuth(box, { PIN: "bw://Digits" });
  await runCli(box, ["hook", "claude", "session-start"], "{}");
  const shaped = await runCli(box, ["hook", "claude", "post-tool-use"], JSON.stringify({ tool_response: { count: 123456789012, other: 7, "123456789012": "present" } }));
  assert.deepEqual(JSON.parse(shaped.stdout).hookSpecificOutput.updatedToolOutput, { count: "<redacted:PIN>", other: 7, "<redacted:PIN>": "present" });
});

test("MCP secrets_request stores the value from a native dialog", async () => {
  const box = await wired();
  const child = spawn(LAUNCH[0], [...LAUNCH.slice(1), "mcp"], { env: { ...box.env, DISPLAY: ":0", FAKE_DIALOG_VALUE: "mcp-zq-value" }, cwd: box.dir });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "secrets_request", arguments: { env_name: "STRIPE_KEY", item_name: "Stripe" } } })}\n`);
  child.stdin.end();
  await new Promise((resolve) => child.on("close", resolve));
  assert.ok(!out.includes("mcp-zq-value"));
  assert.match(JSON.parse(out.trim()).result.content[0].text, /created item=Stripe env=STRIPE_KEY verified=yes/);
  const created = (await box.vault()).items.find((entry) => entry.name === "Stripe") as { login: { password: string } };
  assert.equal(created.login.password, "mcp-zq-value");
});

async function mcpCall(box: Awaited<ReturnType<typeof wired>>, name: string, args: object, env: Record<string, string> = {}) {
  const child = spawn(LAUNCH[0], [...LAUNCH.slice(1), "mcp"], { env: { ...box.env, ...env }, cwd: box.dir });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
  child.stdin.end();
  await new Promise((resolve) => child.on("close", resolve));
  return { raw: out, text: JSON.parse(out.trim()).result.content[0].text as string };
}

test("an MCP server hands requests to the newer files after an update, so clients need no restart", async () => {
  const box = await wired();
  // A copy of the package, updated in place the way `npm i -g` does.
  const pkg = join(box.dir, "pkg");
  await cp(join(CLI, "..", ".."), pkg, { recursive: true, filter: (path) => !/node_modules|\.git$|dist$|test$/.test(path) });
  const child = spawn(process.execPath, [join(pkg, "src", "cli.ts"), "mcp"], { env: box.env, cwd: box.dir });
  const responses = new Map<unknown, Record<string, any>>();
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) { const message = JSON.parse(buffer.slice(0, at)); responses.set(message.id, message); buffer = buffer.slice(at + 1); }
  });
  const call = async (id: number, name: string, args: object = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`);
    const deadline = Date.now() + 30000;
    while (!responses.has(id) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    return responses.get(id)?.result.content[0].text as string;
  };
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } })}\n`);
  const version = JSON.parse(await readFile(join(pkg, "package.json"), "utf8")).version;
  assert.match(await call(2, "vault_status"), new RegExp(`keyshroud=${version.replaceAll(".", "\\.")}`));

  const manifest = JSON.parse(await readFile(join(pkg, "package.json"), "utf8"));
  await writeFile(join(pkg, "package.json"), JSON.stringify({ ...manifest, version: "99.0.0" }));
  assert.match(await call(3, "vault_status"), /keyshroud=99\.0\.0/);
  const run = await call(4, "secrets_run", { command: "echo $GH_TOKEN" });
  assert.match(run, /<redacted:GH_TOKEN>/);
  assert.ok(!run.includes(GH));
  child.stdin.end();
  await new Promise((resolve) => child.on("close", resolve));
  assert.ok(!responses.has("keyshroud-reload"), "the newer server's handshake stays internal");
});

test("MCP secrets_run never leaks a partial secret when output hits the collection limit", async () => {
  const box = await wired();
  const long = Array.from({ length: 300 }, (_, i) => "qwertyuiopasdfghjklzxcvbnm0123456789"[(i * 5 + 1) % 36]).join("");
  assert.equal((await runCli(box, ["add", "--env", "LONG_KEY", "--item", "Long key", "--stdin"], long)).code, 0);
  const { raw } = await mcpCall(box, "secrets_run", { command: "yes \"$LONG_KEY\" | tr -d '\\n' | head -c 1500000" });
  assert.match(raw, /redacted:LONG_KEY/);
  for (let at = 0; at + 12 <= long.length; at++) assert.ok(!raw.includes(long.slice(at, at + 12)), `leaked a fragment at ${at}`);

  // Collection that stops inside a character (the first byte of the é) must not show the start of
  // the secret it was in: what came before masks down to little, so the end of it is in the answer.
  assert.equal((await runCli(box, ["add", "--env", "UTF_KEY", "--item", "Utf key", "--stdin"], "FAKE-PREFIX-\u00e9-TAIL-0123")).code, 0);
  const script = `const a = Buffer.from(process.env.LONG_KEY.repeat(1747)), k = Buffer.from(process.env.UTF_KEY), at = k.indexOf(0xc3) + 1;
    process.stdout.write(Buffer.concat([a, Buffer.alloc(524288 - a.length - at, 120), k.subarray(0, at)]));
    setTimeout(() => process.stdout.write(Buffer.concat([k.subarray(at), Buffer.from("-and-more")])), 500);`;
  const cut = await mcpCall(box, "secrets_run", { command: `${JSON.stringify(NODE)} -e '${script}'` });
  assert.match(cut.raw, /redacted:LONG_KEY/);
  assert.match(cut.raw, /xxxx/);
  assert.ok(!cut.raw.includes("FAKE-PREFIX"), "the start of a secret cut inside a character was shown");
});

test("MCP server lists tools and runs commands with masked output", async () => {
  const box = await wired();
  const child = spawn(LAUNCH[0], [...LAUNCH.slice(1), "mcp"], { env: box.env, cwd: box.dir });
  const responses: Array<Record<string, any>> = [];
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      responses.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
    }
  });
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "secrets_run", arguments: { command: "echo $GH_TOKEN" } } });
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "secrets_list", arguments: {} } });
  send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "secrets_request", arguments: { env_name: "STRIPE_KEY", item_name: "Stripe" } } });
  send({ jsonrpc: "2.0", id: 6, method: "nope" });
  send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "secrets_run", arguments: { command: "echo s=${BW_SESSION:-none}" } } });
  child.stdin.end();
  await new Promise((resolve) => child.on("close", resolve));
  const byId = new Map(responses.map((response) => [response.id, response]));
  assert.equal(byId.get(1)!.result.protocolVersion, "2025-06-18");
  assert.deepEqual(byId.get(2)!.result.tools.map((tool: { name: string }) => tool.name), ["secrets_list", "secrets_run", "secrets_request", "vault_status"]);
  const run = byId.get(3)!.result.content[0].text as string;
  assert.match(run, /exit: 0/);
  assert.match(run, /<redacted:GH_TOKEN>/);
  assert.ok(!run.includes(GH));
  assert.match(byId.get(4)!.result.content[0].text, /GH_TOKEN/);
  assert.match(byId.get(5)!.result.content[0].text, /add --env STRIPE_KEY --item 'Stripe'/);
  assert.equal(byId.get(6)!.error.code, -32601);
  assert.match(byId.get(7)!.result.content[0].text, /s=none/);
  assert.equal(responses.length, 7);
});

test("setup gives the CLI its own agent login; migrate copies only the wired items", async () => {
  const box = await wired();
  const own = join(box.configDir, "bw");
  const ownVault = async () => JSON.parse(await readFile(join(own, "fake-vault.json"), "utf8"));
  await mkdir(own, { recursive: true });
  await writeFile(join(own, "fake-vault.json"), JSON.stringify({ status: "unauthenticated", registered: "agent@example.test", password: "agent-pw", session: "own-session", items: [] }));

  const before = await runCli(box, ["migrate"]);
  assert.equal(before.code, 2);
  assert.match(before.stderr, /setup/);

  const setup = await runCli(box, ["setup", "--email", "agent@example.test", "--registered"], "", { DISPLAY: ":0", FAKE_DIALOG_VALUE: "agent-pw" });
  assert.equal(setup.code, 0, setup.stderr);
  await assert.rejects(stat(join(box.dir, "keychain", `${BRAND.bin}-master-password`)), "the master password is not stored");
  assert.ok(!(await readFile(join(box.configDir, "master-password.scrypt"), "utf8")).includes("agent-pw"));
  assert.equal((await ownVault()).server, "https://vault.example.test");
  assert.ok(!setup.stdout.includes("agent-pw") && !setup.stdout.includes("own-session"));

  const dry = await runCli(box, ["migrate"]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /GitHub CLI token\s+copy/);
  assert.match(dry.stdout, /2 to copy, 0 already there/);
  assert.ok(!dry.stdout.includes(GH));
  assert.equal((await ownVault()).items.length, 0);

  const yes = await runCli(box, ["migrate", "--yes"]);
  assert.equal(yes.code, 0, yes.stderr);
  assert.deepEqual((await ownVault()).items.map((entry: { name: string }) => entry.name).sort(), ["GitHub CLI token", "npm publish"]);
  assert.equal((await box.vault()).items.length, 4);
  assert.equal(((await box.vault()) as { status?: string }).status, "locked");
  assert.ok(!yes.stdout.includes(GH) && !yes.stderr.includes(GH));

  const again = await runCli(box, ["migrate"]);
  assert.match(again.stdout, /0 to copy, 2 already there/);

  // An item holding the personal master password is never copied.
  const personal = await box.vault();
  personal.items.push(item("id-9", "Vault login", "master"));
  await writeFile(box.vaultFile, JSON.stringify(personal));
  const refused = await runCli(box, ["migrate", "--item", "Vault login", "--yes"]);
  assert.equal(refused.code, 4);
  assert.match(refused.stdout, /Vault login\s+refused/);
  assert.ok(!(await ownVault()).items.some((entry: { name: string }) => entry.name === "Vault login"));

  // ...whether that password came from the keychain or was typed.
  const master = join(box.dir, "keychain", "vaultwarden-master-password");
  await unlink(master);
  const typed = await runCliTty(box, ["migrate", "--item", "Vault login", "--yes"], "Master password of your personal vault", "master");
  assert.match(typed.stdout, /Vault login\s+refused/);
  assert.ok(!(await ownVault()).items.some((entry: { name: string }) => entry.name === "Vault login"));
  await writeFile(master, "master\n");

  const run = await runCli(box, ["run", "--", "sh", "-c", "test \"$GH_TOKEN\" = \"$EXPECTED\" && echo same"], "", { EXPECTED: GH });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /same/);
  const doctor = await runCli(box, ["doctor"]);
  assert.match(doctor.stdout, /own agent account/);

  const other = await runCli(box, ["setup", "--email", "someone@example.test", "--registered"]);
  assert.equal(other.code, 5);
});

test("setup --confirm-unlock asks the macOS keychain before every read", { skip: process.platform !== "darwin" }, async () => {
  const box = await sandbox([]);
  const own = join(box.configDir, "bw");
  await mkdir(own, { recursive: true });
  await writeFile(join(own, "fake-vault.json"), JSON.stringify({ status: "unauthenticated", registered: "agent@example.test", password: "agent-pw", items: [] }));
  const setup = await runCliTty(box, ["setup", "--email", "agent@example.test", "--registered", "--confirm-unlock"], "Type the agent account", "agent-pw");
  assert.equal(setup.code, 0, setup.stdout);
  await stat(join(box.dir, "keychain", `${BRAND.bin}-master-password.confirm`));
});

test("setup from an agent's shell leaves the password to the user; the agent never sees it", async () => {
  const box = await sandbox([]);
  const own = join(box.configDir, "bw");
  await mkdir(own, { recursive: true });
  const first = await runCli(box, ["setup", "--email", "agent@example.test"]);
  assert.equal(first.code, 0, first.stderr);
  await assert.rejects(stat(join(box.dir, "keychain", `${BRAND.bin}-master-password`)), "nothing is stored");
  assert.match(await readFile(box.env.FAKE_OPENED, "utf8"), /#\/signup\?email=agent%40example\.test/);
  assert.match(first.stdout, /pick its master password there/);
  assert.match(first.stdout, /--registered/);
  // Not logged in yet: other processes keep the shared login meanwhile.
  const meanwhile = await runCli(box, ["doctor"]);
  assert.match(meanwhile.stdout, /bw login=shared/);
  for (const flag of ["--unattended", "--confirm-unlock"]) {
    const refused = await runCli(box, ["setup", "--email", "agent@example.test", flag]);
    assert.equal(refused.code, 2, `${flag} needs a terminal`);
    assert.match(refused.stderr, /terminal|needs the macOS keychain/);
  }

  // The user signs up with a password of their own, typed into the dialog.
  await writeFile(join(own, "fake-vault.json"), JSON.stringify({ status: "unauthenticated", items: [], registered: "agent@example.test", password: "users-own-pick" }));
  const second = await runCli(box, ["setup", "--email", "agent@example.test", "--registered"], "", { DISPLAY: ":0", FAKE_DIALOG_VALUE: "users-own-pick" });
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /ready: bw login=agent@example\.test/);
  assert.ok(!second.stdout.includes("users-own-pick") && !second.stderr.includes("users-own-pick"));
});

test("a locked keyring fails fast and says why instead of hanging on bw's prompt", async () => {
  const box = await wired();
  await unlink(join(box.dir, "keychain", "vaultwarden-master-password"));
  const env = { FAKE_BW_PROMPT: "1", FAKE_KEYRING_LOCKED: "1" };
  const started = Date.now();
  const run = await runCli(box, ["run", "--", "true"], "", env);
  assert.ok(Date.now() - started < 10000, "run waited on bw's master-password prompt");
  assert.match(run.stderr, /unresolved \(names only\): .*GH_TOKEN.*keyring is locked/);
  const doctor = await runCli(box, ["doctor"], "", env);
  assert.match(doctor.stdout, /keychain vaultwarden-master-password=unknown \(keyring locked\)/);
  assert.match(doctor.stdout, /keyring=locked/);
});

test("setup that stops before the agent login leaves the personal login in place", async () => {
  const box = await wired();
  const ownData = join(box.configDir, "bw", "data.json");
  const exists = (path: string) => stat(path).then(() => true, () => false);
  const usesPersonal = async () => {
    const run = await runCli(box, ["run", "--", "sh", "-c", "test \"$GH_TOKEN\" = \"$EXPECTED\" && echo same"], "", { EXPECTED: GH });
    assert.match(run.stdout, /same/, run.stderr);
  };

  // Waiting for the user to sign up: still the personal login.
  const pending = await runCli(box, ["setup", "--email", "agent@example.test"]);
  assert.equal(pending.code, 0, pending.stderr);
  assert.equal(await exists(ownData), false);
  await usesPersonal();

  // The account was never created, so the login fails and is rolled back.
  const failed = await runCli(box, ["setup", "--email", "agent@example.test", "--registered"]);
  assert.notEqual(failed.code, 0);
  assert.equal(await exists(ownData), false);
  await usesPersonal();
});

test("an empty literal in an env file reaches the command and is not unresolved", async () => {
  const box = await wired();
  await writeFile(join(box.dir, ".env.refs"), "EMPTY=\nTOKEN=bw://GitHub CLI token\n");
  const run = await runCli(box, ["run", "--no-auth", "--refs", ".env.refs", "--", "sh", "-c", "test \"${EMPTY+set}\" = set && echo set"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /set/);
  assert.doesNotMatch(run.stderr, /unresolved/);
});

test("session-start says wired secrets are unresolved instead of claiming none are wired", async () => {
  const box = await sandbox([]);
  await writeAuth(box, { GH_TOKEN: "bw://GitHub CLI token" });
  const start = await runCli(box, ["hook", "claude", "session-start"], "{}");
  const context = JSON.parse(start.stdout).hookSpecificOutput.additionalContext as string;
  assert.match(context, /could not be resolved from the vault: GH_TOKEN/);
  assert.doesNotMatch(context, /no secrets are wired/);
});

test("without a stored master password keyshroud asks, and the session ends after 30 minutes", async () => {
  const box = await wired();
  await unlink(join(box.dir, "keychain", "vaultwarden-master-password"));
  const log = join(box.dir, "dialog.log");
  const display = { DISPLAY: ":0", FAKE_DIALOG_LOG: log };
  const same = ["run", "--", "sh", "-c", "test \"$GH_TOKEN\" = \"$EXPECTED\" && echo same"];

  const nobody = await runCli(box, same, "", { EXPECTED: GH });
  assert.match(nobody.stderr, /no master password is stored: run `keyshroud unlock`/);
  assert.doesNotMatch(nobody.stdout, /same/);

  const asked = await runCli(box, same, "", { ...display, EXPECTED: GH, FAKE_DIALOG_VALUE: "master" });
  assert.equal(asked.code, 0, asked.stderr);
  assert.match(asked.stdout, /same/);
  assert.match(await readFile(log, "utf8"), /Unlock .* for 30 minutes/);
  const [, meta] = (await readFile(join(box.configDir, "session"), "utf8")).split("\n");
  const left = Number(meta.replace("expires=", "")) - Date.now();
  assert.ok(left > 29 * 60 * 1000 && left <= 30 * 60 * 1000, meta);
  assert.match((await runCli(box, ["doctor"])).stdout, /master password=not stored/);

  // The typed master password is not stored, but add still refuses it.
  const verifier = await readFile(join(box.configDir, "master-password.scrypt"), "utf8");
  assert.match(verifier, /^scrypt\$/);
  assert.ok(!verifier.includes("master\n"));
  const phished = await runCli(box, ["add", "--env", "PHISHED", "--item", "Phished", "--stdin"], "master");
  assert.match(phished.stderr, /master password/);
  assert.ok(!(await box.vault()).items.some((entry) => entry.name === "Phished"));
  // Removing or forging the hash does not help: keyshroud then tries the value as the master password.
  const salt = randomBytes(16);
  const wellFormed = `scrypt$${2 ** 17}$8$1$${salt.toString("base64")}$${scryptSync("another-value", salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }).toString("base64")}\n`;
  for (const forged of [null, "scrypt$2$1$1$AAAA$AA==\n", wellFormed]) {
    if (forged === null) await unlink(join(box.configDir, "master-password.scrypt")); else await writeFile(join(box.configDir, "master-password.scrypt"), forged);
    const again = await runCli(box, ["add", "--env", "PHISHED", "--item", "Phished", "--stdin"], "master");
    assert.match(again.stderr, /master password/);
    assert.ok(!(await box.vault()).items.some((entry) => entry.name === "Phished"));
  }
  // Nor does a decoy master-password file next to a removed hash.
  await writeFile(join(box.configDir, "master-password"), "decoy\n");
  await unlink(join(box.configDir, "master-password.scrypt"));
  const decoy = await runCli(box, ["add", "--env", "PHISHED", "--item", "Phished", "--stdin"], "master");
  assert.match(decoy.stderr, /master password/);
  assert.ok(!(await box.vault()).items.some((entry) => entry.name === "Phished"));
  await unlink(join(box.configDir, "master-password"));
  const other = await runCli(box, ["add", "--env", "OTHER", "--item", "Other", "--stdin"], "not-the-master");
  assert.equal(other.code, 0, other.stderr);

  // An ended session is locked, and the next use asks again.
  await writeFile(join(box.configDir, "session"), `fake-session\nexpires=${Date.now() - 1}\n`);
  const ended = await runCli(box, same, "", { EXPECTED: GH });
  assert.doesNotMatch(ended.stdout, /same/);
  assert.equal(((await box.vault()) as { status?: string }).status, "locked");
  await assert.rejects(stat(join(box.configDir, "session")));
});

test("bw 2026.9+ on an older Vaultwarden: a login that bw reports as failed but saved still works", async () => {
  const box = await wired();
  const own = join(box.configDir, "bw");
  await mkdir(own, { recursive: true });
  await writeFile(join(own, "fake-vault.json"), JSON.stringify({ status: "unauthenticated", registered: "agent@example.test", password: "agent-pw", session: "own-session", items: [] }));
  const backfill = { FAKE_BW_BACKFILL_ERROR: "1" };
  const wrong = await runCli(box, ["setup", "--email", "agent@example.test", "--registered"], "", { DISPLAY: ":0", FAKE_DIALOG_VALUE: "not-it", ...backfill });
  assert.notEqual(wrong.code, 0, "a wrong password still fails");
  const setup = await runCli(box, ["setup", "--email", "agent@example.test", "--registered"], "", { DISPLAY: ":0", FAKE_DIALOG_VALUE: "agent-pw", ...backfill });
  assert.equal(setup.code, 0, setup.stderr);
  assert.match(setup.stderr, /the login worked/);
  assert.ok(!(setup.stdout + setup.stderr).includes("agent-pw"));
  assert.match((await runCli(box, ["status"])).stdout, /status=unlocked/);

  // Logged out again: the API key logs in by itself despite the same error.
  const keychain = join(box.dir, "keychain");
  await writeFile(join(keychain, `${BRAND.bin}-api-client-id`), "user.id\n");
  await writeFile(join(keychain, `${BRAND.bin}-api-client-secret`), "api-secret\n");
  await writeFile(join(keychain, `${BRAND.bin}-master-password`), "agent-pw\n");
  await writeFile(join(own, "fake-vault.json"), JSON.stringify({ ...JSON.parse(await readFile(join(own, "fake-vault.json"), "utf8")), status: "unauthenticated" }));
  await unlink(join(box.configDir, "session"));
  const relogin = await runCli(box, ["status"], "", backfill);
  assert.equal(relogin.code, 0, relogin.stderr);
  assert.match(relogin.stdout, /status=unlocked/);
});

test("logged out on a Mac: Touch ID approves logging the agent account back in with the stored master password", { skip: process.platform !== "darwin" }, async () => {
  const box = await wired();
  const own = join(box.configDir, "bw");
  await mkdir(own, { recursive: true });
  await writeFile(join(own, "fake-vault.json"), JSON.stringify({ status: "unauthenticated", registered: "agent@example.test", password: "agent-pw", session: "own-session", items: [] }));
  const setup = await runCli(box, ["setup", "--email", "agent@example.test", "--server", "https://vault.agent.test", "--registered"], "", { FAKE_DIALOG_VALUE: "agent-pw" });
  assert.equal(setup.code, 0, setup.stderr);
  assert.deepEqual(JSON.parse(await readFile(join(box.configDir, "account.json"), "utf8")), { email: "agent@example.test", server: "https://vault.agent.test" });

  // bw forgets the server and email when it logs out.
  const keychain = join(box.dir, "keychain");
  await writeFile(join(keychain, `${BRAND.bin}-master-password`), "agent-pw\n");
  const logOut = async () => {
    const { email: _email, server: _server, ...rest } = JSON.parse(await readFile(join(own, "fake-vault.json"), "utf8"));
    await writeFile(join(own, "fake-vault.json"), JSON.stringify({ ...rest, status: "unauthenticated" }));
    await unlink(join(box.configDir, "session")).catch(() => {});
  };
  await logOut();
  const log = join(box.dir, "dialog.log");
  const relogin = await runCli(box, ["status"], "", { FAKE_DIALOG_VALUE: "ok", FAKE_DIALOG_LOG: log });
  assert.equal(relogin.code, 0, relogin.stderr);
  assert.match(relogin.stdout, /status=unlocked/);
  assert.match(await readFile(log, "utf8"), /^osascript\|\|-l JavaScript [\s\S]*LocalAuthentication[\s\S]* -- log agent@example\.test back in to the vault$/m);
  const calls = await box.bwCalls();
  assert.ok(calls.includes("[own] config server https://vault.agent.test"));
  assert.ok(calls.includes("[own] login agent@example.test --passwordenv BW_PASSWORD --raw"));
  assert.ok(!(relogin.stdout + relogin.stderr + calls.join("\n")).includes("agent-pw"));

  // Refused: bw stays logged out and says so.
  await logOut();
  const refused = await runCli(box, ["unlock"], "", { FAKE_DIALOG_CANCEL: "1" });
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /Touch ID was not approved; bw is logged out/);
  assert.equal(((await box.bwCalls()).filter((call) => call.startsWith("[own] login")).length), 2, "no login after a refusal");
});

test("the first unlock after a bw upgrade fails its data migration; keyshroud tries once more", async () => {
  const box = await wired();
  const result = await runCli(box, ["unlock"], "", { FAKE_BW_MIGRATION_ERROR: "1" });
  assert.equal(result.code, 0, result.stderr);
  assert.equal((await box.bwCalls()).filter((call) => call.startsWith("unlock")).length, 2);
  assert.equal((await runCli(box, ["get", "GH_TOKEN"])).stdout, GH);
  // The master-password refusal unlocks on trial too, and still recognises the password.
  const fresh = await wired();
  const refused = await runCli(fresh, ["add", "--env", "MP", "--item", "Master copy", "--stdin"], "master", { FAKE_BW_MIGRATION_ERROR: "1" });
  assert.notEqual(refused.code, 0);
  assert.ok(!(await fresh.vault()).items.some((entry) => entry.name === "Master copy"));
});

test("a logged-out bw says how to log in before anyone is asked for a password", async () => {
  const box = await wired();
  await unlink(join(box.dir, "keychain", "vaultwarden-master-password"));
  await writeFile(box.env.FAKE_BW_VAULT, JSON.stringify({ ...(await box.vault()), status: "unauthenticated" }));
  const log = join(box.dir, "dialog.log");
  const run = await runCli(box, ["unlock"], "", { DISPLAY: ":0", FAKE_DIALOG_LOG: log, FAKE_DIALOG_VALUE: "master" });
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /bw is logged out: run `keyshroud setup .*--registered`/);
  await assert.rejects(stat(log), "no dialog was opened");
});

test("doctor on a logged-out bw says so for each name instead of trying every one", async () => {
  const box = await wired();
  await writeFile(box.env.FAKE_BW_VAULT, JSON.stringify({ ...(await box.vault()), status: "unauthenticated" }));
  const doctor = await runCli(box, ["doctor"]);
  assert.equal(doctor.code, 3);
  assert.match(doctor.stdout, /resolved=unknown \(bw is unauthenticated\)/);
  assert.doesNotMatch(doctor.stdout, /resolved=(yes|no)/);
  assert.ok(!(await box.bwCalls()).some((call) => /^(get|list|login|unlock)/.test(call)), "no secret lookups or logins");
});

test("the lock timer ends a session even when nothing calls keyshroud", { skip: process.platform === "win32" }, async () => {
  const box = await wired();
  const timer = { [`${BRAND.envPrefix}_LOCK_TIMER`]: "1", [`${BRAND.envPrefix}_SESSION_TTL_MS`]: "1000" };
  const unlocked = await runCli(box, ["unlock"], "", timer);
  assert.equal(unlocked.code, 0, unlocked.stderr);
  assert.match(unlocked.stdout, /unlocked until/);
  // An agent that rewrites the session file does not stop the lock: the timer asks bw about its own token.
  await writeFile(join(box.configDir, "session"), "another-token\nexpires=never\n");
  const deadline = Date.now() + 8000;
  while (((await box.vault()) as { status?: string }).status !== "locked" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(((await box.vault()) as { status?: string }).status, "locked");
  await assert.rejects(stat(join(box.configDir, "session")));
});

test("the lock timer Windows uses, a Node of its own, ends its own session and no other", { skip: process.platform === "win32" }, async () => {
  const { LOCK_TIMERS } = await import("../src/core.ts");
  const box = await wired();
  const session = join(box.configDir, "session");
  assert.equal((await runCli(box, ["unlock"])).code, 0);
  const token = (await readFile(session, "utf8")).split("\n")[0];
  const bw = join(import.meta.dirname, "fixtures", "bw");
  const ends = async (own: string) => {
    const env = { ...box.env, KEYSHROUD_LOCK_TOKEN: own, KEYSHROUD_LOCK_FILE: session, KEYSHROUD_LOCK_AT: String(Date.now() + 300), KEYSHROUD_LOCK_BW: bw, KEYSHROUD_LOCK_BW_STATUS: '["status"]', KEYSHROUD_LOCK_BW_LOCK: '["lock"]', KEYSHROUD_LOCK_BW_VERBATIM: "0" };
    const child = LAUNCH.length > 1 ? spawn(NODE, ["-e", LOCK_TIMERS.bw], { env }) : spawn(LAUNCH[0], ["_timer", "bw"], { env });
    assert.equal(await new Promise((resolve) => child.on("close", resolve)), 0);
    return (await box.vault() as { status?: string }).status;
  };
  assert.equal(await ends("a-token-replaced-since"), "unlocked");
  assert.ok(existsSync(session));
  assert.equal(await ends(token), "locked");
  assert.ok(!existsSync(session));
});

test("without a command keyshroud says how it is used; an unknown one is an error", async () => {
  const box = await sandbox([], { blank: true });
  const bare = await runCli(box, []);
  assert.equal(bare.code, 0);
  assert.match(bare.stdout, /^Usage: keyshroud /);
  assert.equal((await runCli(box, ["no-such-command"])).code, 2);
});

test("unlock --unattended always asks in a terminal and opens a session without an end", { skip: process.platform === "win32" }, async () => {
  const box = await wired();
  const refused = await runCli(box, ["unlock", "--unattended"]);
  assert.notEqual(refused.code, 0, "a stored master password is not enough");
  const dialog = await runCli(box, ["unlock", "--unattended"], "", { DISPLAY: ":0", FAKE_DIALOG_VALUE: "master" });
  assert.match(dialog.stderr, /needs a terminal/, "an agent cannot open an endless session through a dialog");
  const wrong = await runCliTty(box, ["unlock", "--unattended"], "Master password of", "not-the-master");
  assert.match(wrong.stdout, /Wrong master password/);
  const opened = await runCliTty(box, ["unlock", "--unattended"], "Master password of", "master");
  assert.equal(opened.code, 0, opened.stdout);
  assert.match(opened.stdout, /no time limit/);
  assert.equal((await readFile(join(box.configDir, "session"), "utf8")).split("\n")[1], "expires=never");
  assert.match((await runCli(box, ["doctor"])).stdout, /session expires=never/);
  // The fake bw is 2026.1.0, so no Vaultwarden warning.
  assert.doesNotMatch((await runCli(box, ["doctor"])).stdout, /2026\.8\.0/);
});

test("run masks a master password file that a command reads", async () => {
  const box = await wired();
  await mkdir(box.configDir, { recursive: true });
  await writeFile(join(box.configDir, "master-password"), "file-master-zq-1\n", { mode: 0o600 });
  const run = await runCli(box, ["run", "--", "cat", join(box.configDir, "master-password")]);
  assert.equal(run.code, 0, run.stderr);
  assert.ok(!run.stdout.includes("file-master-zq-1"));
  assert.match(run.stdout, /<redacted:MASTER_PASSWORD>/);
});

test("list and rm on bw: duplicate names by id, own agent account only, items go to the trash", { skip: process.platform === "win32" }, async () => {
  const items = [item("id-1", "Dup", "value-one-1111"), item("id-2", "Dup", "value-two-2222"), item("id-3", "Solo", "value-solo-3333")];
  const box = await sandbox(items);
  await writeAuth(box, { SOLO_TOKEN: "!bw get password 'Solo'", TWO_TOKEN: "bw://id-2" });
  const shared = await runCli(box, ["rm", "--item", "Solo"]);
  assert.equal(shared.code, 2);
  assert.match(shared.stderr, /removes bw items only from its own agent account/);

  await mkdir(join(box.configDir, "bw"), { recursive: true });
  await writeFile(join(box.configDir, "bw", "data.json"), "{}");
  const own = join(box.configDir, "bw", "fake-vault.json");
  await writeFile(own, JSON.stringify({ status: "locked", password: "agent-pw", items }));
  await writeFile(join(box.dir, "keychain", "keyshroud-master-password"), "agent-pw\n");
  const list = await runCli(box, ["list"]);
  assert.equal(list.code, 0, list.stderr);
  assert.equal(list.stdout, "bw://id-1  wired=none  name=Dup (not unique)\nbw://id-2  wired=TWO_TOKEN  name=Dup (not unique)\nbw://Solo  wired=SOLO_TOKEN\n");
  const ambiguous = await runCli(box, ["rm", "--item", "Dup"]);
  assert.equal(ambiguous.code, 4);
  assert.match(ambiguous.stderr, /Ambiguous vault item name: Dup \(remove one by id: id-1, id-2\)/);
  assert.equal((await runCli(box, ["rm", "--item", "id-2"])).stdout, "would move bw://id-2 to the bw trash; unwire TWO_TOKEN\nDry run: nothing removed. Re-run with --yes.\n");

  const removed = await runCliTtySteps(box, ["rm", "--item", "id-2", "--yes"], []);
  assert.equal(removed.code, 0, removed.stdout);
  assert.match(removed.stdout, /removed bw:\/\/id-2 unwired=TWO_TOKEN/);
  const calls = await box.bwCalls();
  const deleted = calls.findIndex((call) => /delete item id-2/.test(call));
  assert.ok(deleted >= 0 && /sync --quiet/.test(calls.slice(deleted + 1).join("\n")), calls.join("\n"));
  const ownItems = async () => (JSON.parse(await readFile(own, "utf8")) as { items: Array<{ id: string }> }).items.map((entry) => entry.id);
  assert.deepEqual(await ownItems(), ["id-1", "id-3"]);
  assert.equal((await box.vault()).items.length, 3, "the personal vault is untouched");
  if (process.platform === "darwin") {
    const declined = await runCli(box, ["rm", "--item", "Solo", "--yes"], undefined, { FAKE_DIALOG_CANCEL: "1" });
    assert.equal(declined.code, 3);
    assert.match(declined.stderr, /Touch ID was not approved; nothing was removed/);
    await unlink(join(box.configDir, "dialog.lock")); // past the 30 s pause after a decline
    const approved = await runCli(box, ["rm", "--item", "Solo", "--yes"], undefined, { FAKE_DIALOG_VALUE: "ok" });
    assert.equal(approved.code, 0, approved.stderr);
    assert.match(approved.stdout, /removed bw:\/\/Solo unwired=SOLO_TOKEN/);
  }
});

test("run: bw's own variables are never wired or injected, --only also drops the other wired names, and the CI passphrase stays out of the child", async () => {
  const box = await wired();
  assert.equal((await runCli(box, ["wire", "--env", "BW_SESSION", "--item", "npm publish"])).code, 2);
  await writeAuth(box, { GH_TOKEN: { type: "api_key", key: "bw://GitHub CLI token" }, NPM_TOKEN: "bw://npm publish", BW_CLIENTSECRET: { type: "api_key", key: "bw://npm publish" } });
  const env = { NPM_TOKEN: "inherited-npm-value-01", KEYSHROUD_PASSPHRASE: "ci passphrase fake 01" };
  const script = "echo n=${NPM_TOKEN:-none} c=${BW_CLIENTSECRET:-none} p=${KEYSHROUD_PASSPHRASE:-none} g=$GH_TOKEN; echo 'ci passphrase fake 01'";
  const run = await runCli(box, ["run", "--only", "GH_TOKEN", "--", "/bin/sh", "-c", script], "", env);
  assert.equal(run.stdout, "n=none c=none p=none g=<redacted:GH_TOKEN>\n<redacted:KEYSHROUD_PASSPHRASE>\n", run.stderr);
  const mcp = await mcpCall(box, "secrets_run", { command: script, only: ["GH_TOKEN"] }, env);
  assert.match(mcp.text, /n=none c=none p=none g=<redacted:GH_TOKEN>\n<redacted:KEYSHROUD_PASSPHRASE>/);
  assert.match((await mcpCall(box, "secrets_run", { command: "true", only: "GH_TOKEN" })).text, /only must be a list of names/);
  assert.match((await mcpCall(box, "secrets_run", { command: "true", only: null })).text, /only must be a list of names/);
  // The passphrase's name is reserved like bw's: neither wiring nor an env file puts it back.
  assert.equal((await runCli(box, ["wire", "--env", "KEYSHROUD_PASSPHRASE", "--item", "npm publish"])).code, 2);
  await writeFile(join(box.dir, ".env.refs"), "KEYSHROUD_PASSPHRASE=from-a-file-fake-02\n");
  const file = await runCli(box, ["run", "--refs", ".env.refs", "--", "/bin/sh", "-c", "echo p=${KEYSHROUD_PASSPHRASE:-none}"]);
  assert.notEqual(file.code, 0);
  assert.ok(!file.stdout.includes("from-a-file"));
});

test("a key written into auth.json itself is masked like a vault value, by run and by the hook", async () => {
  const box = await wired();
  const literal = "sk-literal-FAKE-0123456789";
  await writeAuth(box, { GH_TOKEN: { type: "api_key", key: "bw://GitHub CLI token" }, openai: { type: "api_key", key: literal } });
  assert.equal((await runCli(box, ["run", "--", "echo", literal])).stdout, "<redacted:openai>\n");
  await runCli(box, ["hook", "claude", "session-start"]);
  const post = await runCli(box, ["hook", "claude", "post-tool-use"], JSON.stringify({ tool_response: { stdout: `key ${literal}` } }));
  assert.equal(JSON.parse(post.stdout).hookSpecificOutput.updatedToolOutput.stdout, "key <redacted:openai>");

  // A key that looks like a variable's name is the key unless there is such a variable (then its value is);
  // a literal that an env file overrides under the same name is still in the file, so both are masked.
  await writeAuth(box, { groq: { type: "api_key", key: "FAKE_TOKEN_123456" }, mistral: { type: "api_key", key: "MISTRAL_ENV_KEY" }, API_TOKEN: "literal-api-FAKE-000111" });
  await writeFile(join(box.dir, ".env.refs"), "API_TOKEN=bw://npm publish\n");
  const both = await runCli(box, ["run", "--refs", ".env.refs", "--", "echo", "FAKE_TOKEN_123456", "mistral-value-0123", "MISTRAL_ENV_KEY", "literal-api-FAKE-000111", NPM], "", { MISTRAL_ENV_KEY: "mistral-value-0123" });
  assert.equal(both.stdout, "<redacted:groq> <redacted:mistral> MISTRAL_ENV_KEY <redacted:API_TOKEN (2)> <redacted:API_TOKEN>\n", both.stderr);

  // A key with a variable inside it is masked as older pi reads it (the text) and as pi 1.5 does
  // (the variable filled in). A reference is masked whatever is injected of it: one an env file
  // overrides under its name, and one under a provider's name, which only pi uses.
  // An entry that is no reference after all (a field that does not exist, a broken escape) is
  // left out by itself: the command runs and the rest is masked.
  await writeAuth(box, {
    together: { type: "api_key", key: "tpl-FAKE-$PART_ENV-end" }, ORG: "bw://GitHub CLI token/fields/org", xai: { type: "api_key", key: "!keyshroud get 'bw://npm publish/fields/scope'" },
    stale: { type: "api_key", key: "bw://Unused/unsupported" }, broken: { type: "api_key", key: "bw://%E0%A4%A" },
    // pi takes a `${…}` that holds no name as text, up to its brace; the `$UNSET` inside is no variable.
    braces: { type: "api_key", key: "FAKE-${literal$UNSET}-tail-$PART_ENV" },
    // pi looks a variable up in the entry's own `env` before the environment.
    mine: { type: "api_key", key: "FAKE-own-${PART_ENV}-x", env: { PART_ENV: "from-entry-0123" } },
    single: { type: "api_key", key: "$ONLY_HERE", env: { ONLY_HERE: "only-here-FAKE-4567" } },
  });
  await writeFile(join(box.dir, ".env.refs"), "ORG=bw://npm publish\n");
  const more = await runCli(box, ["run", "--refs", ".env.refs", "--", "echo", "tpl-FAKE-$PART_ENV-end", "tpl-FAKE-middle0123-end", "acme-org", "scope-fake-0123", "FAKE-${literal$UNSET}-tail-middle0123", "FAKE-own-from-entry-0123-x", "only-here-FAKE-4567"], "", { PART_ENV: "middle0123" });
  assert.equal(more.stdout, "<redacted:together> <redacted:together (2)> <redacted:ORG (2)> <redacted:xai> <redacted:braces (2)> <redacted:mine (2)> <redacted:single>\n", more.stderr);
});

test("wire puts the value into the hook index at once; unwire leaves a provider's login alone", async () => {
  const box = await sandbox([item("id-1", "GitHub CLI token", GH), item("id-2", "Extra", "extra-value-0123456789")]);
  await writeAuth(box, { anthropic: { type: "oauth" }, GH_TOKEN: { type: "api_key", key: "bw://GitHub CLI token" } });
  await runCli(box, ["hook", "claude", "session-start"]);
  const reads = (text: string) => runCli(box, ["hook", "claude", "post-tool-use"], JSON.stringify({ tool_response: { stdout: text } }));
  assert.equal((await reads("is extra-value-0123456789")).stdout, "");
  assert.equal((await runCli(box, ["wire", "--env", "EXTRA", "--item", "Extra"])).code, 0);
  assert.equal(JSON.parse((await reads("is extra-value-0123456789")).stdout).hookSpecificOutput.updatedToolOutput.stdout, "is <redacted:EXTRA>");

  const refused = await runCli(box, ["unwire", "--env", "anthropic"]);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /not a variable name/);
  assert.deepEqual(JSON.parse(await readFile(join(box.env.HOME, ".pi", "agent", "auth.json"), "utf8")).anthropic, { type: "oauth" });
});

test("claude-setup creates settings where there are none, backs an existing file up privately, and replaces it whole", async () => {
  const box = await wired();
  const settings = join(box.env.HOME, ".claude", "settings.json");
  assert.equal((await runCli(box, ["claude-setup", "--item", "npm publish", "--ttl-ms", "soon"])).code, 2);
  const first = await runCli(box, ["claude-setup", "--item", "npm publish"]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal((await stat(settings)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(box.env.HOME, ".claude")), ["settings.json"]);

  await writeFile(settings, JSON.stringify({ env: { KEEP: "1" }, model: "x" }));
  await chmod(settings, 0o644);
  const second = await runCli(box, ["claude-setup", "--item", "npm publish", "--ttl-ms", "60000"]);
  assert.equal(second.code, 0, second.stderr);
  const now = JSON.parse(await readFile(settings, "utf8"));
  assert.deepEqual(now.env, { KEEP: "1", CLAUDE_CODE_API_KEY_HELPER_TTL_MS: "60000" });
  assert.match(now.apiKeyHelper, /api-key --item 'npm publish'$/);
  assert.equal((await stat(settings)).mode & 0o777, 0o644);
  const backups = (await readdir(join(box.env.HOME, ".claude"))).filter((name) => name !== "settings.json");
  assert.equal(backups.length, 1);
  assert.match(backups[0], /^settings\.json\.bak-/);
  assert.equal((await stat(join(box.env.HOME, ".claude", backups[0]))).mode & 0o777, 0o600);

  await writeFile(settings, `{ "token": "sk-in-settings-FAKE-01", `);
  const broken = await runCli(box, ["claude-setup", "--item", "npm publish", "--force"]);
  assert.notEqual(broken.code, 0);
  assert.match(broken.stderr, /is not a valid JSON object/);
  assert.ok(!broken.stderr.includes("sk-in-settings"));
});

test("scan finds a value that spans lines; a hook given something that is not JSON does not quote it", async () => {
  const box = await sandbox([item("id-1", "Deploy key", "K3y1\nK3y2\nK3y3\nK3y4")]);
  await writeAuth(box, { DEPLOY_KEY: { type: "api_key", key: "bw://Deploy key" } });
  await writeFile(join(box.dir, "leak.txt"), "intro\nK3y1\nK3y2\nK3y3\nK3y4\n");
  const scan = await runCli(box, ["scan", "leak.txt"]);
  assert.equal(scan.code, 1);
  assert.equal(scan.stdout.trim(), "leak.txt:2 DEPLOY_KEY");
  const hook = await runCli(box, ["hook", "claude", "post-tool-use"], `{"tool_response": K3y1-not-json`);
  assert.equal(hook.stdout, "");
  assert.match(hook.stderr, /the hook input is not JSON/);
  assert.ok(!hook.stderr.includes("K3y1"));
});

test("MCP: a malformed message gets an error and the server lives on; a command that ignores its timeout is killed", { skip: process.platform === "win32" }, async () => {
  const box = await wired();
  const child = spawn(LAUNCH[0], [...LAUNCH.slice(1), "mcp"], { env: box.env, cwd: box.dir });
  const responses: Array<Record<string, any>> = [];
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) { responses.push(JSON.parse(buffer.slice(0, index))); buffer = buffer.slice(index + 1); }
  });
  child.stdin.write("null\n[1]\n");
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: "secrets_list" })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "secrets_run", arguments: [] } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "secrets_run", arguments: { command: "trap '' TERM; sleep 30 & wait", timeout_ms: 300 } } })}\n`);
  child.stdin.end();
  const started = Date.now();
  await new Promise((resolve) => child.on("close", resolve));
  assert.ok(Date.now() - started < 20000, "the command outlived its timeout");
  assert.deepEqual(responses.filter((response) => response.id === null || response.id === undefined).map((response) => response.error.code), [-32600, -32600]);
  const byId = new Map(responses.map((response) => [response.id, response]));
  assert.equal(byId.get(1)!.error.code, -32602);
  assert.ok(byId.get(2)!.error?.code === -32602 || byId.get(2)!.result.isError);
  assert.match(byId.get(3)!.result.content[0].text, /exit: (signal SIGKILL|timed out)/);
});
