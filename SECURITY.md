# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 2.x | Yes |
| 1.x | No |

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately to
the repository maintainers through GitHub's private vulnerability reporting
feature, or by contacting the maintainer listed on the repository profile.

Include:

- A description of the issue and its impact
- Steps to reproduce
- The affected version
- Any suggested mitigation

You can expect an acknowledgement within a few days. Please allow time for a fix
before public disclosure.

## Security model

OpenCode Free for Pi is a local development tool. Its design limits exposure:

- The bridge listens on `127.0.0.1` by default and does not need a public bind
  for the srv.us tunnel, which connects outbound. When the bridge is exposed
  through a tunnel or a Codespaces public port, a bearer token protects every
  endpoint, including `/health`. Without a configured key, authentication stays
  disabled, so publishing the port is unsafe.
- The API key is read from `OPENCODE_FREE_API_KEY` or
  `~/.pi/agent/opencode-free-api-key`. The Pi extension sends the same key, so
  the bridge and Pi cannot silently disagree.
- The bridge reads the OpenCode service password from
  `~/.local/state/opencode/service.json` and uses HTTP Basic auth upstream.
- Prompts, tool arguments, and tool results are not written to the bridge log.
  `OPENCODE_FREE_DEBUG=1` adds reasoning/variant details and short response
  previews, not full transcripts.
- The bridge re-validates every requested model against the live catalog and
  rejects non-free or unknown IDs.
- OpenCode sessions are created for a single inference request and deleted
  afterward.
- The rebuild-safe `.opencode-free/` directory is gitignored and created with
  mode `0700`; key files use mode `0600`. It holds the bearer token, the srv.us
  SSH key, Pi auth/config, and the OpenCode Unlimited installer. Do not copy it
  into an image or commit it.
- There are no third-party runtime dependencies, so the supply-chain surface is
  limited to Node.js, Pi, and OpenCode.

## Scope

The following are outside the project's security boundary:

- Vulnerabilities in Pi, OpenCode, Node.js, or the free models themselves
- OpenCode account, quota, or authentication issues
- Local users who can already read the OpenCode service descriptor or the
  bridge log
- Prompts or tool results intentionally shared with the upstream model
