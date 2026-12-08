import { describe, expect, test } from "bun:test";
import path from "node:path";

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

const workflow = Bun.YAML.parse(
  await Bun.file(path.join(import.meta.dir, "../.github/workflows/agent-review.yml")).text(),
) as {
  permissions: Record<string, string>;
  env?: Record<string, string>;
  jobs: { review: { env: Record<string, string>; permissions?: unknown; steps: Step[] } };
};
const job = workflow.jobs.review;
const reviewIndex = job.steps.findIndex((step) => step.id === "review");
const agentStep = job.steps[reviewIndex]!;

describe("agent-review.yml keeps the agent away from GitHub writes", () => {
  test("the agent step's env names only CLAUDE_CODE_OAUTH_TOKEN", () => {
    expect(Object.keys(agentStep.env ?? {})).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
  });

  test("no credential is set at workflow or job level, and every granted permission is read-only", () => {
    for (const value of Object.values({ ...workflow.env, ...job.env })) {
      expect(value).not.toMatch(/secrets\.|token/i);
    }
    expect(job.permissions).toBeUndefined();
    expect(Object.values(workflow.permissions).every((level) => level === "read")).toBe(true);
  });

  test("checkout does not persist credentials", () => {
    const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
  });

  test("the write token is minted only after the agent step", () => {
    const publish = job.steps.findIndex((step) => step.id === "publish-token");
    expect(publish).toBeGreaterThan(reviewIndex);
    job.steps.slice(0, reviewIndex + 1).forEach((step) => {
      expect(JSON.stringify(step)).not.toContain("publish-token");
    });
  });
});

describe("agent-review.yml keeps the green prefix when the review fails", () => {
  const step = (name: string) => job.steps.find((s) => s.name === name) as Step & { if?: string };

  test("the push runs after a failed review step, only once the publish token exists", () => {
    expect(step("Push the fixes with a lease").if).toBe("always() && steps.publish-token.outcome == 'success'");
  });

  test("the review is posted and the human is asked for only after a green run", () => {
    expect(step("Post the review").if).toBeUndefined();
    expect(step("Ask for a human on ESCALATED").if).toBeUndefined();
  });

  test("a failure is announced even when the push is what failed", () => {
    expect(step("Mark blocked and say why").if).toBe("failure() && steps.publish-token.outcome == 'success'");
  });
});
