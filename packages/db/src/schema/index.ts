// The Drizzle schema of the data layer. It is empty on purpose: step c2 builds the roles and the test harness,
// and the first product tables arrive in the data foundation, each with its explicit grants and its row in the
// grants manifest. `drizzle.config.ts` points at this file, so `drizzle-kit generate` has something to read.
export {};
