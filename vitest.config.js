import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "cloakbrowser/dist/download.js": "/www1/navigator/__mocks__/cloakbrowser/dist/download.js",
    },
  },
  test: {
    globals: false,
    environment: "node",
    include: ["tests/**/*.test.{js,jsx}"],
    setupFiles: ["./tests/setup.js"],
    testTimeout: 10000,
    hookTimeout: 10000,
    env: {
      NAVIGATOR_ENV_FILE: "/tmp/navigator-test-env.missing",
      // The container runs with NODE_ENV=production; React only ships `act` (used by
      // the .jsx component tests) in its development build (plan 90 T2).
      NODE_ENV: "test",
    },
  },
});
