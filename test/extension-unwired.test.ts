import assert from "node:assert/strict";
import { test } from "node:test";
import { item, sandbox } from "./helpers.ts";

const GH = "ghp_UNWIRED0123456789abcdef";

test("pi extension with no name wired: loading does not wait for bw, and the vault's values are masked before the first tool starts", async () => {
  const box = await sandbox([item("id-1", "GitHub CLI token", GH)]);
  // core reads its configuration at import time.
  Object.assign(process.env, box.env);
  delete process.env.BW_SESSION;
  const { default: extension } = await import("../extensions/pi/index.ts");
  const handlers = new Map<string, (event: unknown) => unknown>();
  await extension({ on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler), registerTool: () => {}, registerCommand: () => {} } as never);
  // The unlock (status, unlock, sync, list) is still under way.
  assert.ok(!(await box.bwCalls()).some((call) => call.startsWith("list items")));
  await handlers.get("tool_call")!({});
  const result = handlers.get("tool_result")!({ content: [{ type: "text", text: `token=${GH}` }] }) as { content: Array<{ text?: string }> };
  assert.equal(result.content[0].text, "token=<redacted:GitHub CLI token>");
});
