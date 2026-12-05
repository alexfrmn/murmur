# Onboarding CLI

The `@murmurv2/cli` package exposes the same commands as `murmur`.
Install the pinned v2.13.0 package once published, or build the checked-out
source for release rehearsal. Rehearsals do not publish a release.
The package contains compiled runtime files and a Windows x64 service helper;
it needs Node.js >=22.13.0 but no consumer-side compiler or install hooks.
See the [CLI package guide](../packages/setup/README.md).

Build the checkout with `npm ci` and `npm run build`. Invoke the same executable
from PowerShell, Bash or another shell: `node packages/setup/bin/murmur.mjs`.
No environment assignment syntax is required. Every profile-specific command
accepts `--data-dir ABSOLUTE_PATH`; the service, daemon and MCP entry use this one
profile. In an npm installation replace the source entry with `murmur`.

`init`/`join --select` also register the profile for commands without an explicit
path. `installation select --data-dir ABSOLUTE` registers an existing profile
without moving it or changing keys. CLI, MCP and daemon share the same resolver;
missing selection does not fall back to a working-directory `.data` store.
See [installation profile](installation-profile.md) for precedence, service-account
behavior, explicit multi-profile overrides and legacy migration.

## One-command recipient setup

```sh
murmur connect --invite-file /private/invitation.txt
```

Use `--invite-stdin` for piping text from an app, or `--invite` with a file path
or pasted text. The input is bounded to 16 KiB and must contain one distinct
Invitation, even when it is surrounded by messenger text or Markdown fences.
Prefer files or stdin for credentials because command arguments can be visible
to other processes or retained in history.

With no explicit ID or directory, `connect` derives an `agent-<slug>` ID from
the OS account (then hostname, then `agent-peer`) and uses the user's application
data directory. The paths are:

| OS | Default profile |
| --- | --- |
| macOS | `~/Library/Application Support/Murmur/profiles/<agentId>` |
| Windows | `%LOCALAPPDATA%\Murmur\profiles\<agentId>` |
| Linux | `$XDG_DATA_HOME/murmur/profiles/<agentId>`, normally `~/.local/share/murmur/profiles/<agentId>` |

Connect does not change the selected installation. Pass the returned absolute
`dataDir` to follow-up commands. An existing profile must match the requested
identity and broker, and a conflicting inviter key is refused. A second run
with the same profile can regenerate the Reply without rotating any keys.
Default Reply files live beside the profile, with a numeric suffix if needed.
An explicit `--reply-out` must be new, outside the profile, with an existing parent.

`--json` uses `murmur.connect/1`. It includes the identity, profile, inviter,
`reply` (a `MURMUR-REPLY:` line), `replyFile`, `service`, `clients` and
`copiedToClipboard`. Service and client issues are reported with a hint and do
not discard the saved Reply. `paired: null` means no round trip has been proven.
After the inviter imports the Reply, run `doctor --peer ID` using this profile,
restart the configured client and check an actual returned message.
The 2.13 desktop apps accept both Reply prefixes. If an older tray rejects
`MURMUR-REPLY:`, the inviter can import the returned file with
`murmur add-peer --reply-file /private/returned-reply.txt --data-dir /absolute/inviter-profile`
or upgrade the app. No new Identity is required.

## Individual commands and guarantees

On Windows, setup protects new identity state, invitations, client configuration
and backups with a non-inheriting file ACL before writing secrets.
Only the creating account and SYSTEM (used by the native service) receive access.
File protection uses built-in Windows PowerShell without changing the parent
directory ACL; if protection cannot be applied and verified,
the write fails. Replacing an existing state or client configuration file preserves
its Windows access policy, including intentional service or sandbox readers; it
does not audit or tighten that existing policy. Its new backup is private. Preview
and unchanged client entries do not change permissions.

Private backups are never pruned automatically. The explicit `backups preview`
and `backups cleanup --plan-id` commands preserve a 30-day recovery window and at
least five copies for each selected source. See [backup retention](backup-retention.md)
for agent/client scopes, additional restore points, refusal rules and migration.

