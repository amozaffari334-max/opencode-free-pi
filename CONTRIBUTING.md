# Contributing

Thanks for your interest in improving OpenCode Free for Pi.

## Ground rules

This project deliberately stays small and dependency-free. Please preserve these
invariants:

1. **No hard-coded model lists.** The Pi model picker must always reflect the
   live catalog served by the local OpenCode server. Do not add fallback IDs,
   alias tables, or cached model snapshots.
2. **Pi executes every tool.** The bridge is inference-only. It must never run a
   tool, read a user file, or edit anything on the model's behalf.
3. **No third-party runtime dependencies.** Use Node.js built-ins and `fetch()`.
   Development tooling must not be required to run the provider.
4. **Loopback only.** The bridge binds to `127.0.0.1` and reads the OpenCode
   service password from the local service descriptor.
5. **Do not log prompts or tool results.** Debug logging may include reasoning
   and variant metadata and short response previews, but not full transcripts.

## Development setup

Requirements:

- Node.js 22 or newer
- Pi Coding Agent 1.6.0 or newer
- OpenCode 2.3.2 or newer with the background service running

Install the extension into your Pi agent directory:

```bash
./opencode-free/install.sh
```

Pi starts the bridge automatically on session start. To run it manually:

```bash
node opencode-free/bridge.mjs
```

## Checks

Run the syntax check and unit tests before opening a pull request:

```bash
npm run check
npm test
```

Both use only Node.js built-ins. There is no install step.

For an end-to-end check, use a live free model:

```bash
pi --list-models | grep opencode-free
pi -p --provider opencode-free --model <model-id-from-the-list> \
  "Reply with exactly OK and nothing else"
```

To exercise every built-in tool:

```bash
mkdir -p /tmp/pi-tools/subdir
printf 'another needle\n' > /tmp/pi-tools/subdir/other.txt
printf 'needle in a haystack\n' > /tmp/pi-tools/notes.md

pi -p --provider opencode-free --model <model-id-from-the-list> \
  "Use write, read, edit, and bash to turn alpha into beta in /tmp/pi-tools/demo.txt."

pi -p --tools read,grep,find,ls --provider opencode-free \
  --model <model-id-from-the-list> \
  "Use ls, find, and grep on /tmp/pi-tools."
```

## Pull requests

- Keep changes focused and explain the user-visible effect.
- Update `README.md` and `CHANGELOG.md` for behavior changes.
- Include the commands you ran and their output in the pull request description.
- Do not commit logs, PID files, credentials, or local service descriptors.

## Commit messages

Use the imperative mood and a short summary line, for example:

```text
Add live catalog refresh command
Fix reasoning retry when OpenCode rejects a variant
Document thinking-level mapping
```

## Reporting issues

Use the GitHub issue tracker. Include:

- Pi, OpenCode, and Node.js versions
- The selected free model ID
- Whether the catalog appears in `pi --list-models`
- Relevant bridge log lines with secrets removed
- The exact command and observed output
