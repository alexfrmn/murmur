import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const serverEntry = path.join(root, "packages", "mcp-server", "dist", "src", "index.js");

const EXPECTED = {
  murmur_send: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  murmur_request: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  murmur_inbox: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  murmur_peers: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  send_message: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  list_conversations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  search_messages: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  channel_create: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  channel_list: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  channel_members: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  channel_evaluate_addressing: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  channel_presence: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  channel_presence_heartbeat: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  channel_presence_leave: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
};

test("tools/list exposes accurate MCP tool annotations for all 14 tools", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "murmur-mcp-annot-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  await fs.writeFile(
    path.join(dir, "agent-config.json"),
    JSON.stringify({
      agentId: "annot-test",
      subject: "msg.annot-test",
      natsUrl: "nats://127.0.0.1:4222",
      keys: {
        signing: { publicKey: "x", privateKey: "x" },
        encryption: { publicKey: "x", privateKey: "x" },
      },
      peers: {},
    }),
  );

  const input =
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    }) +
    "\n" +
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) +
    "\n";

  const res = spawnSync(process.execPath, [serverEntry], {
    input,
    encoding: "utf8",
    timeout: 15000,
    env: {
      ...process.env,
      DATA_DIR: dir,
      MURMUR_DATA_DIR: dir,
      MURMUR_STORE_PATH: path.join(dir, "murmur.db"),
      MURMUR_CHANNEL_ROSTER_PATH: path.join(dir, "channel-roster.db"),
    },
  });
  assert.equal(res.status, 0, res.stderr);

  const response = res.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((msg) => msg.id === 2);

  assert.ok(response?.result?.tools, "missing tools/list result");
  const tools = response.result.tools;
  assert.equal(tools.length, 14);

  for (const tool of tools) {
    assert.ok(Object.hasOwn(EXPECTED, tool.name), `unexpected tool ${tool.name}`);
    assert.deepEqual(tool.annotations, EXPECTED[tool.name], `wrong annotations for ${tool.name}`);
  }
});
