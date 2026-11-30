# CloudCode Local privacy controls

The packaged Windows application starts the companion on a random loopback port and enables privacy mode before opening the UI.

In privacy mode:

- AI requests are accepted only for Ollama at `127.0.0.1` or `localhost`.
- Groq, OpenRouter, NVIDIA, Antigravity, and Codex routes are rejected by the backend.
- The UI exposes only Ollama on this PC.
- Six Agency Agents roles are bundled as local instruction files. Selecting one adds its instructions to the local Ollama request; it does not start a remote agent.
- The companion remains bound to loopback and uses a random launch token.
- SSH stays in discovery-only mode in the desktop package. It does not connect to a host.

Chat and workspace state are retained locally by Electron browser storage so work survives restarts. Therefore the product is provider-ZDR by construction when privacy mode is active, but it is not zero local storage. The application cannot prove that the Windows host, Ollama, a model plugin, endpoint security software, backups, or operating-system logs retain nothing.

## Verification

Run `pnpm test`, `pnpm build`, and `pnpm package:win`. The backend tests verify that privacy mode rejects remote Ollama URLs and external providers. Inspect the generated installer checksum before distribution.
