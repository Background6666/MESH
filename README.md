# MESH Desktop Beta

**Windows source preview · v1.8.34-beta.1**

MESH is a local workspace for coordinating AI agents on Windows. Give a task to one agent or a team, see what each member did, and review the results. If a run stalls, you can pause it, replace a member, or pick it up again after a restart.

### What's new in this Beta

- Open **Fault reports** on the desktop home or project page to preview, copy, or export a plain-text report. After an unexpected exit, the next launch offers a link to the report if MESH managed to save one.
- The desktop keeps up to 50 reports in the data folder's `crash-reports` directory. Reports stay on the computer. They omit prompts, answer text, account credentials, raw exception messages, and absolute paths. Review a report before sharing it.
- Deadline reports distinguish partial output from runs with no recorded answer text. Progress signals alone cannot tell you whether a model is still reasoning. If the input is too long, MESH reports its size and the selected limit before starting a run.
- When a direct task explicitly asks for file contents and the agent only returns write instructions, MESH can request a follow-up within the existing call budget. For one named, changed project file of up to 4 KiB, it checks read permission before including the saved text in the next tool response.

### Claude Code model selection

Open **Accounts → Claude Code → Refresh models**. MESH reads the signed-in client's model list and reasoning levels without sending a prompt. If your client lists Fable or Opus with Max, select the model and effort when assigning a project member. Existing assignments keep their choices. A model listing does not confirm access to a particular model or grant tool permissions.

### DeepSeek Harness

For text chat, sign in to DeepSeek Harness on Windows, refresh the model list and select a supported `deepseek-account/` model. Create a single-member chat without a working directory. Select **Read only**, **Auto** or **Fast Direct**, and the default review setting. Confirm billing for each message. MESH sends the message and recent chat history to the selected model once. This path provides no tools, shell, project files, automatic retry or account fallback. Resend interrupted messages manually.

Local desktop integrations can check `harness.textOnly` in `GET /api/agent-adapters`. With explicit per-message consent, use `POST /api/projects/<id>/runs` with `prompt`, `textOnly: true`, `allowPayg: true`, `permissionLevel: "read_only"`, and the confirmed `textAccountId` and `textModelId`. A changed binding is rejected. This option does not grant project, mobile or remote tool access.

The Accounts panel shows the Windows model catalog, isolated runtime status, read-only access and write-back access separately. A free recheck refreshes the installation status and existing evidence. It sends no prompt. MESH also verifies the exact ACP model selection before sending a request.

