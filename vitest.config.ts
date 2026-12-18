import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // lcov is what SonarQube Cloud reads (sonar-project.properties).
      reporter: ["text", "lcov"],
      reportsDirectory: "coverage",
    },
  },
});
