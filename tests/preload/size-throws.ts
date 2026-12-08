import { mock } from "bun:test";

// Preload for the AC45a test: the HANDPROOF_LOG_SIZES probe fails, serve must carry on.
void mock.module("../../src/tools/size", () => ({
  toolListChars: (): Promise<number> => Promise.reject(new Error("probe exploded")),
}));
