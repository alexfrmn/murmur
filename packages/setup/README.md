# Murmur Connect CLI


The command-line tool of Murmur Connect, known as Murmur for short. Set up your Identity, exchange an Invitation and a Reply, and connect your
Assistant to Murmur. The executable is `murmur`.

Install the pinned v2.13.0 CLI from npm or use a GitHub release asset.
Desktop application installation is on https://murmurconnect.com/#install.

```sh
npm install --global @murmurv2/cli@2.13.0
murmur version --json
```

Node.js **22.13.0 or newer** is required. No Git, TypeScript, Go, native compiler,
install lifecycle scripts or helper download is needed on the receiving machine.
The tarball includes the CLI, daemon, MCP entry, and prebuilt Windows x64 service
helper. It does not include a desktop application. On Windows PowerShell use
`npm.cmd` and `murmur.cmd` if execution policy blocks the PowerShell shims.

Use an explicit absolute profile path for the commands below, or register one
with `murmur installation select --data-dir /absolute/profile`. New `init` and
`join` commands accept `--select` to register their profile. The CLI, daemon and
MCP server then share that choice from every working directory. See
[installation selection and legacy migration](../../docs/installation-profile.md).

## Accept an invitation

Use the [one-prompt quickstart](../../README.md#zero-terminal-quickstart) in your
AI assistant, or run:

```sh
murmur connect --invite-file /private/invite.txt
```

`--invite` accepts a saved path or forwarded chat text with the invitation
inside it. Prefer a file or `--invite-stdin` for anything containing credentials.
The command uses a user profile outside the checkout, saves a Reply next to it
and prints the `MURMUR-REPLY:` line to send back. Repeating the command with the
same profile preserves your keys and generates the same Reply. The default reply
filename gets a suffix if occupied. Use `--data-dir` to select an existing profile
or `--reply-out` to name a new, unoccupied file.

The command checks the owned service and installs and starts it if needed. It
configures detected Claude Code and Codex clients without replacing custom
entries. Use `--client claude-desktop` to select Claude Desktop explicitly,
`--no-service` or `--client none` to skip those steps, and `--copy-reply` to ask
Murmur to copy the Reply when a clipboard is available. Restart the AI client
after setup. A saved Reply is not evidence that the service is running or that
the inviter has imported it.

## Create an invitation

Use `murmur invite --data-dir /absolute/profile --out /private/invitation.txt`.
An Invitation may contain a Server access key. Send the file privately. With
`--out`, stdout never includes the Invitation unless you add `--print-secret`.
JSON reports `outFile`, `secretRedacted` and `containsBrokerCredential`. Without
`--out`, the Invitation is printed as before. For a profile with a private
Server address, use `--broker-url nats://server.example.com:4222` (alias `--broker`)
to name its public address without changing the profile.

For an application that accepts pasted lines, use `join --invite-stdin` and
`add-peer --reply-stdin`, sending the line on the subprocess input stream, never
as a command argument. `join` prints the Reply as one `MURMUR:` line;
`--reply-out` is optional. With `--json`, the Reply is in `reply`.

The inviting person imports the Reply with `add-peer`. A 2.12 Service reads
changed Contacts automatically; no manual restart is needed. The command reports
a pending reload, not proof that the running Service has applied it. Start the
Service if it is not running, then check the connection. Keep optional files
outside the Identity folder, in an existing private directory.

Choose an installed client reported by `clients detect`; configuration preserves
unrelated settings and refuses conflicting Murmur entries. Reload that client,
then require a returned `murmur_request` response. A daemon ACK alone is not an
agent reply or proof that an LLM woke up.

On Windows, run **service mutations only** from an elevated terminal. The CLI and
AI client normally run without elevation. The Windows service is x64-only in
this release. On Linux the service uses user systemd; on macOS it uses launchd.
Commands do not silently restart an existing daemon or replace an occupied profile.

For an isolated install, add `--prefix /absolute/npm-prefix` to the npm command
and use its generated `bin/murmur` (Windows: `murmur.cmd` in the prefix). Keep that
prefix in place while its service and client configuration refer to it.

[`docs/setup-onboarding.md`](https://github.com/alexfrmn/murmur/blob/main/docs/setup-onboarding.md)
documents the shared commands and their evidence limits.

On Windows, `murmur logs path --data-dir <profile> --json` verifies the native
Service's profile before returning its existing readable folder under
`%ProgramData%\Murmur\logs\<service-name>`. The response uses
`murmur.logs/1` with `source: "native"`. Missing or unverified Services and folders
are refused; the command does not create directories or change the Service.
Pass the same `--service-name` used during installation when it was customized.

## Dedicated Claude Code folder

Use `clients preview/configure --client claude-code --project-dir ABSOLUTE` to connect a dedicated existing folder. The writer preserves the selected identity, writes project MCP/hooks, shares one wake cursor across chats there, and refuses inherited wake hooks before mutation. See [desktop assistant setup](../../docs/desktop-assistants.md#one-dedicated-conversation-in-claudes-code-tab-2121-candidate). Status/doctor report live reader counts on macOS/Linux and explicit unknowns elsewhere. Homebrew Node paths use a verified stable executable; explicit runtime overrides remain unchanged.
Private Identity and client configuration backups are kept until you explicitly
clean them. `murmur backups preview --kind agent --data-dir /absolute/profile
--json` shows the exact removal plan; `backups cleanup` requires its `--plan-id`.
The policy keeps 30 days and at least five copies per source, plus named restore
points. Client JSON/TOML files use `--kind client --config-file ABSOLUTE`.
See [backup retention and recovery](../../docs/backup-retention.md) before deleting copies.

## Broker TLS

`init` and `join` accept `--user-file` with `--password-file`, or `--token-file`,
plus optional `--ca-file` and `--server-name`. Use absolute paths to private files.
With `MURMUR_NATS_POLICY=strict` or `NODE_ENV=production`, supply a `tls://`
address and separate user/password files for each participant. Legacy plaintext
profiles and token-bearing Invitations remain available in compatibility mode.
Every explicit TLS endpoint requires certificate verification.

`broker migrate --broker-url URL` previews a transport change. Add the intended
credential/TLS files and `--apply` only after explicitly stopping the owned Service
and closing clients. Apply requires independently verified unused files; unknown
use refuses, with no force option. It backs up exact configuration bytes and never
automatically restarts a Service. See [TLS setup and migration](../../docs/nats-transport-security.md).
