# Cloak Watch implant and uncloak alerts

## Behavior

Cloak Watch alerts once when a linked pilot undocks with implants in their active clone. It also sends the existing two-tone sound and OS notification when a new GameLog entry confirms voluntary cloak deactivation. Both alert types respect the existing independent sound and notification controls. Preserve forced-decloak detection and keep it usable without signing in. The app reads the EVE logs and takes no gameplay action.

## Approaches

- **Direct EVE sign-in and a local undock trigger.** The user chose automatic EVE sign-in. Use a dedicated desktop registration and request only read access to active implants. The desktop checks EVE directly, while the GameLog supplies the event and pilot. This gives the user an alert without waiting for a location poll to notice undocking.
- **Reuse the dashboard session.** The website already reads implants, but this would require a separate desktop session with Outfit420 and couple desktop availability and data freshness to dashboard polling. Keep the feature self-contained for the first implementation.
- **Manual per-pilot flag.** This can operate offline but needs a manual update after each clone swap. It does not meet the automatic detection requirement.

## EVE sign-in and implant state

Offer “Connect EVE pilot” and “Disconnect” in settings. Use the system browser and EVE authorization code flow with PKCE and state validation. Use a dedicated registration with scope `esi-clones.read_implants.v1` and proposed loopback callback `http://127.0.0.1:42831/eve/callback`. Verify the registration accepts this URI before the live test. Listen on loopback for the duration of sign-in. Ship the public client ID only. Validate EVE’s signed access token and bind the authorized character ID and display name to the link. Keep authorization and ESI calls in the Electron main process. Store refresh credentials with the platform’s protected storage and offer a reconnect state if authorization expires or storage becomes unavailable.

Support multiple linked characters. Match the GameLog’s `Listener` to one linked character by normalized exact name. Use that character’s verified ID for the implant lookup. Missing listeners, ambiguous names and unlinked pilots do not trigger an implant alert. Logs and parsed events stay on the desktop.

Read the active implant list through CCP ESI and honor cache expiry and retry limits. Keep a separate freshness status for the last successful check. At undock, use an unexpired result or make a bounded lookup if due. Alert for a nonempty implant list. An unavailable or expired result is “implant status unavailable” and must never be interpreted as an empty clone. Disclose ESI caching in the UI because an apparently fresh response can still lag a recent clone swap. Fetch only for linked pilots and avoid overlapping requests for the same character.

## GameLogs and alert delivery

Use new English system log entries starting with `(None) Undocking from …` as the undock trigger. Local logs establish this wording and also contain separate failed undock messages, which must remain silent. Verify live whether the prefix can also appear on a failed or cancelled departure. If it can, describe the event as “Undocking with implants” until a reliable completion signal is available. Use the existing read cursor and deduplication, and do not replay historical events after startup. Include the pilot and implant count in the alert.

Capture the exact GameLog output from a controlled manual cloak-off in EVE. Add a fixture with the observed wording and category after removing pilot and location details. Route confirmed deactivations through the existing notification and audio service. Keep failed activation, mentions of other pilots, and combat item names silent. If the client writes no distinguishable voluntary deactivation to GameLogs, report that limitation and retain the log-only boundary. A synthetic fixture alone does not establish live coverage.

## Verification and release

Verify the undock trigger with linked implanted and implant-free pilots, a recent clone swap, missing or expired ESI data, and multiple active clients. Verify successful and cancelled sign-in and revoked authorization without logging credentials. Exercise positive and negative fixtures through app alert delivery and repeat the packaged Windows and macOS smoke checks. Confirm voluntary cloak-off in the live client before claiming it works. Update Tools and README privacy copy to explain the opt-in EVE requests. Signing and notarization continue as a separate release task.
