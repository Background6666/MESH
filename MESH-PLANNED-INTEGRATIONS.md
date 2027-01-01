# MESH planned integrations

The five end-to-end capabilities below are not complete. Several already have working pieces in MESH. These small modules hold decision rules that can be tested before the missing pieces are built; no running code imports them. Each capability exports a status that says `planned`, `enabled: false` and why. The status describes the complete capability, not the absence of all related code.

| Capability | Module | Status export |
|---|---|---|
| Durable notifications | `src/planned-notifications.ts` | `durableNotifications` |
| Self-update | `src/planned-self-update.ts` | `selfUpdate` |
| Phone voice | `src/planned-phone.ts` | `phoneVoice` |
| Direct transport | `src/planned-phone.ts` | `directTransport` |
| AI and session connectors | `src/planned-connectors.ts` | `sessionConnectors` |

Run the tests on Node 24 with `node --test test/planned-capabilities.test.ts`. They are also included in `npm test` and the fast gate. The guard test fails if running code imports a scaffold or a capability is marked enabled, so wiring one up has to be deliberate.

This is an initial scaffold, not a full audit. Existing MESH pieces include `src/team-discussion-mcp.ts`, `src/mobile-link.ts`, `web/mobile-remote.js`, `web/mobile-link-crypto.js`, `remote-relay/`, `mobile-ios/`, `src/workflow.ts` and `src/notifications.ts`. Check these implementations and their tests before starting the next step below. The current scaffolds do not replace or invoke them.

## Durable notifications

- **Today:** `TeamTasks.overview` marks the events worth a reminder, but only when a page polls. `src/notifications.ts` keeps Gmail and WeCom drafts, and confirming one sends nothing.
- **Scaffold:** `newDeliveries` makes one record per event, person and channel. `stepDelivery` takes it through sending, acceptance and being seen, with limited retries. If MESH restarts mid-send, the delivery becomes `uncertain` and waits for a person, unless the channel can safely take a repeat.
- **Does not work yet:** nothing is stored or sent. A "needs clarification" reminder also has no source, because AI Boss questions are not recorded as team events.
- **Next step:** add a delivery table to the team database, fill it from `overview` and send to a simulated channel. The table name must start with `team_`, or `TeamStore` will refuse to open the database.
- **Acceptance tests**, all with the simulated channel:
  1. Approval, completion, failure, clarification and resume each produce one reminder per person, including after a restart.
  2. Stopping MESH mid-send never sends a second email or WeCom message unless a person asks for it.
  3. Removing a member cancels their queued reminders. `TeamTasks.revocations` is the hook, but it also fires when someone only loses permission to start tasks, so check membership first.
  4. Drafts confirmed before sending existed are never sent (`confirmedForSending`). People confirmed them on the promise that nothing would go out.

## Self-update

- **Today:** according to the design document, MESH marks old runs as interrupted at startup and keeps operations with unknown outcomes for a person to confirm. `TeamRunner.drainTurns` waits for the current model call, and a lock keeps two runners out of one state directory.
- **Scaffold:** `stageProblems` checks the gate report. `stepUpdate` covers draining, checkpointing, switching, health checks and rollback, including what to do if the launcher crashes in any phase. `updateProgress` reports steps, and `runsToResume` lists only the runs the update itself paused.
- **Does not work yet:** nothing drains, switches, checks or restarts. The limits of 10 minutes for draining and 2 for health checks are starting guesses.
- **Next step:** show that the previous version can run on a database the new version has already changed, because rollback depends on it. Then build a small launcher outside the release directory, because a version that fails to start cannot roll itself back.
- **Acceptance tests**, on temporary copies and never in the release environment:
  1. The previous version runs normally on a database the new version has used.
  2. Killing the launcher in each phase ends with one working version or a clear request for an operator, and no run starts twice.
  3. A version that crashes at startup is replaced by the previous one without help.
  4. A run that a person paused before the update is still paused after it.
  5. An external operation with an unknown outcome prevents the switch.

## Phone voice

- **Today:** a task is submitted as text through `TeamTasks.enqueue`. Approvals are a separate action in `TeamTasks.control`.
- **Scaffold:** `voiceInput` chooses on-device dictation or typing, with no cloud option. `stepSpeech` requires a person to confirm the text, and a late recognition result cannot change it.
- **Does not work yet:** there is no microphone, speech recognition or phone screen behind it.
- **Next step:** in the iPhone app, check `supportsOnDeviceRecognition` for the current language and set `requiresOnDeviceRecognition` on every request.
- **Acceptance tests**, on a real iPhone after `node test/verify-mobile.mjs` passes:
  1. Dictation works in airplane mode.
  2. A language without on-device support goes straight to typing.
  3. Nothing is submitted until the text is confirmed, and editing it means confirming again.
  4. Saying "approve" never approves anything.

## Direct transport

- **Today:** `src/mobile-link.ts`, `web/mobile-remote.js`, `web/mobile-link-crypto.js` and `remote-relay/` implement the paired mobile link and encrypted relay. This scaffold only describes a possible direct-first route; it does not claim that direct transport is implemented.
- **Scaffold:** `chooseRoute` prefers a direct path, then the relay, and otherwise lets messages wait. It uses a path only if it is end-to-end encrypted and the computer proves its paired identity. `receiveMessage` drops repeats and notices gaps when the route changes.
- **Does not work yet:** no connection is opened and no key is read. The LAN connection is left out, because its encryption could not be checked here.
- **Next step:** read the relay's handshake, message format and any existing route selection. `receiveMessage` assumes each sender numbers its messages, so confirm that first.
- **Acceptance tests**, after `node test/verify-mobile.mjs` passes:
  1. Moving from relay to direct and back neither loses nor repeats a message.
  2. A computer with a different key is never used, and the mismatch is reported.
  3. Revoking the pairing stops both paths.
  4. With no network, messages wait, then arrive once after reconnecting.

## AI and session connectors

MESH's own sessions are separate from chats in a provider's app. MESH cannot attach to a chat that is already open there.

- **Today:** `TeamAi` runs MESH-managed sessions; `src/team-discussion-mcp.ts` lets an outside AI join project discussion with a connector token. `src/agent-harness.ts` includes CLI and ACP launch paths. These are separate from attaching to an already-open chat in a provider app.
- **Scaffold:** `sessionRoute` picks a MESH session, the discussion or a provider session, or says why none applies. An open chat is always refused. `acpLoadsSessions` reads whether an ACP agent reports that it can reload a session.
- **Does not work yet:** resuming a provider's session. MESH never sends ACP `session/load`. The harness also starts Codex with `--ephemeral` and Claude Code with `--no-session-persistence`, which leave nothing to resume.
- **Next step:** inspect the actual ACP initialize response and provider behavior before offering session resume. Until then, keep the `provider_session` route unwired. Do not infer resumability from an agent name or model.
- **Acceptance tests:**
  1. No screen offers to attach a chat that is open in another app.
  2. MESH resumes a provider session only if MESH created it and the installed build reports `loadSession`.
  3. Resuming goes through `AgentChecks.requireFor` and the project grant like any other call.
