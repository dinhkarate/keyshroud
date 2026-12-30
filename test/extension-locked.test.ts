import assert from "node:assert/strict";
import { test } from "node:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { item, runCli, sandbox, writeAuth } from "./helpers.ts";

const GH = "ghp_LOCKED0123456789abcdef";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("pi extension with bw locked and no stored master password: retries back off, bw is not asked to list, and an unlock elsewhere is noticed from the session file", async () => {
  const box = await sandbox([item("id-1", "GitHub CLI token", GH)]);
  const master = join(box.dir, "keychain", "vaultwarden-master-password");
  await rm(master);
  await writeAuth(box, { GH_TOKEN: { type: "api_key", key: "!bw get password 'GitHub CLI token'" } });
  // core and the extension read their configuration at import time.
  Object.assign(process.env, box.env, { KEYSHROUD_RETRY_MS: "200" });
  delete process.env.BW_SESSION;
  delete process.env.GH_TOKEN;
  const { default: extension } = await import("../extensions/pi/index.ts");
  const handlers = new Map<string, (event: unknown) => unknown>();
  await extension({ on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler), registerTool: () => {}, registerCommand: () => {} } as never);
  assert.equal(process.env.GH_TOKEN, undefined);

  // Tries at 0, 0.2, 0.6, 1.4 and 3.0 s, where one every 0.2 s would be sixteen; a try within two
  // seconds of a failed one starts no bw at all. Each try that does is one `bw status`.
  await sleep(3300);
  const calls = await box.bwCalls();
  // On a loaded machine only the first try may have finished: the bound that matters is the upper one.
  assert.ok(calls.length >= 1 && calls.length <= 5, calls.join(" | "));
  assert.deepEqual(calls.filter((call) => !/^status\b/.test(call)), []);

  // `unlock` in a terminal: the next retry is three seconds away, the session file is read before it.
  await writeFile(master, "master\n");
  assert.equal((await runCli(box, ["unlock"])).code, 0);
  await rm(master);
  for (let waited = 0; waited < 2000 && process.env.GH_TOKEN !== GH; waited += 50) await sleep(50);
  assert.equal(process.env.GH_TOKEN, GH);
  const result = handlers.get("tool_result")!({ content: [{ type: "text", text: `token=${GH}` }] }) as { content: Array<{ text?: string }> };
  assert.equal(result.content[0].text, "token=<redacted:GH_TOKEN>");
  // Open again: nothing is retried any more.
  const settled = (await box.bwCalls()).length;
  await sleep(700);
  assert.equal((await box.bwCalls()).length, settled);
});
