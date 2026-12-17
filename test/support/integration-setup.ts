// Jest reads `testTimeout` only from the root config, not from a project entry, so the
// integration project (which starts Postgres and runs migrations) sets its timeout here.
jest.setTimeout(30_000);
