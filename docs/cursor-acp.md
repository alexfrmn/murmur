# Cursor ACP client (`scripts/cursor-acp-client.mjs`)

`CursorAcpClient` is a standalone stdio client for the official Cursor Agent Client Protocol (ACP v1) interface (`agent acp`). It uses only Node.js built-ins (`node:child_process`, `node:readline`) with newline-delimited JSON-RPC 2.0 over stdin/stdout and treats stderr as diagnostic output.

## Protocol sequence

1. `initialize` (`protocolVersion: 1`, `clientCapabilities` with filesystem and terminal disabled)
2. `authenticate` (`methodId: "cursor_login"`)
3. `session/new` (with `cwd` and `mcpServers: []`) or `session/load`
4. `session/set_mode` (defaults to `mode: "ask"`)
5. `session/prompt` turns, streaming `session/update` (`agent_message_chunk`) until terminal `stopReason`
6. `session/cancel` for active turn cancellation, followed by bounded `SIGTERM` / `SIGKILL` shutdown

## Safety defaults

- **Permission guard (`permissionPolicy: "reject-once"`)**: `session/request_permission` selects only the configured option (`reject-once` by default) and cancels unmatched permission requests, as well as blocking `cursor/ask_question` and `cursor/create_plan` prompts.
- **Read-only mode default (`mode: "ask"`)**: keeps ACP sessions in `ask` mode unless explicitly overridden.
- **Bounded shutdown (`stop()` / `shutdown()`)**: sends `SIGTERM` after closing stdin and escalates to `SIGKILL` after `terminateGraceMs`.

## Minimal usage

```js
import { CursorAcpClient } from './scripts/cursor-acp-client.mjs';

const client = new CursorAcpClient({ cwd: process.cwd() });
await client.start();
const sessionId = await client.createSession();
const reply = await client.executeTurn({ sessionId, prompt: 'Summarize the repo status.' });
console.log(reply.text);
await client.stop();
```