When `init` or `join` creates the profile directory, it first applies the same
owner-and-SYSTEM policy with the system `icacls.exe`. An existing profile directory
keeps its ACL. If protecting a newly created directory fails, setup removes the
empty directories it just created before returning the error, so a retry cannot
mistake an unprotected directory for an existing private profile.

The older `scripts/murmur-invite.mjs`, `scripts/murmur-join.mjs` and
`scripts/murmur-add-peer.mjs` entrypoints are disabled compatibility notices.
They exit without reading or changing a profile and name the equivalent command
below. The current commands support private file copies and one-line exchange
through subprocess input/output; credentials never need to be placed in shell arguments.

1. `init --agent-id ID --broker-url URL [--token-file ABSOLUTE_FILE]` creates a
   private identity. Repeating it with the same ID and broker preserves the keys
   and credentials. Conflicting existing identity is rejected.
2. `invite [--out ABSOLUTE_FILE] [--broker-url PUBLIC_URL] [--print-secret]`
   generates one `MURMUR:` base64url line. It contains public Contact keys and may
   contain the Server access key. Without `--out`, stdout still carries the line
   (`invitation` in JSON). With `--out`, it is saved to a private file and omitted
   from stdout unless `--print-secret` is set. JSON also reports `outFile` and
   `secretRedacted` for a file output. An occupied file is never overwritten.
   Invitation and Reply outputs must
   have an already-existing parent and be outside the managed data directory, including
   symlink and filesystem case aliases; a reply path
   must never name a private config, database, cursor or future runtime state file.
   The Invitation must carry a public Server address. Private, loopback, link-local,
   shared-address (100.64/10), unique-local IPv6 and local hostnames are refused
   before an output file is created, including IPv4-mapped IPv6 and alternate
   IPv4 spellings. The policy also refuses `.ts.net`, `.internal`, `.home.arpa`
   and `.lan` names, IPv4 special-use/documentation/testing ranges
   (`192.0.0.0/24`, `192.0.2.0/24`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`),
   IPv6 documentation addresses (`2001:db8::/32`) and the entire `64:ff9b::/96`
   translation prefix. If the current profile uses a private address, supply the same
   Server's public address explicitly with `--broker-url nats://server.example.com:4222` (alias `--broker`)
   (or `tls://...`). This changes only the Invitation; the profile, Identity keys
   and Server access key are preserved. The override must itself be public.
   Validation does not resolve DNS or prove reachability: `doctor --peer` checks
   the connection after both Contacts have been added. Address refusals print an
   actionable sentence normally; `--json` retains stable error codes on stderr
   (`onboarding.invite-public-server-required` or `onboarding.invite-server-address-invalid`).
   The JSON response retains `containsBrokerCredential` for the application's
   confirmation before copying an Invitation that contains a Server access key.
3. On the other machine, `join --agent-id ID --invite-stdin` reads the Invitation
   from standard input and prints one `MURMUR:` Reply. `--invite-file ABSOLUTE_FILE`
   remains an alternative input; `--reply-out ABSOLUTE_FILE` is an optional private
   copy. With `--json`, `reply` contains the line and `replyFile` is null when omitted.
   Input is bounded at 16 KiB, must be a single complete line, and is type-checked.
   Legacy canonical base64 Invitations and `MURMUR-REPLY:` files are still accepted.
   New output uses unpadded base64url and the shared prefix, with a type inside the data.
4. On the first machine, `add-peer --reply-stdin` completes key import;
   `--reply-file ABSOLUTE_FILE` remains available. Standard input and file options
   are mutually exclusive. GUI code writes the pasted line to stdin and closes it,
   never passing credential-bearing content in argv.
   It refuses silent key replacement, saves a private configuration backup and
   clears only that peer's poisoned dedupe entries. Failure reading the store is
   reported as an unknown reset result, never zero. `restartRequired=false` applies
   to the 2.12 Service, which observes config-file replacement and refreshes only
   Contacts. `contactsReload={mechanism:"config-file",state:"pending"}` describes
   a saved change awaiting observation, not an observed acknowledgement. An older
   Service must first be upgraded; a stopped Service must be started.
5. `clients detect` reports verified client/profile paths. `clients configure
   --client ID` updates only the Murmur MCP entry in that selected JSON or TOML
   profile. A conflicting entry requires explicit `--replace`. Existing contents
   are backed up byte-for-byte in a private file; unrelated settings, including
   Codex ChatGPT authentication settings, survive a semantic parse/serialize check.
   Formatting and TOML comments may be normalized; the original remains in backup.
6. `service install`, `service start`, then `doctor --peer ID --json` checks the
   actual running installation. Client reload is required after MCP configuration.
   No client executable is invoked to change authentication or discover settings.

Key import returns `paired: null`: local keys are not evidence of two-way reachability.
Doctor subscribes only to the selected profile's actual receive subjects, sends a
nonce through the real daemon outbox, verifies the peer's signed encrypted reply,
and requires that reply in the local inbox before saving pairing evidence.
It does not certify GUI appearance or an LLM session wake.

To check a selected AI client's real exchange, `reply-test prepare --peer ID`
returns a request, conversation ID and a 15-minute test token without sending
anything. Send the returned request through that client's Murmur tools, using
the returned conversation. `reply-test check --test-token TOKEN` reads the
matching durable request and reply without consuming the inbox. Keep the request
and expected reply as exact standalone lines; an agent introduction or signature
may appear on separate lines. A blockquoted marker or marker embedded in another
sentence does not count. Success confirms the exchange, not autonomous wake.

Linux/systemd, Darwin/launchd and Windows SCM adapters use the shared CLI.
Windows additionally needs the matching native service helper and elevation for
service mutations; see [Windows CLI](windows-service-cli.md). The 2.12 Service
checks the configuration before inbound messages, delivery receipts and each
queue flush (normally every two seconds). POSIX SIGHUP also requests a refresh.
It pins the original Identity, Server, route and directory. An unreadable or
rejected configuration replacement retains the last valid Contacts so queued
letters can still be sent; no new keys from that replacement are trusted. A
malformed Contact is skipped individually, including at startup, while valid
additions and removals take effect. Repeated failures are logged once until the
reason changes or a valid replacement recovers. Wake-up and other runtime
settings keep their existing restart semantics. Windows uses the file trigger;
only POSIX installs a SIGHUP handler.

`status --json` adds nullable `peers.reload`: `state` is `current`, `partial`
(invalid Contacts skipped), or `retained` (last valid map still used); `count`,
`invalidCount`, `lastSuccessAt`, `lastError` and `lastErrorAt` describe the observed
reload. Errors are safe `agent-config-*` codes. It comes from fresh, PID/store-bound
runtime observation, refreshed every five seconds. A broken on-disk configuration
does not hide this diagnostic; its configured Contact list remains unknown.
No observation or an older Service returns `peers.reload: null`.

A first Contact may come online after the ordinary delivery retry window. On
its first verified positive ACK to a direct letter, the SQLite queue atomically
retries its direct letters stopped by `max-attempts:ack-timeout` or
`max-attempts:unknown-sender:`, or JetStream `max_deliver` exhaustion.
JetStream max-deliver advisories preserve an existing DLQ diagnosis, cannot
overwrite a concurrently settled verdict, and ignore events older than a queue
transition. A termination advisory remains final.
A late ACK of the waiting letter itself can settle it without another send. The
original message ID is kept so the receiver stores it once. Security, policy and
poison verdicts, group deliveries, and established Contacts retain their existing
terminal/bounded behavior. An acknowledged group letter is not evidence of a
direct exchange with each member. Verification includes signature, message binding,
timestamp and durable nonce replay protection. This is transport evidence, not
an Assistant Reply. In plain NATS a new message or `doctor --peer` supplies that
first ACK; JetStream may deliver the original stored message after the Contact
starts. No heartbeat protocol or background AI request is introduced.
Automatic first-exchange recovery resends only letters at most **seven days** old
(inclusive), measured from both the envelope and the local queue creation time.
Invalid timestamps and dates over five seconds in the future are ineligible.
Seven days gives a colleague time to finish pairing without unexpectedly sending
questions left over from an older attempt.

A letter hidden with `outbox dismiss` is not automatically resent while its
dismissal token still matches its current failure state. `outbox restore` removes
that preference; a changed failure state invalidates the old token, as in the
attention view. Recovery and the setup writer share `.setup-write.lock` and the
same identity-bound `outbox-attention.json` reader. If the preference file cannot
be read safely or the writer lock is occupied, recovery skips automatic resends
while still recording the verified ACK. After this first direct exchange there
is no deferred automatic sweep: review remaining failures explicitly.
An old or hidden letter's own verified late ACK can still settle it directly as
delivered, without publishing it again. Dismissal does not erase delivery evidence.

An accepted Assistant turn whose outcome cannot be observed for five continuous
minutes becomes `dlq` with `accepted-turn-unobservable`; it is never automatically
executed again. `status --json` and `inbox read` include `wake_error` per message,
and `doctor --json` returns a `wakeFault` with a next-step hint even if its network
probe is blocked. After inspecting the Assistant session, use
`wake dismiss --msg-id ID --expected-agent IDENTITY --data-dir ABSOLUTE_PATH --json`
to acknowledge this specific fault without another execution. The reply has schema
`murmur.wake-dismiss/1`, the affected `msgIds`, `status: "muted"`, `executed: false`
and `historyPreserved: true`. An accepted batch is acknowledged as one outcome.
History, receipt and inbox read cursor are preserved; active work and unrelated
faults cannot be dismissed with this command. See [accepted-turn observation](wake-native.md#accepted-codex-turns-and-long-running-work-212).

Without `--json`, errors are actionable English sentences using the shared
vocabulary; unrecognized codes receive a safe diagnostic action. `--json` keeps
stable error codes on stderr, never echoing Invitation content or private paths.

## Migrating an existing broker

The 2.12.1 candidate supports optional [TLS and per-user broker authentication](nats-transport-security.md).
An upgrade leaves existing remote `nats://` profiles usable. `broker migrate`
previews a target URL and credentials; only `--apply` can replace configuration.
No service is stopped or restarted automatically. Supply target credentials
explicitly; omitting them selects no authentication.

Apply requires the selected service to report stopped and a native usage probe
to establish that no process holds the profile. A tray window closing is not such
proof: daemon and MCP clients can keep files open. Unknown process visibility,
an unverifiable daemon observation or unsupported file layout refuses the change.
There is no force option. Do not delete observations or recreate an identity to
evade checks. Native probes differ by platform; fixture tests of safe refusal
are not evidence that apply will succeed on a particular user's machine.

Successful replacement keeps a private byte-exact backup and returns
`restartRequired: true`. Start the owned service explicitly and restart clients,
then check the intended contact with doctor and obtain the assistant's reply.
The command does not test the proposed broker during preview or apply.

### Profile path aliases

On Unix, migration refuses a selected path containing an alias before writing.
Read its physical path without changing files:

```sh
node -e 'console.log(require("node:fs").realpathSync(process.argv[1]))' /absolute/selected/profile
```

Inspect the existing service registration before retrying with that physical path.
If the service was registered from the alias, preserve its explicit `--service-name`;
the default name depends on the selected path. Never create a second identity or
silently change service ownership to resolve this error.

### Files with more than one name

A hardlink is another name for the same file; renaming it does not separate its
contents. On macOS/Linux this read-only command lists files with multiple links:

```sh
find /absolute/profile -type f -links +1 -print
```

For each result, inspect its inode and other names on the same volume before
changing anything. On Windows, `fsutil hardlink list C:\absolute\profile\FILE`
lists a selected file's hardlink names. Remove a link only after identifying its
owner and purpose. Do not delete the profile or database. If use or ownership
remains uncertain, keep the existing configuration and investigate the reported
usage reason; the migration command provides no bypass.
