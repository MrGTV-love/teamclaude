# Runbook: cutover from teamclaude 1.0.8 to the affinity fork

**Who runs this:** the founder. Every step is on this Mac.
**What it changes:** the proxy that every Claude Code session uses, on port 13456.
**Read first:** the plan, `docs/plans/2026-09-22-1906-feat-conversation-affinity-rotation-plan.md`, sections Success Criteria and U10.

---

## 0. Facts this runbook depends on

These were checked on 2026-09-24. Check them again before you start.

| Fact | How to check | Value on 2026-09-24 |
|---|---|---|
| The live proxy is 1.0.8 with two hand edits, run by hand in a terminal | `ps -o command= -p $(lsof -tiTCP:13456 -sTCP:LISTEN)` | `node ~/.nvm/versions/node/v24.4.1/bin/teamclaude server` |
| The launchd service is off | `ls ~/Library/LaunchAgents \| grep teamclaude` | `com.greentree.teamclaude.plist.disabled` |
| Live config and state | `ls -l ~/.config/teamclaude*.json` | both mode 0600 |
| Accounts | `curl -s -H "x-api-key: <proxy apiKey>" http://127.0.0.1:13456/teamclaude/status` | 4 OAuth accounts, 1 disabled |
| `distributeSessions` in the live config | `grep -o '"distributeSessions"[^,}]*' ~/.config/teamclaude.json` | not set (off) |
| Quota probe in the live config | `grep -o '"quotaProbeSeconds"[^,}]*' ~/.config/teamclaude.json` | `900` (on, every 15 min) |

The fork lives at `~/Projects/teamclaude`, branch `feat/conversation-affinity`.

**Every new terminal: run `nvm use 24.4.1` first.** nvm loads lazily in this shell. Until it loads, `teamclaude` (the 1.0.8 CLI) is not on the PATH. After it, `teamclaude` is the 1.0.8 CLI and `node` is v24.4.1. (The `tc` wrapper in `~/.zshrc` also works for 1.0.8 commands.)

## 1. Rules for the whole cutover

1. **Never install the fork with `npm install -g`.** That replaces the 1.0.8 global install, and its hand edits are lost. Run the fork by its path: `node ~/Projects/teamclaude/src/index.js …`.
2. **Never try to update either copy.** 1.0.8 has no `update` command. The fork refuses to update itself when it runs from a git checkout (it says to use `git pull`). Upstream fixes come in only through section 10.
3. **One process per token.** Two processes that share one account refresh the same refresh token and break each other. The trial uses its own config file that holds only the trial account, and the live 1.0.8 must not touch that account during the trial (section 4).
4. **Do not run `teamclaude accounts` (1.0.8) while two proxies run.** It refreshes every OAuth token that expires within 5 minutes, disabled accounts included, and it does not tell the running server. Check accounts through the `/teamclaude/status` endpoint instead.
5. **Backups hold live OAuth tokens.** Keep them in `~/teamclaude-cutover-backups/` (outside every git repo), directory mode 0700, files mode 0600. Delete them when you no longer need a rollback.
6. **Never hold `~/.config/teamclaude.json` open in an editor while a proxy runs.** The proxy writes each refreshed token to that file. An editor save made after such a write puts the old, already-rotated token back. Change the file only with the one-shot commands below (read, change, write in one step), or while no proxy runs.
7. **Stop and ask** if a step's check fails. Do not improvise on the live proxy.

**Merge a config example into the live config** (used in sections 5 and 6; `<EXAMPLE>` is `baseline.json` or `affinity.json`):

```sh
node -e 'const fs=require("fs"),os=require("os");const live=os.homedir()+"/.config/teamclaude.json";const add=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const c=JSON.parse(fs.readFileSync(live,"utf8"));c.distributeSessions=add.distributeSessions;c.affinity={...c.affinity,...add.affinity};fs.writeFileSync(live,JSON.stringify(c,null,2)+"\n");console.log("merged",process.argv[1])' ~/Projects/teamclaude/docs/config-examples/<EXAMPLE>
```

