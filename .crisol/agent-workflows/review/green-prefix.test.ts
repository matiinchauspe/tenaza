import { describe, expect, test } from "bun:test";
import { describeWalk, walkGreenPrefix } from "./green-prefix";

const commit = (n: number) => ({ sha: `${n}`.repeat(40), subject: `fix: ${n}` });
const redAt = (...bad: number[]) => async (sha: string) => (bad.includes(Number(sha[0])) ? `Gate ${sha[0]} failed` : undefined);

describe("walkGreenPrefix", () => {
  test("keeps every commit when each one is green", async () => {
    const walk = await walkGreenPrefix([commit(1), commit(2)], redAt());
    expect(walk.pushed.map((c) => c.subject)).toEqual(["fix: 1", "fix: 2"]);
    expect(walk.dropped).toEqual([]);
  });

  test("stops at the first red commit and never checks the ones after it", async () => {
    const seen: string[] = [];
    const walk = await walkGreenPrefix([commit(1), commit(2), commit(3)], async (sha) => {
      seen.push(sha[0]!);
      return redAt(2)(sha);
    });
    expect(seen).toEqual(["1", "2"]);
    expect(walk.pushed.map((c) => c.subject)).toEqual(["fix: 1"]);
    expect(walk.dropped.map((c) => c.subject)).toEqual(["fix: 2", "fix: 3"]);
    expect(walk.dropped[0]!.why).toBe("Gate 2 failed");
    expect(walk.dropped[1]!.why).toContain("2222222");
  });

  test("no commits is an empty walk", async () => {
    expect(await walkGreenPrefix([], redAt())).toEqual({ pushed: [], dropped: [] });
  });
});

describe("describeWalk", () => {
  test("lists what was pushed and what was dropped", async () => {
    const text = describeWalk(await walkGreenPrefix([commit(1), commit(2)], redAt(2)));
    expect(text).toBe(
      [
        "Pushed to the branch, the Gates pass on each:",
        "- `1111111` fix: 1",
        "",
        "Dropped, not pushed:",
        "- `2222222` fix: 2 (Gate 2 failed)",
      ].join("\n"),
    );
  });

  test("says so when nothing was pushed", async () => {
    expect(describeWalk(await walkGreenPrefix([commit(1)], redAt(1)))).toEndWith("No fix was pushed.");
  });

  test("says nothing when there was no fix at all", () => {
    expect(describeWalk({ pushed: [], dropped: [] })).toBe("");
  });
});
