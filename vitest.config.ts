import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The default is 5 s. The crew, Clerk and main tests wait on no timer, but they do real work:
    // Omega workflows, and state files and checkpoints that are flushed to disk on every save. On a
    // machine that is short of memory that alone has taken over 5 s for a test that takes 0.1 s.
    testTimeout: 20_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // lcov is what SonarQube Cloud reads (sonar-project.properties).
      reporter: ["text", "lcov"],
      reportsDirectory: "coverage",
    },
  },
});
