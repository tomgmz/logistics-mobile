# Phone tests (Maestro)

Flows for the driver app on a physical Android phone, against the TEST
database only (never production). Install Maestro, connect the phone by USB,
then:

1. Seed TEST data: `npx tsx scripts/seed-scenarios.mjs --e2e` in logistics-backend.
2. Start the backend on TEST (port 4100, the same env as Playwright's
   `e2e/support/env.cjs`) and Metro with `EXPO_PUBLIC_API_URL=http://localhost:4100/api`.
3. `adb reverse tcp:4100 tcp:4100` and the Metro port.
4. Run with `--no-reinstall-driver` after the first run: some phones (ColorOS)
   ask to approve the Maestro helper install every time.

| Flow | env | What it checks |
|---|---|---|
| signin.yaml | EMAIL, PASSWORD (seed manifest) | email → Use my password → Home |
| signout.yaml | | Profile → Sign Out → Yes |
| route-preview.yaml | REF | Route Preview draws the line and the summary strip |
| report.yaml | BOOKING_ID, TYPE_LABEL, SUB_TYPE, CONTINUE, SHOT | a detailed report from the phone |

`report.yaml` with `CONTINUE=No` on a breakdown or accident must flag the
booking "needs decision" and hold a fleet vehicle; with `Yes` only "Driver
Reported" shows. Check with the staff booking list (`GET /api/booking?search=`).
The passwords come from `scripts/seed-scenarios.manifest.e2e.json`; never put
one in a flow.