## 2. Prepare the fork (no effect on the live proxy)

```sh
nvm use 24.4.1
cd ~/Projects/teamclaude
git status --short          # expect: nothing
git log --oneline -1        # note the commit you are running
npm ci                      # dev dependencies, for the tests only
npm test                    # expect: all pass
node src/index.js version   # expect: 1.1.21-affinity.0
```

## 3. Back up the live config and state (plan U10 step 1)

```sh
umask 077
mkdir -p ~/teamclaude-cutover-backups
cp -p ~/.config/teamclaude.json       ~/teamclaude-cutover-backups/teamclaude.json.1.0.8
cp -p ~/.config/teamclaude.state.json ~/teamclaude-cutover-backups/teamclaude.state.json.1.0.8
ls -l ~/teamclaude-cutover-backups/   # expect: -rw------- on both
```

Check that 1.0.8 still starts against both backups, on a spare port, without touching the live process:

```sh
cp -p ~/teamclaude-cutover-backups/teamclaude.json.1.0.8       /tmp/tc-check.json
cp -p ~/teamclaude-cutover-backups/teamclaude.state.json.1.0.8 /tmp/tc-check.state.json
# edit /tmp/tc-check.json:
#   - set "proxy": { "port": 13499, ... }
#   - set every account "disabled": true
#   - set "quotaProbeSeconds": 0
TEAMCLAUDE_CONFIG=/tmp/tc-check.json teamclaude server --headless &   # 1.0.8
curl -s -H "x-api-key: <proxy apiKey>" http://127.0.0.1:13499/teamclaude/status | head -c 200
kill %1; wait %1; rm -f /tmp/tc-check.json /tmp/tc-check.state.json   # wait: 1.0.8 saves state as it exits
```

Both edits matter. With every account disabled and the quota probe off, the check copy refreshes no tokens. (The 1.0.8 quota probe refreshes disabled accounts too. A refresh here would write new tokens into a file you then delete, and leave the live proxy with dead refresh tokens.)

## 4. Trial run on a second port (plan U10 step 2)

Goal: one real Claude Code session on the fork with affinity on, while 1.0.8 keeps serving everything else.

