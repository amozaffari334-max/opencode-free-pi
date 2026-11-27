# Self-contained Codespace quick start

This project installs and starts itself. No devcontainer rebuild is required.

## Use the zip in an empty Codespace

Upload `opencode-free-pi-<version>-codespace.zip` to the Codespace, then run:

```bash
mkdir -p ~/opencode-free-pi
unzip -q ~/opencode-free-pi-<version>-codespace.zip -d ~/opencode-free-pi
cd ~/opencode-free-pi
bash start.sh
```

`start.sh` runs the idempotent startup script, which:

1. installs missing base tools;
2. installs a portable Node.js 22.19+ build when the image's Node is too old;
3. restores persisted keys and configs when they exist;
4. installs OpenCode 2, Pi, and OpenCode Unlimited when missing; an existing
   OpenCode 1 client is replaced because the bridge needs the v2 `service` API;
5. installs the Pi provider from this checkout;
6. starts OpenCode, WARP/Psiphon, the bridge, and the srv.us tunnel;
7. waits for the live model catalog before reporting readiness;
8. installs `~/.bashrc` and `~/.zshrc` hooks so later shell starts do the same
   thing automatically.

The first run can take several minutes. Watch progress with:

```bash
tail -f ~/.pi/agent/opencode-free-startup.log
```

When it finishes:

```bash
cat ~/.pi/agent/srv.us-url
curl -H "Authorization: Bearer $(cat ~/.pi/agent/opencode-free-api-key)" \
  http://127.0.0.1:8787/health
```

The health response must report `"bridge":"opencode-free"`. The startup log
should also report `Model catalog is ready (N free model(s))`. The bridge warms
the live catalog before reporting readiness, so Pi or `/model` never starts
against a transient empty model list.

## Stop and start

Stop the Codespace normally, then start it. The installed lifecycle hook runs
`opencode-free/start-remote.sh`, which bootstraps anything missing and starts
the stack again. The same API key and srv.us SSH key are kept in
`.opencode-free/`, so the public URL does not change.

If the Codespace has no devcontainer lifecycle hook, the updated `~/.bashrc`
hook does the same work when you open an interactive terminal. You can also
run the script manually:

```bash
cd ~/opencode-free-pi
bash start.sh
```

## Pi with zero model definitions

After startup, expose the bridge to Pi's built-in `llama.cpp` provider:

```bash
export LLAMA_BASE_URL="$(cat ~/.pi/agent/srv.us-url)"
export LLAMA_API_KEY="$(cat ~/.pi/agent/opencode-free-api-key)"
pi
```

Run `/model`, wait for `Model catalogs refreshed.`, and choose any live model.
There is no `models.json` or manual model list. The project extension is already
installed in this Codespace and re-registers `llama.cpp` with the live thinking
map when `LLAMA_BASE_URL` points at the bridge, so DeepSeek shows
`off`/`low`/`high`/`max` instead of the built-in provider's `off`/`medium`. A
client with only the environment variables and no extension, such as the
env-only Termux path, keeps Pi's built-in two-state toggle; the bridge still
maps `medium` to the nearest live variant.

## Rebuilds are optional

If the container is rebuilt, the same scripts restore `.opencode-free/` from
the checkout and reinstall missing binaries. A rebuild is not required for a
normal stop/start, and it is not required for the zip because the first
`start.sh` performs the same installation.

## Archive safety

The generated zip excludes live secrets, logs, PIDs, sessions, and caches.
The first start generates a fresh API key and srv.us SSH key. Treat the
`.opencode-free/` directory in a running Codespace as private.
