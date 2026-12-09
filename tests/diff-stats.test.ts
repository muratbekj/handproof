import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { UNTRACKED_READ_MAX, diffStats } from "../src/verify/stats";
import { tmpRepo, type TmpRepo } from "./helpers/tmpRepo";

/**
 * AC46 / AC47 (PLAN §10.6): diffStats against a real temp repo.
 * Base commit has the starting files; one more commit changes mod.txt; the rest is a dirty tree.
 */
let repo: TmpRepo;
let base = "";
const write = (name: string, data: string | Buffer): void => {
  fs.mkdirSync(path.dirname(path.join(repo.dir, name)), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, name), data);
};

beforeAll(() => {
  repo = tmpRepo();
  write("mod.txt", "a\nb\nc\n");
  write("bin.dat", Buffer.from([1, 0, 2, 0, 3]));
  write("old.txt", "one\ntwo\nthree\n");
  write("sp ace é.txt", "x\ny\n");
  write("gone.txt", "g1\ng2\n");
  repo.git(["add", "-A"]);
  repo.git(["commit", "-m", "base files"]);
  base = repo.git(["rev-parse", "HEAD"]);

  // One commit on top of base: mod.txt a,b,c -> a,B,c,d,e (+3 -1).
  write("mod.txt", "a\nB\nc\nd\ne\n");
  repo.git(["add", "-A"]);
  repo.git(["commit", "-m", "change mod"]);

  // Dirty tree.
  write("bin.dat", Buffer.from([9, 0, 8, 0, 7, 0]));
  repo.git(["mv", "old.txt", "new.txt"]); // staged rename, identical content
  write("sp ace é.txt", "x\ny\nz\n"); // +1
  fs.rmSync(path.join(repo.dir, "gone.txt")); // unstaged delete: 0/2
  // Untracked files.
  write("u2.txt", "l1\nl2\n");
  write("nonl.txt", "abc");
  write("empty.txt", "");
  write("ubin.bin", Buffer.from([0x61, 0, 0x62]));
  write("big.txt", "a\n".repeat(UNTRACKED_READ_MAX / 2 + 1)); // 1 MiB + 2 bytes
  write("exactly.txt", "a\n".repeat(UNTRACKED_READ_MAX / 2)); // exactly the cap: still counted
  write("sp ace ü new.txt", "p\nq\n");
  fs.symlinkSync("mod.txt", path.join(repo.dir, "link.txt"));
  fs.mkdirSync(path.join(repo.dir, "adir"));
});

afterAll(() => {
  repo.cleanup();
});

const stats = (files: string[], b = base) => diffStats({ cwd: repo.dir, base: b, files });

describe("AC46: diffStats counts", () => {
  test("committed and dirty tracked files use numstat counts", () => {
    expect(stats(["mod.txt", "sp ace é.txt", "gone.txt"])).toEqual([
      { path: "mod.txt", added: 3, removed: 1 },
      { path: "sp ace é.txt", added: 1, removed: 0 },
      { path: "gone.txt", added: 0, removed: 2 },
    ]);
  });

  test("modified binary → null/null", () => {
    expect(stats(["bin.dat"])).toEqual([{ path: "bin.dat", added: null, removed: null }]);
  });

  test("staged rename (no rename detection): old path 0/n, new path n/0", () => {
    expect(stats(["old.txt", "new.txt"])).toEqual([
      { path: "old.txt", added: 0, removed: 3 },
      { path: "new.txt", added: 3, removed: 0 },
    ]);
  });

  test("untracked: 2 lines → 2/0, no final newline → 1/0, empty → 0/0", () => {
    expect(stats(["u2.txt", "nonl.txt", "empty.txt"])).toEqual([
      { path: "u2.txt", added: 2, removed: 0 },
      { path: "nonl.txt", added: 1, removed: 0 },
      { path: "empty.txt", added: 0, removed: 0 },
    ]);
  });

  test("untracked path with a space and a non-ASCII letter", () => {
    expect(stats(["sp ace ü new.txt"])).toEqual([{ path: "sp ace ü new.txt", added: 2, removed: 0 }]);
  });

  test("untracked binary, over 1 MiB, symlink, directory, missing → null/null; exactly 1 MiB is counted", () => {
    const rows = stats(["ubin.bin", "big.txt", "link.txt", "adir", "missing.txt", "exactly.txt"]);
    expect(rows).toEqual([
      { path: "ubin.bin", added: null, removed: null },
      { path: "big.txt", added: null, removed: null },
      { path: "link.txt", added: null, removed: null },
      { path: "adir", added: null, removed: null },
      { path: "missing.txt", added: null, removed: null },
      { path: "exactly.txt", added: UNTRACKED_READ_MAX / 2, removed: 0 },
    ]);
  });

  test("absolute and '..' paths are never read: null/null", () => {
    const outside = path.join(repo.dir, "..", `${path.basename(repo.dir)}-outside.txt`);
    fs.writeFileSync(outside, "1\n2\n3\n");
    try {
      const rows = stats([outside, `../${path.basename(outside)}`, "adir/../u2.txt"]);
      expect(rows.map((r) => [r.added, r.removed])).toEqual([
        [null, null],
        [null, null],
        [null, null],
      ]);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  test("one row per files entry, in files order, nothing else", () => {
    const files = ["u2.txt", "mod.txt", "new.txt", "bin.dat", "nonl.txt"];
    const rows = stats(files);
    expect(rows.map((r) => r.path)).toEqual(files);
    expect(stats([])).toEqual([]);
    // Changed files that were not asked for do not appear.
    expect(stats(["mod.txt"])).toHaveLength(1);
  });

  test("a file in files with no change at all counts as untracked-or-clean without throwing", () => {
    // Not in numstat, so it is read as untracked: all of its lines count as added.
    const [row] = stats(["README.md"]);
    const text = fs.readFileSync(path.join(repo.dir, "README.md"), "utf8");
    const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    expect(row).toEqual({ path: "README.md", added: lines, removed: 0 });
  });
});

describe("AC47: base validation", () => {
  test.each(["--output=x", "HEAD", "abc", "", "ABCDEF1234", "abcdef1 --stat", "a".repeat(65)])(
    "base %p returns [] and runs no git",
    (bad) => {
      expect(stats(["mod.txt", "u2.txt"], bad)).toEqual([]);
    },
  );

  test("--output=x creates no file", () => {
    stats(["mod.txt"], "--output=x");
    expect(fs.existsSync(path.join(repo.dir, "x"))).toBe(false);
  });

  test("a well-formed unknown base throws", () => {
    expect(() => stats(["mod.txt"], "deadbeef")).toThrow();
  });

  test("a cwd that is not a repo throws for a well-formed base", () => {
    const plain = fs.mkdtempSync(path.join(path.dirname(repo.dir), "plain-"));
    try {
      expect(() => diffStats({ cwd: plain, base, files: ["a"] })).toThrow();
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});