1. Pick the trial account `<TRIAL>` (not the second person's account).
2. Stop the live 1.0.8 from touching `<TRIAL>`. Its quota probe refreshes disabled accounts, so turn the probe off first, then disable the account. Each command tells the running 1.0.8 server to reload.
   ```sh
   teamclaude probe off                # 1.0.8 CLI; expect: Quota probe disabled
   teamclaude disable "<TRIAL>"        # 1.0.8 CLI; expect: Reloaded running server.
   curl -s -H "x-api-key: <proxy apiKey>" http://127.0.0.1:13456/teamclaude/status
   #   expect: <TRIAL> shows "disabled": true
   ```
   Live capacity is now one account smaller, and live quota is passive only, until step 7.
3. Make the trial config: copy the live config, keep only `<TRIAL>` in `accounts` (with its tokens), **delete its `"disabled": true`** (step 2 set it for the live 1.0.8 only), set `proxy.port` to `13457`, and merge in `docs/config-examples/affinity.json`.
   ```sh
   umask 077; mkdir -p ~/teamclaude-cutover-backups/trial
   # write ~/teamclaude-cutover-backups/trial/teamclaude.json as described
   ```
4. Start the fork on the trial port (terminal A):
   ```sh
   TEAMCLAUDE_CONFIG=~/teamclaude-cutover-backups/trial/teamclaude.json \
     node ~/Projects/teamclaude/src/index.js server
   ```
5. In terminal B, start one Claude Code session against it:
   ```sh
   ANTHROPIC_BASE_URL=http://127.0.0.1:13457 claude
   ```
   Work normally for a while. Check the log in terminal C:
   `node ~/Projects/teamclaude/src/index.js log summary --path ~/teamclaude-cutover-backups/trial/teamclaude-requests.jsonl`.
6. **Restart test** (the plan's open question: what does Claude Code do when the port refuses connections?). A normal Ctrl-C drains: the in-flight turn finishes on the old process, so no request meets a refused port. To test a real refusal:
   1. While the session is mid-turn, press Ctrl-C **twice** in terminal A. The fork exits at once, and nothing listens on 13457.
   2. Wait about 10 s, so the session tries at least one request against the closed port.
   3. Start the fork again in terminal A (the command in step 4).
   4. Write down what the session did: it retried by itself, it showed an error, or it lost the turn.
7. End the trial. Order matters: the fork may have rotated `<TRIAL>`'s refresh token, and 1.0.8 must not start using the old one.
   1. Stop the fork in terminal A and wait until it has exited.
   2. Copy `accessToken`, `refreshToken` and `expiresAt` for `<TRIAL>` from the trial config into `~/.config/teamclaude.json`. 1.0.8 is still running, so use this one-shot command, not an editor (rule 6):
      ```sh
      node -e 'const fs=require("fs"),os=require("os");const live=os.homedir()+"/.config/teamclaude.json";const trial=JSON.parse(fs.readFileSync(os.homedir()+"/teamclaude-cutover-backups/trial/teamclaude.json","utf8"));const c=JSON.parse(fs.readFileSync(live,"utf8"));const n=process.argv[1];const t=trial.accounts.find(a=>a.name===n),a=c.accounts.find(a=>a.name===n);if(!t||!a)throw new Error("no account named "+n);for(const k of ["accessToken","refreshToken","expiresAt"])a[k]=t[k];fs.writeFileSync(live,JSON.stringify(c,null,2)+"\n");console.log("copied tokens for "+n)' "<TRIAL>"
      # expect: copied tokens for <TRIAL>
      ```
   3. Only then give the account back to 1.0.8 and restore the probe:
      ```sh
      teamclaude enable "<TRIAL>"         # 1.0.8 CLI; expect: Reloaded running server.
      teamclaude probe 900                # the value from the section 0 table
      ```

## 5. The swap from 1.0.8 (plan U10 step 3)

1.0.8 has no drain bound: when you quit it, it closes the port at once and waits, with no time limit, for open streams to end. A second Ctrl-C kills it and cuts them.

1. Choose a moment with **no active Claude Code turn** anywhere. Keep at least one existing session open, for the check in step 5. **Start no new Claude Code session until step 5 is done:** 1.0.8 `teamclaude run` launched while port 13456 is closed skips the proxy for that session's whole life.
2. Stop 1.0.8 in its terminal (Ctrl-C / `q`). Wait until it has exited.
3. Now that no proxy runs, add the baseline settings (`distributeSessions: true`, `affinity.enabled: false`) with the merge command from section 1, `<EXAMPLE>` = `baseline.json`. The request log is on by default.
4. At once start the fork on 13456:
   ```sh
   node ~/Projects/teamclaude/src/index.js server
   ```
5. Check it:
   ```sh
   node ~/Projects/teamclaude/src/index.js status                          # expect: 4 accounts, 1 disabled
   node ~/Projects/teamclaude/src/index.js status --json | grep '"version"'  # expect: 1.1.21-affinity.0
   ```
   Send one Claude Code turn **from a session started before the swap** and see it succeed. (Those sessions use `http://localhost:13456`. The fork listens on 127.0.0.1 only, while 1.0.8 listened on every interface, so this proves the old sessions still reach it.)
6. The request log is now `~/.config/teamclaude-requests.jsonl` (mode 0600).

**Baseline week.** Leave affinity off for about a week of normal work. Then record:

```sh
node ~/Projects/teamclaude/src/index.js log summary --since 7d --json > ~/teamclaude-cutover-backups/baseline-summary.json
```

## 6. Switch affinity on (plan U10 step 4)

Every live conversation pays one cache rebuild at this point.

1. The fork is running, so do not open the config in an editor (rule 6). Run the merge command from section 1 with `<EXAMPLE>` = `affinity.json` (sets `affinity.enabled: true`).
2. Apply it without a restart: press `R` in the TUI, or `curl -s -X POST -H "x-api-key: <proxy apiKey>" http://127.0.0.1:13456/teamclaude/reload`.
   - Apply at once: `affinity.enabled`, the weekly exemption, `streamCap`, `queueWaitMs`, `requestBudgetMs` and `drainSeconds`.
   - Needs a restart: `affinity.requestLog`.
   - If the fork runs as a launchd service, a `drainSeconds` change also needs `service install` again (section 7).
3. **Affinity week.** After about a week:
   ```sh
   node ~/Projects/teamclaude/src/index.js log summary --since 7d --json > ~/teamclaude-cutover-backups/affinity-summary.json
   ```
   Compare the two summaries against the plan's Success Criteria:
   - gated 429s per account: none in a storm, and zero while any account has headroom;
   - conversations that stayed on their start account: most;
   - cache-read share: higher than the baseline.
   Headerless (`request_scoped`) 429s and 429s in flight at a hold are reported apart and do not count against the criteria.

## 7. Restarting the fork later (plan U10 step 5)

The fork drains on SIGTERM, SIGINT (Ctrl-C) and TUI quit: it stops accepting connections, lets open streams finish for up to `affinity.drainSeconds` (default 150 s), saves state, then exits. A second Ctrl-C exits at once.

To restart with no refusal gap, use a second terminal. Stop the old process. Start the new one as soon as the old one prints `Draining …`, or has exited if nothing was in flight (it prints `Draining …` only when requests are open). The new process can serve while the old one finishes its streams.

What survives a restart (affinity on only):

- **Conversation pins survive.** The state file `~/.config/teamclaude.state.json` (mode 0600) holds a `pins` table. On start, the fork maps each pin back to its account by account UUID, so a reordered `accounts` list is fine. Pins idle more than 1 h, and pins on removed or disabled accounts, are dropped.
- **Pins on accounts with no UUID (API-key accounts) do not survive.** Those conversations get a new placement after a restart.
- **Soft marks and blocked-run counts do not survive.** They live in memory only. A blocked run ends by itself within about 60 s. A lost soft mark only delays one soft move.
- With affinity off, the fork writes no `pins` table. 1.0.8 and plain 1.1.21 ignore the key.

If you later run the fork as a launchd service (`node ~/Projects/teamclaude/src/index.js service install`), the generated plist carries `ExitTimeOut` = drain bound + 15 s. After changing `affinity.drainSeconds`, run `service install` again.

## 8. Rollback to 1.0.8 (plan U10 step 6)

1. Stop the fork and **wait for its drain to finish** (1.0.8 has no config lock; do not let both run).
2. Restore the non-token settings from the backup, but **keep every account's `accessToken`, `refreshToken` and `expiresAt` from the current `~/.config/teamclaude.json`**. The fork may have rotated them, and the backup's old refresh tokens may no longer work.
   ```sh
   # start from the backup, then copy the three token fields per account from the current file
   ```
   Remove the `affinity` object and set `distributeSessions` back to what the backup had (unset).
3. Start 1.0.8: `teamclaude server` (after `nvm use 24.4.1`).
4. Check it serves one request per account. 1.0.8 has no `switch` command: in its TUI, press `s` to switch to each enabled account in turn and send one Claude Code turn on each.
5. 1.0.8 reads only `quota` from the state file and ignores the fork's extra keys (such as `pins`). On its first save it writes only `quota`, so the saved pins are gone. That is fine: 1.0.8 does not use them.

## 9. Sessions and headers (plan U10 step 7)

- Sessions started before the cutover keep using the URL that 1.0.8 `teamclaude run` gave them, `ANTHROPIC_BASE_URL=http://localhost:13456` (or the MITM route). Nothing changes for them; section 5 step 5 checks that they reach the fork.
- New sessions may set `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` so a later version of the log can tell main, subagent and auxiliary requests apart. It is optional.

## 10. After the cutover

- Delete `~/teamclaude-cutover-backups/` once rollback is no longer needed (it holds live tokens).
- Keep upstream fixes flowing: `git -C ~/Projects/teamclaude fetch upstream --tags` and rebase `feat/conversation-affinity` onto a new tag when one matters. Run `npm test` before running the result.
