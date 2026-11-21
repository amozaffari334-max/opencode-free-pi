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

- The bridge listens on `127.0.0.1` only and has no remote authentication of its
  own.
- The bridge reads the OpenCode service password from
  `~/.local/state/opencode/service.json` and uses HTTP Basic auth upstream.
- Pi sends a dummy API key (`local-bridge`) to the bridge. It is never forwarded
  to OpenCode.
- Prompts, tool arguments, and tool results are not written to the bridge log.
  `OPENCODE_FREE_DEBUG=1` adds reasoning/variant details and short response
  previews, not full transcripts.
- The bridge re-validates every requested model against the live catalog and
  rejects non-free or unknown IDs.
- OpenCode sessions are created for a single inference request and deleted
  afterward.
- There are no third-party runtime dependencies, so the supply-chain surface is
  limited to Node.js, Pi, and OpenCode.

## Scope

The following are outside the project's security boundary:

- Vulnerabilities in Pi, OpenCode, Node.js, or the free models themselves
- OpenCode account, quota, or authentication issues
- Local users who can already read the OpenCode service descriptor or the
  bridge log
- Prompts or tool results intentionally shared with the upstream model
