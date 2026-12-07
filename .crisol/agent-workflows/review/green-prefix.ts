export interface Commit {
  sha: string;
  subject: string;
}

export interface Dropped extends Commit {
  why: string;
}

export interface Walk {
  pushed: Commit[];
  dropped: Dropped[];
}

/** Resolves to what made the commit red, or `undefined` when it passes every Gate. */
export type CheckCommit = (sha: string) => Promise<string | undefined>;

/**
 * Commits come oldest first. The prefix stops at the first red one, because a later commit may
 * lean on it, so its green says nothing once the commit under it is dropped.
 */
export async function walkGreenPrefix(commits: Commit[], check: CheckCommit): Promise<Walk> {
  const pushed: Commit[] = [];
  for (const [index, commit] of commits.entries()) {
    const red = await check(commit.sha);
    if (red === undefined) {
      pushed.push(commit);
      continue;
    }
    const dropped = commits.slice(index).map((c, i) => ({
      ...c,
      why: i === 0 ? red : `it comes after ${commit.sha.slice(0, 7)}, which was dropped`,
    }));
    return { pushed, dropped };
  }
  return { pushed, dropped: [] };
}

const item = (c: Commit, why?: string) => `- \`${c.sha.slice(0, 7)}\` ${c.subject}${why === undefined ? "" : ` (${why})`}`;

export function describeWalk({ pushed, dropped }: Walk): string {
  const sections: string[] = [];
  if (pushed.length > 0) sections.push(["Pushed to the branch, the Gates pass on each:", ...pushed.map((c) => item(c))].join("\n"));
  if (dropped.length > 0) sections.push(["Dropped, not pushed:", ...dropped.map((c) => item(c, c.why))].join("\n"));
  if (pushed.length === 0 && dropped.length > 0) sections.push("No fix was pushed.");
  return sections.join("\n\n");
}
