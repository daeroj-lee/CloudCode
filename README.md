# CloudCode local SSH companion

## Floating desktop companion (1.0.62)

The orange cat uses the user-provided yellow-and-white cat sticker, with its wood background removed. It remains 30% smaller than the duck at the same size setting. It breathes while idle, hops on hover, faces left or right and bounces during dragging, and settles when released. These are lightweight transforms of the supplied sticker, not newly drawn walking frames. Small, Medium, and Large remain available under Character size.

The status pill occupies its own band below the character so it does not overlap the cat or the application toolbar beneath it. While a request is active, the cat repeatedly lowers toward a visible food bowl and the pill reads **Eating…**. This state follows the complete job, including model reasoning, approval waits, tool execution, and later model rounds; it stops on completion, failure, or interruption.

Chat opens above or below the pet depending on available monitor space and aligns inward at either horizontal edge. Opening and closing chat preserves the pet's screen anchor. Placement adapts to monitor work areas and display changes using Electron's desktop coordinates. Arrow keys on the focused character move it in 10-point steps. Animations respect reduced-motion preferences.

Open **View → Desktop companion**, or enable it under **Settings → Desktop Companion**. Select **Duck** or **Eleceed orange cat** in the Character menu. Switching characters preserves the open chat and screen anchor. Character, size, always-on-top behavior, and screen position are saved locally. Click the character to expand chat, drag it to move, and right-click for options. The companion closes when the last CloudCode workspace window closes. It is optional and disabled until enabled; the desktop launch argument `--show-companion` enables it explicitly. `--companion-character=orange-cat` enables the cat and saves that choice.

The companion uses the focused CloudCode window's active workspace and selected model. It shows the latest eight bounded text messages, live response text, and tool status; the full conversation remains in the normal workspace history. Sending from the duck preserves unsent text and attachments in the main composer. Requests use existing editor/history inclusion preferences and auto-approval settings. Approval cards remain in CloudCode, and the companion's **Open CloudCode** arrow restores the AI panel. The main chat stays mounted when hidden so the companion remains usable. No model requests run simply because the pet is idle or animating.

The floating window has a separate restricted preload and receives no companion HTTP launch token, API keys, terminal controls, or storage bridge. Workspace identity is checked before a prompt is accepted, and missing or busy models give a visible error. Monitor bounds are clamped when restoring saved positions. Animations respect reduced-motion preferences.

