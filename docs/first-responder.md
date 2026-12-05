# First-responder agent

The optional first-responder agent chooses between one local saved model and the existing Unity workflow. It is disabled by default and does not replace specialist agents or skills.

In Unity settings, choose a saved local model under **Local first responder**, enable **Automatically choose one model or Unity**, and save. Select Unity or Unity Offline for the action. An explicit specific-model selection bypasses this agent. Turning the switch off uses Unity directly; saved task routes remain attached to their original runs.

The first responder sees a bounded summary of the four most recent user/assistant messages, plus the names and IDs of the allowed local models. It receives no executable tools. Its decision has a 15-second timeout and a short output budget. Ollama receives a JSON schema with thinking disabled. No model is installed automatically.

- `single`: use the first responder itself or a configured local Worker for the run, without automatic Expert escalation.
- `unity`: use the existing local Workers and Expert escalation workflow. Workspace Expert dispatch requires approval even if the ordinary Unity confirmation setting is off.
- Invalid, unavailable, or timed-out decisions: use the configured local first responder. Invalid output cannot select a cloud model or grant permission.

Workspace decisions are saved before the execution loop begins. Resume reuses the saved route instead of classifying or replaying the task. Changed or removed single-model bindings require a new task. Unity Offline and global local-only settings remain local; enabling local-only cannot upgrade a saved offline route to online.

Plan Mode remains read-only. Act Mode retains existing workspace approvals and user-configured auto-approval. Routing cannot approve an action, change the local/SSH target, or authorize publishing. GitHub issue/PR drafting uses the same local routing decision, but remains text-only. Expert sharing and publication keep their separate review flows.

## Verification

Run `pnpm rust:test`, `pnpm typecheck`, `pnpm lint`, `pnpm rust:fmt`, `pnpm rust:ui:build`, and `pnpm rust:smoke:routing`. The routing smoke check is also part of `pnpm rust:verify` and the production gate.

The mock-provider tests cover strict decisions, local allowlists, fallback, specific-model bypass, cancellation, approval before file writes, saved routes, rejected Expert review, and zero Expert requests in offline mode. The isolated UI check covers toggle persistence and preservation of existing Worker, Expert, and privacy settings.

Live model routing quality, cold-start latency, and macOS performance require separate measurements before release. A passing mock test is not a live-model benchmark.
