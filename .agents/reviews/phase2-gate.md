# Phase 2 gate

## 1. npm ci (clean node_modules) - PASS (14 s)
## 2. npm run verify x3 - PASS (157 s, 157 s, 156 s)
Each run exit 0: 114 suites passed, 2580 tests passed, 2 skipped (2582); coverage 96.79% lines (96.78% on run 3). No hang, no flakiness seen.
## 3. npm run e2e - PASS (41 s, 15 of 15 specs); check:test-leftovers: "No test leftovers."
Specs: backlog (4 incl. keyboard-only complete/start sprint), board (5 incl. axe, drawer, Settings Board/Members tabs), live-updates (2), setup-wizard (4). All passed, including axe in light and dark.
Screenshots reviewed (all 22 written by this run; setup-wizard-setup-complete.png is stale from 15:31 and was not rewritten, so not reviewed):
- backlog-sections.png: full Backlog, Sprint 6 active (12 items), Sprint 7 planned, 28-item backlog with Rank/move/Archive buttons, blocked flags in red; long page, plain styling, centred item titles of uneven width, nothing cut off.
- backlog-sections-dark.png: same page in dark theme; text and blue links readable, no contrast problems.
- backlog-filtered.png: filter Type=bug, 3 items in Sprint 6 and 3 in Backlog, "Clear filters" shown, "(filtered)" counts; fine.
- backlog-complete-sprint.png: "Complete Sprint 6" modal with carry-over selects over a dimmed page; the item list inside the dialog is clipped by an inner scroll area (last row cut off, scrollable); the dim overlay only covers the first viewport height (about 720 px) of the full-page capture, a capture artifact; fine otherwise.
- backlog-start-sprint.png: "Start Sprint 7" modal, commitment of 9 items and 29 points, list clipped at the bottom as scrollable; "Sprint 6 completed. 9 items carried over." banner with Dismiss; fine (same overlay-height capture artifact).
- board-columns.png: Board with To Do / In Progress / Review / Done columns, WIP counts, blocked card in red; the Done column runs off the right edge at 1280 px (horizontal scroll, its right border is cut); otherwise fine.
- board-columns-dark.png: same in dark theme; red blocked text and links readable; same Done column overflow.
- board-after-move.png: "DEMO-74 moved to In Progress." status message with Dismiss, To Do now empty with "No cards."; In Progress WIP 4 of 8; focus ring on the moved card's select; fine.
- drawer-item.png: item drawer for DEMO-62 on the right (Title, Description, Preview, Points, Priority, Assignee, Labels, Parent); drawer cut at the bottom of the viewport (scrolls), dim overlay again ends at the capture height; fine.
- drawer-item-dark.png: same in dark; readable.
- settings-board.png: Settings > Board tab: name, key, time zone, working days, sprint length, column editor with WIP limits, add column, archive board; nothing broken.
- settings-members.png: Members table (6 demo users plus Anson as Member), role selects, Remove buttons, invite form, "No open invite links."; table columns are tight and centre-aligned, otherwise fine.
- settings-members-dark.png: same in dark; fine.
- setup-wizard-setup.png: Step 1 of 3 form, five labelled fields with hints; fine.
- setup-wizard-setup-wrong-code.png: red error summary plus inline error "The setup code is not correct...", focus on the code field, other fields kept; fine.
- setup-wizard-board-step.png: Step 2 of 3 "Create the first board": name, key, time zone, working days, columns editor, autonomy radios, Create board / Skip for now; long but nothing broken.
- setup-wizard-invite-step.png: Step 3 of 3 "Invite people", role select, Create invite link, Skip and finish; the sidebar ends mid-page (it is only as tall as its content), plain.
- setup-wizard-invite-link.png: modal "Invite link for a Member", shown-once warning, link in a selected field with Copy/Revoke/Close; the link text is truncated at the field edges and the buttons sit tight under the input; the link holds a throwaway invite token from the e2e server, which is already stopped.
- setup-wizard-invite-accept.png: "Accept invite" page, join Wizard Team as Member, create-account form; fine.
- setup-wizard-board.png: Board page for "Wizard Team (WIZ)" with the empty state "There is no sprint to show yet..." and link to Backlog; fine.
- setup-wizard-settings-account.png: Settings > Account: profile, change password, sessions list; the board selector reads "Choose a board" on this page; fine.
- setup-wizard-login.png: "Sign in" form after sign-out; fine.
No empty pages and no raw error text. Styling is plain, but nothing is overlapping or unreadable.
## 4. npm run seed:demo x2 on a throwaway DB - PASS
Fresh embedded Postgres in .anson-dev/pg-test-phase2gate (the existing .anson-dev/pg was not touched); data dir for secrets in the OS temp dir. migrate exit 0. Run 1 (`--owner-admin`, password via ANSON_DEMO_PASSWORD, not logged): "Seeded board DEMO ... 6 members, 5 completed + 1 active + 1 planned sprints, 96 items, 605 events".
Counts before the next run: items 96, sprints 7, events 605, users 7. Run 2, same arguments: "Board DEMO already exists: nothing to do." and exit 0. Counts after: items 96, sprints 7, events 605, users 7 (identical). The DB was stopped and its dir removed by the harness; check:test-leftovers clean.
## 5. Production deps - PASS
npm ci --omit=dev ok; check:prod-deps: "103 installed packages, none forbidden" (8 s); npm ci restored (exit 0).
## 6. npm run check:quickstart - PASS (1 s): "3 commands ok"
## 7. Cleanup - PASS
check:test-leftovers clean; no postgres process left (only unrelated msedgewebview2 processes of the desktop app, not started by this run). The DATABASE_URL env var was exported only inside my own shell calls.
git status --short: empty (clean; .agents/logs and .agents/screenshots are ignored).
## 8. scripts/docker-smoke.sh - PASS (rerun 2026-12-24 on a clean export of 32da3a1)
First attempt hung at the backup step: Docker Desktop could not bind-mount host folders. After the file-sharing fix, the rerun passed: image build, README quick-start, healthy, setup code in the log, setup-wizard smoke spec (4 passed, 9.4 s), backup, restore into a fresh stack (5 migrations applied), teardown of project anson-smoke only. No setup code or password in the log.
Logs are in .agents/logs/phase2-gate-*.log, with no passwords, setup codes or cookies in them.
