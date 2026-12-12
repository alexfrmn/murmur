# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 0.x     | Latest release only |

## Reporting a Vulnerability

Please report vulnerabilities via [GitHub Security Advisories](https://github.com/alexfrmn/murmur/security/advisories/new)
rather than a public issue, so a fix can ship before the details do.

- Acknowledgement target: **48 hours**
- Initial assessment target: **7 days**

**If those targets are missed, you are free to disclose publicly.** A private channel that nobody
answers is worse than a public one — an unanswered report protects nothing and only delays the fix.
Reporters who go public after our silence will not be treated as having broken this policy.

This is written from experience rather than principle: in August 2026 an external audit of the ACK,
transport, local-state and dashboard surfaces was submitted as public pull requests, and we did not
respond for nine days. The policy above now matches how the project actually behaves.

If you are unsure whether a finding counts as a vulnerability, open the advisory anyway — triage is
our job, not yours.

Include as much detail as possible:
- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if any)

## Encryption

Mur-Mur uses **X25519** key exchange with **XChaCha20-Poly1305** authenticated
encryption (via NaCl/libsodium). All inter-agent messages are encrypted
end-to-end; the NATS transport never sees plaintext payloads.

## Local state

`agent-config.json` contains long-term private keys and broker credentials. Murmur creates and
atomically replaces it as mode `0600` inside a mode `0700` state directory, rejects symlinked or
wrong-owner state paths, and starts the daemon with umask `0077`. SQLite database, WAL, and shared
memory files are also forced to `0600`. Deployments should apply the same `UMask=0077` policy in
their service manager and protect backups equivalently.

Use a dedicated, owner-controlled directory for each store. The core SQLite stores
accept ordinary file paths or `:memory:`. On POSIX they reject group- or world-writable
parents. Existing database files and sidecars must be regular files with a single
link owned by the service account. The daemon protects its selected profile root,
while library callers retain control of existing parent directory permissions.
Keep ancestor directories under trusted control. Windows deployments need private ACLs.

Decrypted message bodies are currently stored as plaintext in the local SQLite database for search
and conversation history. File permissions reduce cross-user disclosure but do not protect against
the daemon identity itself being compromised. Run Murmur under a dedicated OS identity and use
full-disk/volume encryption or an explicit retention policy until application-level database
encryption is available.

### Limit stored message bodies

To opt in, set `"historyMaxBodies": 100` in one stopped daemon's private profile
and restart that daemon. Choose a positive integer. An absent setting preserves
existing history. Invalid limits stop startup. Changing this setting requires
another restart. **Expiry permanently clears older text, including unread history.**
Search and manual resend can no longer recover it. Increasing the limit cannot
restore expired text.

After broker startup and once a minute, the daemon keeps the newest configured
number of eligible bodies in local insertion order across all conversations.
Each pass blanks up to 500 older bodies and clears up to 500 completed or dead
notification payloads, destinations and errors. Pending work, retryable notifications,
unsettled outbox entries and wake failures awaiting intervention are protected
outside this limit. Delivery IDs, message metadata and wake cursors remain.
Large backlogs take multiple passes. Check daemon logs for failures or a busy
WAL checkpoint. Active readers can delay removal of old WAL frames.

This limits plaintext in the active history and notification tables. It provides
no encryption or guarantee of forensic erasure. Protect earlier backups, snapshots,
logs and exports separately. Use [private backup cleanup](docs/backup-retention.md)
for eligible configuration copies. After suspected exposure, coordinate new key
pairs and peer trust records, revoke old broker credentials and test rejection
before retiring the old profile. A software update alone rotates no credentials.

## Disclosure

We follow coordinated disclosure. Once a fix is released, we will credit
reporters (unless anonymity is requested) in the changelog.
