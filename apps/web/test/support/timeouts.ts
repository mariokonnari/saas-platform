// The time limit of the jsdom form flows (auth stop 8b, the owner's decision, note N251): every test of apps/web that types into a form
// and submits it through the fake API, as a person would, from the real start of the app. Today these are the two journeys of
// test/screens/journey.test.tsx and the four submitting flows of test/verify/fragment-token.test.tsx.
//
// Why not Vitest's default of 5000 ms: each of these tests drives userEvent through several screens, and its duration follows the load on
// the machine, not the code. Measured (note N251): 0.6 to 3.5 s alone or with the whole workspace on a quiet machine, 3.1 to 4.5 s alone
// on a busy one, and over 5.0 s for three of them in the whole workspace on that busy machine (2026-11-12, the full run of stop 8b). A
// timeout that a busy laptop crosses is noise, and noise teaches people to rerun.
//
// Why 20 s and not more: about four times the longest duration measured alone, so a test that has really stopped (a request that never
// answers, a screen that never comes) still fails within one coffee and with its own name. Sizing every workspace's default from
// measurements under full parallel load is a landing row of the security hardening step.
export const FORM_FLOW_TIMEOUT_MS = 20_000;
