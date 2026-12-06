# First-responder agent

The optional first-responder agent chooses between one local saved model and the existing Unity workflow. It is disabled by default and does not replace specialist agents or skills.

In Unity settings, choose a saved local model under **Local first responder**, enable **Automatically choose one model or Unity**, and save. Select Unity or Unity Offline for the action. An explicit specific-model selection bypasses this agent. Turning the switch off uses Unity directly; saved task routes remain attached to their original runs.

The first responder sees the current task and a bounded summary of recent user/assistant messages, plus the names and IDs of the allowed local models. It receives no executable tools. Before classification, Ollama may load the selected model for up to 60 seconds, with cancellation and a completed-loading confirmation. Warm-up uses the same 8K context size as classification to avoid repeated context-size reloads. The decision itself retains its separate 15-second timeout and short output budget. Ollama receives a JSON schema with thinking disabled and a two-minute keep-alive. No model is installed automatically or globally unloaded by this runtime path.

- `single`: use the first responder itself or a configured local Worker for the run, without automatic Expert escalation.
- `unity`: use the existing local Workers and Expert escalation workflow. Workspace Expert dispatch requires approval even if the ordinary Unity confirmation setting is off.
- Invalid, unavailable, or timed-out decisions: use the configured local first responder. Invalid output cannot select a cloud model or grant permission.

Workspace decisions are saved before the execution loop begins. Resume reuses the saved route instead of classifying or replaying the task. Changed or removed single-model bindings require a new task. Unity Offline and global local-only settings remain local; enabling local-only cannot upgrade a saved offline route to online.

Plan Mode remains read-only. Act Mode retains existing workspace approvals and user-configured auto-approval. Routing cannot approve an action, change the local/SSH target, or authorize publishing. GitHub issue/PR drafting uses the same local routing decision, but remains text-only. Expert sharing and publication keep their separate review flows.

## Verification

Run `pnpm rust:test`, `pnpm typecheck`, `pnpm lint`, `pnpm rust:fmt`, `pnpm rust:ui:build`, and `pnpm rust:smoke:routing`. The routing smoke check is also part of `pnpm rust:verify` and the production gate.

The mock-provider tests cover strict decisions, local allowlists, fallback, specific-model bypass, cancellation, approval before file writes, saved routes, rejected Expert review, and zero Expert requests in offline mode. The isolated UI check covers toggle persistence and preservation of existing Worker, Expert, and privacy settings.

Live model routing quality, cold-start latency, and macOS performance require separate measurements before release. A passing mock test is not a live-model benchmark.

## Talk to the agent

Open **Agent → Talk to the agent** in the workspace composer. Describe which saved model should plan, implement, review and test, and finish. The local first responder returns a proposal or asks for clarification. No provider is hardcoded to a role, and unknown model IDs or changed model bindings are rejected. A connection with multiple possible models must first have the desired exact model saved in its provider settings; CLI defaults are shown explicitly.

Review the proposed team, adjust the connections or correction limit if needed, and choose **Save workflow**. Saving enables it for this workspace. The workflow has its own on/off switch. It applies when the global first responder is enabled and Unity is selected; explicit specific-model selections bypass it. An enabled, reviewed workspace workflow takes precedence over the automatic single-model classifier so its assignments are honored.

The saved loop is **Plan → Implement → Review and test → Finish**. Failed review returns findings to planning, then implementation, then a fresh review. The default allows three correction cycles; two identical consecutive blocking findings or the shared 128-turn budget pause the task. Resume is explicit. Plan Mode stops after planning and never silently switches to Act.

Planning exposes inspection tools. Implementation retains ordinary workspace approvals and the user's configured workspace auto-approval. Review exposes inspection and approved `run_tests`, but no file-editing or general command tool. Checks run with the user's account and can produce build artifacts; this is not OS containment. Review cannot claim a passing edited implementation without actual successful checks during that review stage. Finish can save a local PR draft when requested but has no publishing tool. Publishing remains the existing separate review flow.

Each cloud stage asks before sending the task, same-chat context, workflow instructions and recorded file/tool observations. Rejection, expiry, cancellation and offline/local-only mode stop dispatch. Offline mode does not silently substitute a model. Task records preserve the workflow snapshot, stage, findings and tool results; resumed stages need fresh cloud consent and do not automatically replay previous actions. Changes to workspace defaults affect new tasks only.

Workflow settings are stored separately from `agent-context.json`, credentials and existing chat files, with optimistic revisions and atomic replacement. Workflow conversation proposals do not save settings or run tools. Closing/cancelling a proposal preserves the saved configuration.

Additional checks cover exact-model proposals without saving, stage permissions, cloud rejection/offline blocking, actual edit/test approvals, a failed-test correction loop, premature success rejection, valid cross-model tool history, workspace/revision isolation, and the conversation/review/save controls in an isolated desktop fixture.
