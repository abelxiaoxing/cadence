import { defineConfig } from "vitest/config";
import { cacheDir, shared } from "../vitest.config.ts";

export default defineConfig({
  cacheDir,
  test: {
    ...shared,
    include: [
      "test/service*.test.ts",
      "test/native-client*.test.ts",
      "test/history*.test.ts",
      "test/worker-capture.test.ts",
    ],
    fileParallelism: false,
  },
});
