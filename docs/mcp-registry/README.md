# Official MCP Registry

`server.json` in the repository root describes Murmur for the official MCP Registry
(registry.modelcontextprotocol.io) under the name `io.github.alexfrmn/murmur`. The
catalogs (Glama, PulseMCP, Smithery, mcp.so and others) read from that registry.

## Publishing

[`.github/workflows/mcp-registry.yml`](../../.github/workflows/mcp-registry.yml) is active
and publishes `server.json` automatically on every non-prerelease GitHub release (or via
manual `workflow_dispatch`, with an optional `version` input or defaulting to the tag /
`server.json` version on `main`). Authentication uses GitHub Actions OIDC for the
`io.github.alexfrmn/*` namespace (`id-token: write`).

The registry verifies that the npm package named in `server.json` carries
`"mcpName": "io.github.alexfrmn/murmur"` in its `package.json`. That field is in
`packages/setup/package.json` and reaches npm with `@murmurv2/cli`. Publish npm first,
then create the GitHub release (or trigger `workflow_dispatch`).

Manual alternative from a maintainer machine:

```sh
mcp-publisher login github      # browser device flow as the repository owner
mcp-publisher publish           # validates server.json and publishes
```