The [default DeepSeek Harness service](https://www.deepseek.com/en/harness/terms-of-use/) can spend Open Platform credit, including for text-only replies. MESH treats DSH as metered, including connections saved as subscriptions by previous versions. When metered use is disabled, MESH rejects these requests before starting a run. The desktop now offers a separate paid check with seven isolation probes. Confirming that check does not authorize a task, and confirming a task does not authorize a paid check. The probes and ACP tool tasks still require the isolated runtime. The separate local text channel works without it.

## Quick start

Install [Node.js 24](https://nodejs.org/) on Windows. For Git workspaces, install [Git](https://git-scm.com/) and make sure it is on your `PATH`.

### Install or update on Windows

1. Stop the old Beta with **Ctrl+C**. Leave the old code and its `.local` folder in place.
2. [Download the current ZIP](https://github.com/Background6666/MESH/archive/refs/heads/main.zip) from this repository. Extract it to a **fresh** folder. Open **Install-MESH.cmd** in the extracted folder.
3. The installer lists recognized sibling data folders, including `MESH-main.local`. On first migration select your old data folder (the folder with `studio.sqlite`), paste its full path, or type **NEW** for a first installation. You can also run `node install-beta.mjs --home "D:\Projects\MESH-main.local"`. Keep your original `MESH_BETA_PORT` on first migration if you changed it.
4. Open the local address printed in the terminal. For later launches use `%LOCALAPPDATA%\MESH Desktop Beta\Start-MESH.cmd`. For each future update, run **Install-MESH.cmd** from the newer ZIP. It remembers the data folder and port and keeps prior builds under `versions`.

The installer saves a private SQLite backup under `backups` in the installation folder, tests a copy of existing data against the new build, and checks project and settings records before switching versions. A failed preflight leaves the previous version selected. Keep your data folder. It contains the original database, account files, local skills and profiles. A database backup alone is not a complete copy of these files. Browser settings also depend on using the same browser profile and local address.

Use a trusted ZIP and a dedicated Beta data folder. This installer never downloads code in the background or upgrades the separate production service.

### Diagnose a blocked run

Open **Export diagnostic logs** in the project, choose the last five runs or a single run, and check the preview before saving the JSON. MESH does not send the file anywhere. The report uses anonymous references, relative timestamps, structured status and error codes. Please review it before sharing.

For Claude Code, open **Accounts → Claude Code → Check isolation (free)**. The Windows Beta defaults to isolation discovery off. If you already provisioned the dedicated [MESH-Probe environment](sandbox/wsl/README.md), set `$env:MESH_BETA_SANDBOX = "wsl:MESH-Probe"` in PowerShell and start the Beta from that shell. The status check uses no model quota. Live evidence requires a separate, explicit subscription test. A Linux result for the same version can grant read-only access on Windows. A different version requires fresh evidence. No WSL distribution or Claude login is installed by this ZIP.

### Native project tools

For Codex on Windows, choose the ChatGPT subscription you use in MESH-Probe. Sign in separately inside the isolated environment. Run the seven checks under **Accounts** and give the project workspace permission. MESH checks the selected account, plan and workspace before launching and again before applying changes. If the logins differ or the connection is revoked, MESH stops before starting the next call or applying changes. Organization workspaces require a matching stable workspace ID from both clients. If that ID is unavailable, use platform mode. The Windows host remains read-only after a successful cross-platform check. Existing linked conversations continue in platform mode.

For local Claude Code development, use a Git workspace and select workspace permission. MESH checks that Windows and the isolated CLI use the same Claude subscription and organization. The verified Linux build runs on a copy. Install `bubblewrap` and `socat` inside your dedicated MESH-Probe environment before using native shell commands. The Windows host and team runner keep their own grants. Existing linked conversations stay in platform mode.

The Accounts panel checks for client version and file changes without sending model requests. Live probes require separate confirmation and can consume subscription quota or metered credit. A changed build needs fresh evidence. The panel distinguishes the host permission from native project readiness. Grok Build uses text and MESH tools. The Windows ACP discovery route for DeepSeek Harness only lists models. Text chat uses a separate model service from the installed desktop client. Native DeepSeek Harness and MiniMax Code tasks require verified isolated ACP builds.

### Run without installing

Download and extract the source into a writable folder. Open PowerShell in the folder containing `package.json` and run

```powershell
node start-beta.mjs
```

The desktop app needs no npm install. Keep the terminal open while you work. Press **Ctrl+C** to stop the server.

- **Explore without an account.** Open the [interactive demo](http://127.0.0.1:41942/?demo=1). It uses sample data separate from your projects. Click **EN** in the sidebar if the interface opens in Chinese.
- **Try a restart.** Open the [local workspace](http://127.0.0.1:41942/). Under Accounts, enable **Developer option · Show built-in demo**. Create a project with the built-in mock model and send a message. Stop the server, start it again, and reopen the project to check the saved conversation.
- **Connect a real model.** Start with a test folder and read-only access. Your provider's usage limits and charges apply.

If the default port is busy, run `$env:MESH_BETA_PORT = "42942"` in PowerShell before starting MESH. Open the address printed in the terminal. For MCP clients, copy the configuration generated by that instance and check that `MESH_URL` matches its address.

## What to try

### Continue a conversation or bring in its history

- Under **Accounts**, check a connection to see the local sign-in state, available sessions and the last model call MESH can attribute to that account. This check makes no model calls. A saved API credential alone does not prove access.
- When creating a project, link a compatible local CLI conversation from Codex, Antigravity or Claude Code. Close its original window first. Choose two conversations to form a group. Each member keeps its own provider history. MESH shares recent group exchanges and directs targeted messages only to the selected member. A provider may keep those messages in that member's own session.
- For other chats, import a JSON, JSONL, Markdown or text export. Review and edit the draft before saving. Under **Sessions & memory**, you can share up to 12,000 characters of reference material with the project. Remove secrets first. Saving an empty reference stops future inclusion but cannot recall messages already sent.
- To work on code, open **Sessions & memory** in a linked group and choose a Git repository. Development requires at least two accessible original sessions, connected subscription accounts without fallbacks, explicit approval and an independent review seat. The reviewer can use a separate turn on the same account. Review changes in the isolated worktree before merging. Ordinary group chat stays read-only.

These features cannot sign in to every service automatically or synchronize entire web and desktop chat histories. Shared CLI logins depend on the account currently active on the computer. Check the identity before resuming.

### Plan locally before starting a run

Open **Local director** on the home page or in a project. Select a locally installed Ollama text model and choose **Chat locally** or **Break down task**. For example, ask for a two-step check of a game's start button. Edit the plan before copying it into a task.

The director sends your prompt and up to four recent exchanges to Ollama on this computer. It has no workspace tools and cannot assign work or approve changes. Closing the dialog clears its conversation. The optional model runs separately from the desktop app. Start Ollama on the same computer (default port 11434) and download a text model such as `qwen3:4b-instruct` to try it.

### Verify a change

Ask an agent to edit one named file in a disposable Git project. Compare its report with the file diff, test result and review. MESH checks for actual changes before accepting a requested edit. A handoff means another agent has taken over. The outcome still depends on what that agent delivers.

In platform mode, Codex file operations use the CLI's structured final response. Progress messages cannot trigger edits. Use a Codex CLI build that supports `--output-schema` for these operations.

### Long conversations

Change an earlier requirement, restart MESH, and continue in the same project. MESH keeps the original history locally and sends a shorter excerpt of goals, constraints, progress, and recent messages. The three context settings cap this excerpt at 900, 1,800, or 3,200 characters.

The local summarizer uses rules and can miss details. Put lasting requirements in the project rules. To continue a provider's native CLI session, link it explicitly.

### Resuming after a budget pause

If a single agent finishes a read-only request and the first plain-text reply puts the run over budget, MESH can reuse that reply after you raise the limit. This avoids paying for the same answer twice. The key inputs and permissions must still match.

The reuse window is 24 hours. It does not set a data deletion deadline. A fallback reply is eligible only when MESH can identify the account and verify that routing rules, permissions and inputs still match. Tool calls, file edits and native CLI sessions are excluded.

MESH now reserves room for context and possible fallback calls before sending a request. A low budget can pause a run before the first call. Actual provider usage can still exceed the estimate.

### Choosing a team

In smart work mode with write access, MESH compares similar tasks from the same project over the past 30 days. It can switch from a team to a single agent when all four conditions hold.

- Each approach has at least four qualifying runs.
- The single agent passed the first check on at least 80% of those runs.
- Its adjusted pass rate leads by at least 20 percentage points.
- It used fewer model calls before review, measured by the median.

Manual team choices and independent reviews still apply.

### Handing work to another agent

Read-only tasks with search access start with a short file list. Agents can search and read more files as needed. The MCP tools `mesh_handoff_context` and `mesh_status` return compact JSON by default. Pass `{"full":true}` for the full handoff.

## Local data and privacy

The portable launcher (node start-beta.mjs) creates a data folder next to the source folder. For example, `MESH-main` gets a sibling folder named `MESH-main.local`. If your projects seem to disappear after a move or rename, check the data path printed in the terminal. To keep a fixed location, set `MESH_BETA_HOME` to a dedicated empty directory outside the source tree before the first launch and use it on every start.

The beta uses its own database, skills directory, and browser profile. Automatic account import, background automations, and WSL discovery are off by default.

Keep the local port private. Leave credentials, project conversations, the data folder, and unredacted logs out of bug reports.

## Tests and feedback

| Command | What it checks |
| --- | --- |
| `node --test test/preview-beta.test.ts` | Project and message recovery across two launches in a temporary folder |
| `npm run test:beta` | Context summaries, routing, budgets, and handoffs |
| `node test/verify-all.mjs --fast --studio-shards 3` | Offline desktop regression suite with Node.js 24 and Git |

The ZIP includes a Windows command launcher for local Beta installation. Mobile builds, relay deployment and the installed production service are separate. The portable launcher alone does not migrate data across renamed folders.

If you have a fault report, include its error code and the relevant redacted lines.

To [report a problem](https://github.com/Background6666/MESH/issues), include your Windows and Node.js versions, how you connected the model, the shortest steps to reproduce the problem, and what you expected to happen.

## Credits

Thank you to [Happy](https://github.com/slopus/happy) and its contributors. We drew on Happy's open-source code and design for session continuity, task handoffs, and remote collaboration. We also consulted [Happy Agent](https://github.com/slopus/happy-agent) and [Happy Desktop](https://github.com/slopus/happy-desktop). MESH is an independent project.

The [third-party notices](THIRD_PARTY_NOTICES.txt) include the upstream copyright statements, MIT license texts, and references to other applicable notices. Third-party code remains under its original licenses.

## Beta license

You may try, study, and modify MESH for personal, noncommercial use. Feedback and contributions are welcome. Selling MESH or distributing it commercially requires permission. See the [Beta license](LICENSE) for the full terms in Chinese.
