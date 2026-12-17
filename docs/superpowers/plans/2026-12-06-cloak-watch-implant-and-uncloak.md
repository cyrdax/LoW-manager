# Cloak Watch Implant and Uncloak Alerts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Warn when a linked EVE pilot undocks with an implanted active clone, and deliver both configured alert channels for a confirmed manual cloak-off.

**Architecture:** Keep the GameLog watcher as the event source. Put EVE browser sign-in, encrypted pilot credentials, and active implant lookups in the Electron main process. The controller matches log listeners to authenticated pilots and routes eligible events through the current alert service.

**Tech Stack:** TypeScript, Node 24, Electron 44, CCP EVE SSO and ESI, Node test runner.

**Spec:** `docs/superpowers/specs/2026-12-06-cloak-watch-implant-and-uncloak-design.md`

## Global Constraints

- Request only `esi-clones.read_implants.v1`. Use the public Client ID, PKCE S256, a one-time state value, and the registered loopback callback `http://127.0.0.1:42831/eve/callback`.
- Tokens stay out of logs, source control, and renderer IPC. Protect refresh tokens using Electron safeStorage. GameLog contents and parsed events stay on the device.
- Preserve the existing forced-decloak behavior, local-only operation for cloak events, and independent sound and notification preferences.
- Confirm what a voluntary cloak-off actually writes before adding a parser rule or declaring live support. Signing remains a separate release task.

## Review Focus

- An undock attempt that later fails must never be described as a completed undock based on the start line alone.
- An unreadable cache, failed refresh, or temporary API error never means the clone was empty. An expired positive must never fire an alert.
- A sign-in callback with the wrong state or a token with the wrong audience cannot link a pilot.
- A disconnect or monitor replacement while an implant lookup is pending must prevent a late alert.
- A voluntary message that already matches the decloak classifier must still produce only one notification and one sound.

### Task 1: Confirm and classify local log events

**Files:** `desktop/cloak-watch/src/core/{types,parser,log-monitor}.ts` and existing parser and log-monitor tests.

**Interface:** Add `UndockEvent` with the same identity and source fields as `DecloakEvent`, `toUndockEvent(entry, context): UndockEvent | null`, and optional `LogMonitorOptions.onUndock(event): void`. Keep the existing `onDecloak` contract.

- [ ] Capture a controlled manual cloak-off from the active client. Record only the category and redacted message template. If the client emits no usable line, keep the existing decloak parser and record the limitation.
- [ ] Add failing tests for an appended `(None) Undocking from Test Station`, a rejected departure and startup history. If the live cloak test produces a distinguishable line, add its redacted fixture and assert a single decloak callback.
- [ ] Run the focused parser and monitor tests and confirm the intended failures.
- [ ] Implement the parser and monitor changes. Keep the undock event phrased as “Undocking” unless live evidence establishes a completion signal.
- [ ] Verify the focused tests and commit.

### Task 2: Connect EVE pilots and check implants

**Files:** Add `desktop/cloak-watch/src/main/eve/{sso,pilot-store,implants}.ts` and corresponding tests.

**Interfaces:** Export `AuthorizedPilot` with verified character ID, name, access token, expiry, and refresh token. Export `authorizePilot(config, dependencies): Promise<AuthorizedPilot>` and `refreshPilot(pilot, config, dependencies): Promise<AuthorizedPilot>`. The protected pilot store loads, upserts and removes linked records by character ID. Expose `ImplantResult` as either `{ kind: 'known'; count: number; checkedAt: number }` or `{ kind: 'unavailable' }`. Expose `lookupImplants(pilotId: number): Promise<ImplantResult>` to event orchestration.

- [ ] Add failing tests for callback state and expiry, signed token issuer and audience validation, secured storage failure, concurrent same-pilot lookups, 401/reconnect, expiry and empty clone data.
- [ ] Run the new tests and confirm the intended failures.
- [ ] Implement system browser sign-in, a bounded loopback listener, signed access-token validation, refresh handling, and atomic encrypted persistence. Read scopes and character identity from verified claims.
- [ ] Fetch implants for an authorized pilot only. Respect ESI expiry and backoff, coalesce in-flight reads, time out requests, and clear cached data when a pilot disconnects. Keep the response status separate from the implant count.
- [ ] Run the focused tests and commit. A published build needs the real public Client ID and a live user sign-in to verify registration and refresh.

### Task 3: Wire alerts and pilot settings

**Files:** `desktop/cloak-watch/src/app/{controller,view-model,alert-service}.ts`, `desktop/cloak-watch/src/main/index.ts`, `desktop/cloak-watch/src/ui/{index.html,preload.cjs,renderer.js,styles.css}` and existing app tests.

**Interface:** Pass the controller a pilot lookup by normalized exact display name that resolves one verified ID or null, and the implant lookup from Task 2. Add typed settings view records containing pilot ID, name and connection/status only.

- [ ] Add failing tests that show an implanted linked pilot emits one alert, a known empty clone emits none, an unknown clone is displayed as unavailable, and disconnect or monitor replacement during lookup suppresses a late alert. Confirm both channels are invoked for the existing decloak path and the voluntary fixture when established.
- [ ] Run the focused controller and alert-service tests and confirm the intended failures.
- [ ] Wire monitor events, state handling, and existing alert preferences. Ensure async lookup failures cannot interrupt cloak detection. Add connect and disconnect controls through validated fixed IPC calls with no token payload.
- [ ] Run focused and full desktop checks and commit.

### Task 4: Verify the native app and describe the new opt-in network access

**Files:** `desktop/cloak-watch/README.md`, `web/src/components/ToolsView.tsx`, `src/tools-view.test.ts`; reuse the branch-only packaged Windows smoke workflow if needed.

- [ ] Update desktop and website text to explain active-clone alerts, EVE cache delays, and the limited opt-in network requests. Keep the deployed site truthful about which version has the feature.
- [ ] Run desktop tests, typecheck and build, root tests and typecheck, and the diff check.
- [ ] Smoke the packaged app on macOS and Windows using controlled logs. Verify live EVE sign-in per pilot, an implanted and implant-free undock, and manual cloak-off if a GameLog signal exists.
- [ ] Commit verified docs and report any live evidence still missing. Avoid tagging or publishing while the signing task remains separate.
