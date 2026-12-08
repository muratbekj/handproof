import { mock } from "bun:test";

// Preload for the AC47 test: diffStats throws, verification must still complete without scope.stats.
void mock.module("../../src/verify/stats", () => ({
  UNTRACKED_READ_MAX: 1024 * 1024,
  diffStats: (): never => {
    throw new Error("stats exploded");
  },
}));