The interaction design is inspired by [ShiyangZheng/DesktopDuck](https://github.com/ShiyangZheng/DesktopDuck), a macOS Swift/AppKit project, and the adaptive pet interactions discussed for Codex. This implementation uses Electron/React, an SVG duck, and a background-free version of the cat image supplied by the user. It reuses CloudCode's provider, workspace, and approval infrastructure. Asset provenance and the background-removal prompt are recorded in `src/assets/README.md`.

## Image input (1.0.55)

In the desktop AI chat, paste a screenshot, drop images onto the composer, or use the paperclip button. Preview or remove attachments before sending. PNG, JPEG, and WebP inputs are supported, up to four images per message and 10 MiB per source image. Images are normalized to a maximum dimension of 2048 pixels and 2 MiB each. They are saved separately in the active workspace's app-data folder; chat history stores image references rather than base64 data.

Select **Models → Fetch Models**. The eye icon means the provider reports image-input support; the separate image-plus icon means image generation. Ollama capabilities come from `/api/show`, fetched with bounded concurrency and cached for five minutes per server, model, and digest. Models with missing capability metadata are marked unknown. No capability is inferred from a general model name or the ComfyUI connection.

Image input is wired through Ollama's `images` field and OpenAI-compatible `image_url` content, including streaming and subsequent agent tool rounds. The rolling context retains up to four images across recent complete turns, separately from the text budget. **Include images from chat history** can be turned off to explicitly send text only when switching models. Existing saved attachments remain available. Plan Mode can include up to four images from its frozen main-chat snapshot, with its own inclusion checkbox.

Starting with 1.0.56, the Codex adapter also forwards images through the CLI's native `--image` option. Its model picker uses `inputModalities` from the account-backed model catalog for the eye indicator. Recent images are staged as temporary PNG/JPEG files for each request and tool round, then removed on completion, failure, or cancellation. The original workspace attachments remain saved. Native Codex shell, browser, and image-generation tools remain disabled; existing CloudCode tools keep their normal approval handling.

Antigravity stays on its native CLI integration. Its documented headless `stream-json` input accepts only text blocks, so CloudCode displays the limitation and blocks sending included images through that route. It does not silently forward images to another provider. Use Codex, a vision-capable Ollama model, or a compatible API for image input. The automated checks use local provider fixtures; they verify image storage, routing, reload, capability icons, and model selection without making paid requests or connecting to SSH. `CLOUDCODE_SMOKE_CODEX=1` additionally checks the installed Codex model catalog and UI without starting model inference.

## ComfyUI client foundation

`desktop/comfy-client.mjs` provides the Electron backend client for a local ComfyUI instance. Construct `new ComfyClient({ dataRoot: app.getPath('userData') })` and call `runWorkflow({ workflow, workspaceId, signal, onProgress })` with a trusted API-format workflow. It connects to `http://127.0.0.1:8188` by default, opens a job-specific WebSocket before queueing the prompt, waits for the matching workflow completion or error, then downloads declared images or videos from `/history/{prompt_id}` and `/view` into `workspaces/<workspace-id>/generated/` under the app data directory. The returned `filePath` and `files` list are local paths; they are not browser URLs. The URL validator permits only loopback HTTP addresses.

This is the service layer only. Workflow templates, image upload for image-to-image, agent tool registration, progress IPC, and chat rendering are not connected yet. No generation starts simply by launching CloudCode. The client follows [ComfyUI's WebSocket API example](https://github.com/Comfy-Org/ComfyUI/blob/master/script_examples/websockets_api_example.py), with explicit handling for `execution_error` and a completion check after per-node `executed` events.

This runnable project integrates the supplied React prototype with Windows OpenSSH, Ollama, Google Antigravity, and Codex. The attachment contained Markdown-escaped JSX, injected Firebase globals and simulated execution; these have been made runnable with local browser file storage and a real, explicitly gated SSH backend. No SSH configuration or key is stored in Firebase or sent to an AI service.

## Run on Windows

Requirements: Node.js 24 or newer, pnpm 11, and Windows OpenSSH Client at `%SystemRoot%\System32\OpenSSH\ssh.exe`. Run PowerShell in this project's directory. If pnpm is absent, install it with `npm install --global pnpm@11`.

```powershell
pnpm install --frozen-lockfile
pnpm run build
pnpm test
pnpm start
```

Open the complete local URL printed by the companion. It contains a new secret launch token in the URL fragment. The browser removes the fragment immediately and keeps the token in memory. Reopen the original launch URL after a page reload. Do not share that URL. The server binds only to `127.0.0.1:43127`; stop it with Ctrl+C. Use `$env:CLOUDCODE_PORT = '43128'` before starting if the port is occupied. Browser file storage is scoped to that port and browser profile. The Windows desktop app stores workspace data in its private Electron profile so it remains available when the companion starts on a different local port.

The default startup is **discovery only**. All hosts appear locked. Reading, refreshing, and selecting hosts never starts SSH. No connection is attempted during startup or tests.

## Run and install on macOS

Requirements: Node.js 24 or newer and pnpm 11. Build macOS releases on an Apple-silicon or Intel macOS host:

```sh
pnpm install --frozen-lockfile
pnpm run build:mac
```

The build produces `.dmg` and `.zip` archives for both `arm64` and `x64` in `release/`. Download the archive matching your Mac:

- Apple silicon: `arm64`
- Intel: `x64`

Open the matching `.dmg`, drag **CloudCode Local** into `/Applications`, and launch it. GitHub release builds are unsigned. If macOS reports that the app is damaged or refuses to open it from an unidentified developer, remove the downloaded quarantine attribute and open it again:

```sh
xattr -dr com.apple.quarantine "/Applications/CloudCode Local.app"
open "/Applications/CloudCode Local.app"
```

macOS builds omit Windows-only `vendor/obscura/win32-x64` resources (`build.win.extraResources` in `package.json`), reserve left titlebar clearance for macOS traffic lights, and show `Cmd+` shortcut labels in menus. The Rust backend (`src-tauri`) also includes macOS Keychain support (`keyring` `apple-native`), `$SHELL` / `/bin/zsh` shell fallback, and Unix CLI discovery (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`).

## Quick send to AI and UI polish

- **Editor to AI**: Select code in the editor and press `Cmd+'` (macOS) or `Ctrl+'` (Windows/Linux) to send the snippet to the AI Assistant composer and reveal the assistant panel if hidden. `Cmd+S` / `Ctrl+S` saves the active file.
- **Terminal to AI**: Click the **Send terminal output to AI** button in the Terminal toolbar to send up to the last 60 visible terminal lines to the AI Assistant composer.
- **Consistent theme chrome**: Panel menus, dialogs, and native settings use the `--cc-*` theme tokens across Graphite, Dark, and Light themes, with grouped native settings sections (**Models and agents**, **Workspace and integrations**, and **App and system**).

## Native release verification

Use Windows with Python, the Rust MSVC toolchain, the Visual Studio C++ build tools, a Windows SDK, and WebView2. A production run also needs the installed Rust CloudCode app for comparison, saved local Ollama and Groq connections for the live model probe, and an authorized OpenSSH alias for the disposable remote editor fixture.

```powershell
pnpm install --frozen-lockfile
pwsh -NoProfile -File build/fetch-obscura.ps1
$env:CLOUDCODE_TEST_SSH_ALIAS = Read-Host 'OpenSSH alias for the disposable release test'
pnpm rust:production:verify
```

Set `CLOUDCODE_TEST_PYTHON` if the desired Python executable is outside PATH. Keep the installed profile stable while checks run. The gate runs the application and Rust tests, verifies the built executable and rollback, and collects three performance runs per build plus the real five-minute idle shutdown check. The downloaded executable, generated reports, and local settings stay outside Git.

## Authorize a host yourself

Only do this once you have permission to access the target and its jump hosts. Stop the discovery-only instance first. This command prompts for an exact alias already present in your SSH config:

```powershell
$authorizedAlias = Read-Host 'Enter the SSH Host alias you are authorized to access'
pnpm start --allow-host $authorizedAlias
```

Multiple `--allow-host` arguments are supported. The browser cannot change this startup allowlist. In the new launch URL, select an enabled alias and click **Check SSH**. Accept the confirmation only when authorized. This runs a fixed echo command and closes the connection; it is a reachability/authentication check, not a persistent terminal session.

To execute code, select a local `.py` or `.js` file and click **Execute**, then confirm. The current editor contents, including unsaved edits, are passed on SSH stdin to `python3 -` or `node -`. The remote host must provide that interpreter and a compatible command shell. Remote execution runs with the configured SSH user's privileges and can change remote data.

The Windows desktop app starts each window with an interactive PowerShell terminal. Type commands in the bottom input and press Enter. The SSH host's **Connect** button first checks noninteractive key or Windows SSH-agent authentication, then replaces PowerShell with a dedicated interactive OpenSSH PTY. If OpenSSH requires a password or key passphrase, CloudCode enables masked input and focuses it. Credentials go directly to the OpenSSH PTY and are not saved by CloudCode.

In version 1.0.26, **Connect** replaces that window's local PowerShell PTY with an interactive Windows OpenSSH PTY (`ssh -tt <alias>`). Terminal input, output, and resize events are routed to the remote shell. OpenSSH continues to resolve `IdentityFile`, `ProxyJump`, host-key verification, and the configured remote login shell from the user's SSH configuration and remote account. Disconnecting, losing the remote shell, or restarting the terminal closes that remote PTY and starts a fresh local PowerShell PTY. The noninteractive AI model integrations still do not expose an `execute_command` tool, so no AI command is silently executed locally or remotely.

## Panel positions

The desktop window uses a 36-pixel integrated title bar with native Windows minimize, maximize, and close controls. **File**, **Edit**, **View**, and **Panels** share the draggable row with the active workspace name and Local or SSH status. Buttons and menus are excluded from the drag region so they remain interactive. The native application menu remains hidden while its keyboard shortcuts continue to work.

Use the position menu in each panel header to place Explorer, Editor, AI Assistant, or Terminal on the Left, Center, Right, or Bottom. Moving a panel swaps it with the panel already occupying that position and preserves unsaved editor contents. Use the focus icon to show only one panel or the hide icon to remove one from the workspace. The always-available **Panels** menu restores individual panels, shows all panels, or resets the default layout. Position and visibility are saved locally. At least one panel always remains visible. If local storage is unavailable, changes apply only for the current session.

Drag the inside edge of a Left or Right panel to change each side independently down to 140 pixels. Drag the top edge of the Bottom panel to change its height. The resize handles also support the arrow keys after keyboard focus. The **Panels** button is anchored in the editor toolbar beside **Check SSH**, and its menu has separate Left width, Right width, and Bottom height sliders. If the Editor is hidden, a recovery Panels button remains in the upper-right corner so panels can be restored. Save the current positions, visibility, and dimensions as a named workspace preset; up to eight presets are stored locally and can be loaded or deleted. Resetting the layout restores the default dimensions.

## Workspaces

Use the folder-plus button in Explorer to create a local workspace. Folder-backed workspaces show their real project tree; the default workspace keeps its separate virtual files. Each workspace has its own main AI conversation and usage record. The desktop app saves each conversation in `%APPDATA%\cloudcode-local-companion\workspaces\<workspace-id>\chat-history.json`. Switching a model or provider preserves the conversation, sends recent history to the newly selected model, and labels replies with the model that produced them. The trash button permanently removes a non-default workspace's CloudCode history and metadata after confirmation. For SSH workspaces, a second explicit confirmation can also remove a project folder located below the remote home directory.

Drag up to ten text files into CloudCode to copy them into the active workspace. Limits are 1 MiB per file and 2 MiB per drop. Binary files are rejected. A dragged file is automatically included as editor context when the next AI message is sent. When an AI reply contains a complete replacement file in a fenced code block, **Apply code to <file>** places it in the editor. Review it and press **Save** to persist the workspace copy.

Drop files directly on the chat composer to attach them above the message box. Images keep their visual preview and vision-model routing. Other files and dropped directories are staged under `.cloudcode/attachments` in the active local or SSH workspace. Up to 128 KiB of small UTF-8 text is included directly across one message; larger items remain workspace references for `read_file`, `search_files`, and `list_directory`. Each item may contain up to 512 MiB, with a 1 GiB total and 10,000-file directory limit. SSH attachment staging requires the matching SSH terminal connection and noninteractive key or agent authentication.

Select an SSH alias and use the server button in Workspaces to save an SSH workspace name and remote path. Selecting that workspace automatically connects, changes the integrated terminal to the remote shell, and loads the real remote tree into **Remote Explorer**. Agent-created files appear on the next automatic refresh and can be opened, edited, imported, or deleted from Explorer. The server button beside a folder-backed local workspace copies its full folder tree to the selected SSH host and creates a linked SSH workspace while preserving the local copy.

The Explorer shows the local companion as **online**, **checking**, or **offline**. **Refresh** or **Retry** only reloads SSH alias metadata and never starts SSH. Use **Search hosts** to filter the aliases already returned by the companion. **Open in new window**, the File menu, and `Ctrl+Shift+N` open another complete CloudCode window without starting SSH. Each window has its own terminal and can open a different workspace. The terminal toolbar can filter displayed output, show the visible/total line count, and copy only the visible lines.

## Settings and SSH profiles

Open **Settings** from the editor toolbar, the desktop **View** menu, or `Ctrl+,`. The settings window uses a category sidebar for AI Models, Workspace, SSH Profiles, and AI Memory. SSH profiles can reuse a discovered OpenSSH alias or define an alias, hostname, username, and Key or Password authentication method. Passwords are never stored; interactive OpenSSH collects them in the terminal. Saving profiles writes managed entries to `~/.ssh/config.d/cloudcode.conf` and adds `Include config.d/*.conf` to `~/.ssh/config` once.

In **Settings → AI Memory**, add, edit, or permanently delete durable project facts and user preferences. Each entry is either global or limited to one workspace. The desktop app stores entries as individual Markdown files in its Electron user-data `memory` folder (normally `%APPDATA%\cloudcode-local-companion\memory`); the standalone local companion uses `%USERPROFILE%\.cloudcode\memory`. Workspace deletion removes that workspace's memories but leaves global memories intact. Chat history remains separate. The backend selects up to six relevant notes for each model request, with two recent notes as a fallback when no text matches. Saved notes may be stale and can be sent to the selected external model along with the chat, so do not put credentials in memory.

Ollama and OpenAI-compatible providers can call `search_memory` and `store_memory` during a reply. The backend validates scope and size, limits tool rounds, and stores the result locally; memory tools do not execute shell commands or access SSH. Provider models that reject function calling still receive the selected memory context. Codex and Antigravity receive the same bounded context, but their current text-only CLI adapters do not permit tool calls or automatic new memory writes; use the AI Memory settings tab to add a note while using those providers.

Each SSH profile can save up to 16 local port-forwarding rules. A rule contains the remote host and port plus its local port. Ports must be from 1 through 65535, and the same local port cannot be used twice in one profile. Rules are written as loopback-only `LocalForward` entries and activate with the workspace connection. They close when that SSH connection closes.

## Ollama

The AI Assistant has an **LLM provider** selector: **Ollama**, **Free APIs (Free-LLM)**, **Antigravity (Google)**, or **Codex (ChatGPT)**. Switching provider keeps the active workspace conversation so the selected model can continue the same work.

In **AI Assistant → Ollama settings**, choose a saved server or edit the Server URL, click **Fetch Models**, then select a model and send a message. The default server is **This PC** (http://127.0.0.1:11434). Add other servers using their URLs. Existing saved settings are preserved. Your computer must be able to reach the chosen address.

Each saved Ollama server keeps its own runtime controls. **Keep model loaded** sends `keep_alive: -1`; disabling it leaves model lifetime at the server default. **Context window** sends `options.num_ctx` and defaults to 8192. **GPU layers** is Auto by default, which omits `num_gpu`; enter 0 through 999 to request an explicit offload level. **Maximum agent steps** defaults to 10 and accepts 1 through 20. These controls apply to normal and streaming chat, including subsequent tool rounds. They do not change the environment or startup flags of a remote Ollama service.

Use the eye icon beside the provider settings label to hide or reveal the service and model controls. Hiding them leaves the provider selector, conversation, and composer available.

URL, model, and runtime preferences are saved locally. Workspace chat is file-backed in the desktop app. **Include current editor file** is off by default except for a newly dragged file; enable it to send that file's current contents, including unsaved changes, with the next prompt. SSH hosts, credentials, and terminal output are never included automatically. Tool-capable models use CloudCode's structured tools and the visible auto-approval policy; Markdown code fences are never executed implicitly.

The authenticated companion calls Ollama's `/api/tags` and streaming `/api/chat` APIs; the browser does not contact Ollama directly. Model listing has a 10-second timeout and chat rounds have a 120-second timeout. **Stop** aborts the active request and command. Rolling context preserves the system instructions and newest complete turns within a 192 KiB request budget; directly included editor context is limited to 128 KiB. Larger files and directories can be dropped on the composer as workspace references, where the agent reads or searches them through bounded file tools instead of inserting the entire item into every request. Models must already be installed on the selected Ollama server; this app does not download them. No API key is required for a standard Ollama server. Cloud-backed models, if selected, may forward requests through Ollama's cloud service.

### Plan Mode

Click **Plan Mode** to open a separate strategy chat over a frozen copy of the latest 12 main-chat messages. Choose **Plan**, **Troubleshoot**, or **Second opinion**, then choose Ollama, Free APIs, Antigravity, or Codex independently from the main chat. Ollama plans have their own server URL field. Free API plans can select an encrypted saved provider or add a recognized Groq, OpenRouter, or NVIDIA key without storing it in browser storage. Load that platform's models and select one. **Refresh memory** deliberately replaces the frozen copy with the current main chat.

The consultation has its own bounded transcript and sends one request only when you click **Ask**. It cannot start another consultation, invoke tools, or automatically answer the main chat. Click **Use as next prompt** to place the latest consultation reply in the main composer, review it, and send it yourself. This manual handoff keeps a struggling AI from repeatedly calling another AI or feeding answers back into itself.

### Streaming and interruption

Ollama replies stream into the chat as they arrive. Models that embed private reasoning in `<think>` blocks have that content removed from the visible response; the Thinking panel shows provider supplied summaries and observable request status rather than private chain-of-thought. The panel collapses when the reply completes. **Interrupt** aborts the active HTTP stream immediately, and the composer remains editable with the original prompt still present so it can be revised and sent again.

### Hybrid web tools

CloudCode supplies `search_web`, `read_url`, and `browse_page` to Ollama, compatible cloud APIs, Codex, and Antigravity. The native reader handles ordinary HTML, text, JSON, and documentation first, converts readable content to bounded Markdown, and uses the bundled Obscura 0.2.5 executable only when native retrieval fails. The Windows installer contains the checksum-pinned official x86-64 release and its Apache-2.0 license; Windows on ARM uses the operating system's x86-64 compatibility layer. `CLOUDCODE_OBSCURA_PATH` can select another trusted executable.

Every initial URL and redirect target must be public HTTP/HTTPS without embedded credentials. Local, private, link-local, carrier-grade NAT, multicast, and `.local` destinations are rejected. Native downloads and Obscura output are limited to 2 MiB; model-facing Markdown is limited to 96 KiB. Native requests time out after 20 seconds, rendered fallback after 60 seconds, and the chat Stop action cancels the active reader or Obscura process. Web access is approval-controlled by **Fetch web content** and unavailable in Local-only mode. CloudCode does not claim that these tools bypass authentication, paywalls, site rules, or every bot check. This project has no Playwright or Puppeteer dependency.

In **Plan** mode, open **MCP connector catalog** to save either a remote Streamable HTTP connector or a local stdio connector. Remote connectors require HTTPS, except loopback addresses on this PC. A bearer token is optional and, when supplied, is encrypted with Windows protected storage rather than browser storage. A local connector requires an absolute `.exe` or `.com` path, JSON arguments, and an explicit confirmation because inspection starts that local process. Local-only mode blocks remote MCP connectors.

Click **Inspect** to read the connector's advertised tool and resource catalog. CloudCode requests only `tools/list` and `resources/list`: it does not call a tool or read a resource. Enable **Include this catalog in the plan** to add a bounded list of names, descriptions, and resource addresses to the planning prompt as untrusted reference data. Server instructions are excluded. MCP metadata is available only in Plan mode and never grants the selected model permission to execute a connector.

### Usage and model changes

CloudCode tracks requests per selected model for the current page session. When an OpenAI-compatible provider returns token usage, the AI settings show cumulative input, output, and total tokens for that model. Ollama, Antigravity, and Codex may not return token counts through their current integrations; CloudCode reports the request count and explicitly says token counts were not reported. These are session measurements, not provider billing balances or account-wide quotas.

Click **Usage** beside **Clear chat** at the bottom of the AI Assistant to see all models used during the current page session. The dialog separates providers, request totals, reported tokens, and input/output token counts. **Reset session counters** clears only these local measurements and does not affect provider billing or quotas.

When OpenRouter returns HTTP 402 or 429 for a free model, CloudCode tries the other loaded free models in order and records which model completed the reply. It stops on non-limit errors and does not loop back to an already attempted model. Antigravity and Codex are treated as paid or account-backed providers: when their error text reports a limit, quota, exhaustion, or capacity problem, CloudCode asks which loaded model to use next and never switches those providers automatically.

API reference: https://github.com/ollama/ollama/blob/main/docs/api.md

## Free-LLM provider catalog

The Free-LLM repository is a catalog and set of API examples, not a model server. CloudCode includes fixed Groq, OpenRouter, and NVIDIA configurations. OpenRouter results are restricted to model IDs ending in `:free`; NVIDIA and Groq return the supported models available to the configured account.

For another OpenAI-compatible service, reverse proxy, or local endpoint, open **Custom OpenAI-compatible API**, enter a display name, the base URL ending at the API root such as `/v1`, and any non-empty API key. The custom key has no prefix requirement. CloudCode encrypts it with Electron protected storage, keeps it out of browser storage, and sends it only to that saved endpoint as a bearer credential. The endpoint must implement `GET /models` and `POST /chat/completions`.

Google configuration belongs under **Antigravity (Google)**. Use **Google sign-in** for the CLI account without an API key. To use a Gemini API key instead, paste any non-empty value into **Google Gemini API key** and click **Save and detect models**; CloudCode supplies Google's OpenAI-compatible endpoint automatically and then switches to the saved Free API entry. Do not place a Google key in **Recognized provider API key**, which only auto-detects Groq, OpenRouter, and NVIDIA prefixes.

Before starting CloudCode, set the required key in the companion process environment. This PowerShell example avoids writing the key to the project or browser storage:

```powershell
$secureKey = Read-Host 'Groq API key' -AsSecureString
$env:GROQ_API_KEY = [System.Net.NetworkCredential]::new('', $secureKey).Password
pnpm start
Remove-Item Env:GROQ_API_KEY
```

For OpenRouter, use `OPENROUTER_API_KEY` instead. Set both variables if both services are needed, then restart the companion. Choose **Free APIs (Free-LLM)**, select the service, click **Load models**, and select a model. The API key is read by the companion for outbound authorization and is never returned to the browser or saved in localStorage. The selected external service receives the chat history and any editor file explicitly included. Provider quotas, availability, retention, and model behavior remain subject to the provider's current terms.

Alternatively, pass `--api-keys-file PATH` to a local text file containing one recognizable key for each configured service, for example `pnpm start --api-keys-file "C:\private\api keys.txt"`. The companion reads at most 64 KiB and accepts exactly one `gsk_...` Groq key, one `sk-or-v1-...` OpenRouter key, or one `nvapi-...` NVIDIA key. The file path is a trusted startup setting and cannot be changed by the browser. Keep that file private and outside source control. `CLOUDCODE_API_KEYS_FILE` provides the same behavior for environment-based startup.

Catalog reference: https://github.com/nejib1/Free-LLM

## Antigravity and Google sign-in

Choose **Antigravity (Google)** in the AI Assistant. **Google sign-in** opens the official Antigravity CLI in a Windows terminal. It reuses a valid saved account, or starts Google's browser sign-in flow when no session exists. Complete account selection, password entry, MFA, and consent directly with Google. CloudCode never receives your password or OAuth tokens. To switch an existing account, use the official CLI's account/logout workflow; CloudCode does not log you out automatically.

Click **Load models**, select a returned model, and send a message. This integration is separate from Ollama and uses the installed native `agy.exe`; models and access depend on the Google account. The current installation was verified as CLI 1.3.5. On another Windows machine, install the CLI using Google's instructions at https://www.antigravity.google/docs/cli/install/. The companion expects `%LOCALAPPDATA%\agy\bin\agy.exe`.

CloudCode launches headless requests with structured stdin/stdout, a 120-second limit, and a 2 MiB response limit. Prompt and optional editor context go to Antigravity and the chosen model provider. There is no automatic SSH access. The installed app creates separate settings under `%APPDATA%\cloudcode-local-companion\runtime\antigravity\profile`; source runs use `.runtime/antigravity/profile`. These settings deny file reads/writes, shell commands, URL actions, and MCP actions; normal user settings are not edited. CloudCode also stops requests on reported tool activity. These are CLI permission controls, not an operating-system sandbox. CLI-managed conversation logs and credentials remain subject to Google's local storage and retention behavior. The source `.runtime` directory is excluded from the downloadable archive and source control.

The Electron main process starts Google's supported Remote Control background service with `agy remote-control start`, forwards its status output to the Terminal panel, and runs `agy remote-control stop` during application shutdown. This service is independent from the interactive PowerShell terminal and from individual headless model requests, so hiding or closing the Terminal panel does not stop it. Set `CLOUDCODE_ANTIGRAVITY_PATH` only when the official CLI is installed somewhere other than `%LOCALAPPDATA%\agy\bin\agy.exe`.

Official integration references: https://www.antigravity.google/docs/cli/headless/ and https://www.antigravity.google/docs/permissions?tab=cli.

## Codex and ChatGPT sign-in

Choose **Codex (ChatGPT)** in the AI Assistant. **Load models** reads the current account status and model catalog through the official local `codex app-server`. If needed, **ChatGPT sign-in** checks the saved session and starts `codex login --device-auth` in a hidden background process. A dialog displays the verification code; the browser opens only when you click its button. CloudCode never receives, stores, or sends the OAuth tokens; Codex keeps them in its own protected local storage.

Select a model and send a message. CloudCode invokes a fresh, ephemeral Codex request under `%APPDATA%\cloudcode-local-companion\runtime\codex\workspace` in the installed app; source runs use `.runtime/codex/workspace`. User configuration and project rules are ignored for these requests. Shell, file-edit, browser, computer-use, app, skill, image-generation, and delegation features are disabled; web search is disabled; the filesystem policy is read-only; and CloudCode rejects any non-text activity reported by the Codex event stream. The prompt contains only the visible conversation and, when explicitly enabled, the current editor file. SSH aliases, keys, configuration, and terminal output are not supplied.

Requirements: the official Codex app or CLI must be installed and `codex` must be available on `PATH`. The current account was verified through ChatGPT sign-in. Account and model availability depend on the signed-in plan. Requests have a 120-second limit and 2 MiB response limit. Conversation history remains in the browser page and is not resumed as a Codex thread.

Official integration references: https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt and https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server.

## SSH configuration details

- Discovery reads the Windows user's home `.ssh\config` and literal/glob `Include` files. It sends only literal host aliases, authorization status, and discovery notices to the browser. It does not read `IdentityFile`, private keys, or `known_hosts`.
- OpenSSH receives the selected alias directly, without overriding its configuration file, identity files, user, hostname, port, agent, or ProxyJump. OpenSSH resolves those settings itself when an action is authorized. Config files are trusted local code: `Match exec` and `ProxyCommand` can execute programs during an actual SSH action.
- Discovery does not run `ssh -G`, because config evaluation can execute `Match exec`. It lists literal aliases from conditional includes as candidates; wildcard-only and negated entries are not selectable. Includes with `%` or environment-variable expansion are reported and skipped. Limits: 16 nested includes, 128 files, 2 MiB total config text. Use literal include paths if needed; no SSH config is modified.
- Connections force `StrictHostKeyChecking=yes` and `BatchMode=yes`. Unknown or changed destination host keys fail; keys are never automatically enrolled. Establish approved host fingerprints through your organization's normal process. Jump-host options come from their own OpenSSH configuration; configure strict checking for those hosts as well.
- Background checks and execution use noninteractive key or SSH-agent authentication. The host **Connect** button automatically falls back to the terminal when interactive authentication is required. OpenSSH handles credentials; CloudCode does not save the password or private key.
- The companion disables agent/X11 forwarding, configured port forwards, local commands, connection sharing, and configured remote commands for its own invocations. Other trusted OpenSSH configuration semantics remain active.

## Security boundaries and limits

Requests require a per-process random bearer token. Host and Origin checks block browser cross-origin access and DNS rebinding. There is no permissive CORS, public listener, key download endpoint, or browser-specified SSH binary/config path. Only the built UI is served. The Content Security Policy prevents external scripts and network requests. The desktop terminal intentionally accepts arbitrary local commands typed by the user and runs them with that Windows account's permissions; AI replies and webpages cannot type into it automatically.

Each SSH action requires a startup-allowlisted, currently discovered alias and matching explicit confirmation. Arguments use a shell-free process launch; only fixed remote interpreter commands are allowed. Source is limited to 64 KiB, output to 256 KiB, runtime to 30 seconds, and concurrency to one action. Timeout terminates the local SSH process tree; this cannot guarantee termination of remote subprocesses. Avoid long-running jobs in this prototype. SSH stderr can include local path and network metadata, visible only in the authenticated local UI.

The launch token protects against unrelated web pages, not malware or another process running as the same Windows user. Do not expose the companion through a reverse proxy or public tunnel. Workspace files and chat histories are local application data; they are not encrypted, backed up, or synchronized to the remote machine. Save affects the workspace copy only.

## Verification

```powershell
pnpm run build
pnpm test
pnpm audit
```

Tests exercise config parsing, recursive includes, cyclic includes, missing configs, alias injection rejection, launch-token checks, hostile Origin/Host rejection, explicit authorization, source size restrictions, concurrency, and serving built UI assets. SSH execution is mocked in API tests. No tests contact a company host. Actual server authentication, jump-host routing, encrypted-key access, and remote runtimes require a separately authorized live test.

OpenSSH reference: https://man.openbsd.org/ssh_config and https://man.openbsd.org/ssh.


### Model Settings (1.0.24)

Open Model panel in the AI Assistant. Quick Add detects supported Groq, OpenRouter, NVIDIA and OpenAI project-key prefixes while typing; Detect & Save encrypts the key locally and fetches models. Prefix detection is a hint, not credential validation. For other key formats use Custom / Self-Hosted, enter a provider name and OpenAI-compatible base URL, and optionally enter a key. Keys are not stored in browser storage. Saved custom profiles can be renamed; saved API entries can be deleted with the adjacent controls.

The Model selector appears after a successful model-list fetch. Fetch Models sits beside the selector. Ollama retains saved-server selection and its editable server URL. For a key-protected Ollama-compatible proxy, use Custom / Self-Hosted with its `/v1` endpoint. Usage stays in the chat footer. Local-only mode uses a switch and blocks external AI requests; it is not an OS-level network firewall or a zero-retention guarantee.

Desktop sign-in is managed separately from terminal panels. Codex's existing session was detected locally during development. Antigravity's piped headless login has not returned a verification URL with the installed CLI; it now reports a timeout instead of hanging. Full interactive OAuth completion remains unverified for both providers. CloudCode does not read or persist their OAuth tokens.

### Autonomous Engineer agent (1.0.25)

Ollama's Local agent list includes **autonomous engineer** and selects it by default for a new profile. Its operating loop requires a short visible plan, one bounded action at a time, inspection of real results, non-interactive commands, and meaningful verification after edits. The profile never asks a model to expose private chain-of-thought. CloudCode's current model integrations remain text-only: selecting this profile does not grant command execution, direct file writes, SSH access, or MCP tool access.
