# Activation release gates (PR #28)

Activation telemetry, progress, XP and onboarding state ship together. The RevenueCat endpoint is deliberately **receipt-only**; it does not grant/revoke/transfer premium, set active products, or configure RevenueCat. A future entitlement-sync change must read authoritative subscriber state and reconcile both accounts for supported transfers, expiration/temporary grants and multiple active products. Confirm the project's restore/transfer policy. Sandbox delivery alone cannot prove production access behavior.

For staging, use a separate Firebase/FCM project and synthetic accounts. Merely disabling the notification cron is not isolation; user actions can still send event pushes. Verify the actual deployed SHA, linked branch and Render auto-deploy flags before production promotion. Keep the production-only notification cron flag unset in dev. Keep Talk gated to internal testers.

Local verification: run a fresh official Firestore emulator on 127.0.0.1:8687 with project demo-lumi-activation and single-project mode, then run:
```sh
npm ci
npx tsc --noEmit
npm test
FIRESTORE_EMULATOR_HOST=127.0.0.1:8687 node --test tests/activation-flow-emulator.test.cjs
```
The emulator tests use real Firestore transactions and route injection with synthetic authentication and no live FCM, OpenAI, payment, or Firebase writes. They cover save/create/complete/retry, preview placeholders, legacy activation history, user profile and notification compatibility, generation finalization and authenticated webhook receipt deduplication. The existing opt-in external QA script is not needed for these tests and must not be run against production without explicit approval.
