import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakePiHarness, httpRequest, pairHarness } from "./helpers/fake-pi.ts";

const harnesses: FakePiHarness[] = [];

function makeHarness(): FakePiHarness {
  const harness = new FakePiHarness({ auth: ["opencode-go"] });
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose();
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function setupRepo(withGit = true) {
  const harness = makeHarness();
  if (withGit) {
    git(harness.cwd, ["init", "-b", "main"]);
    git(harness.cwd, ["config", "user.email", "test@example.com"]);
    git(harness.cwd, ["config", "user.name", "Test User"]);
  }
  writeFileSync(join(harness.cwd, "a.txt"), "one\n");
  writeFileSync(join(harness.cwd, "b.txt"), "keep\n");
  if (withGit) {
    git(harness.cwd, ["add", "a.txt", "b.txt"]);
    git(harness.cwd, ["commit", "-m", "initial"]);
  }
  await harness.startRemote("local", 0);
  const paired = await pairHarness(harness);
  return { harness, ...paired, cwd: harness.cwd };
}

async function beginTurn(harness: FakePiHarness, token: string, baseUrl: string, text: string) {
  const sessionID = harness.service.openCodeSessionId();
  const prompt = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
    token,
    body: { text },
  });
  expect(prompt.status).toBe(200);
  const userID = prompt.json.data.id as string;
  await harness.deliverNextUserMessage();
  await harness.agentStart();
  return { sessionID, userID };
}

async function finishTurn(harness: FakePiHarness, text: string) {
  await harness.assistantMessage({ text });
  await harness.agentSettled();
}

describe("session turn diff", () => {
  it("captures real git snapshots per turn and diffs a live or completed turn", async () => {
    const { harness, token, baseUrl, cwd } = await setupRepo();
    const first = await beginTurn(harness, token, baseUrl, "change files");

    writeFileSync(join(cwd, "a.txt"), "two\n");
    writeFileSync(join(cwd, "new.txt"), "hello\n");
    unlinkSync(join(cwd, "b.txt"));

    // While the turn is running the diff compares the start snapshot with the live working copy.
    const live = await httpRequest(
      baseUrl,
      "GET",
      `/api/session/${first.sessionID}/diff?from=${first.userID}&context=3`,
      { token },
    );
    expect(live.status).toBe(200);
    const liveFiles = new Map<string, any>(live.json.data.map((entry: any) => [entry.file, entry]));
    expect(liveFiles.get("a.txt")).toMatchObject({ status: "modified", additions: 1, deletions: 1 });
    expect(liveFiles.get("a.txt").patch).toContain("-one");
    expect(liveFiles.get("a.txt").patch).toContain("+two");
    expect(liveFiles.get("new.txt")).toMatchObject({ status: "added", additions: 1, deletions: 0 });
    expect(liveFiles.get("new.txt").patch).toContain("+hello");
    expect(liveFiles.get("b.txt")).toMatchObject({ status: "deleted", additions: 0, deletions: 1 });
    expect(liveFiles.has(".git")).toBe(false);
    expect(liveFiles.has(".gitignore")).toBe(false);

    await finishTurn(harness, "done");
    const completed = await httpRequest(baseUrl, "GET", `/api/session/${first.sessionID}/diff`, { token });
    expect(completed.status).toBe(200);
    expect(completed.json.data.map((entry: any) => entry.file).sort()).toEqual(["a.txt", "b.txt", "new.txt"]);

    // Second turn only touches new.txt.
    const second = await beginTurn(harness, token, baseUrl, "second turn");
    writeFileSync(join(cwd, "new.txt"), "hello\nworld\n");
    await finishTurn(harness, "second done");

    const secondDiff = await httpRequest(baseUrl, "GET", `/api/session/${first.sessionID}/diff`, { token });
    expect(secondDiff.json.data).toHaveLength(1);
    expect(secondDiff.json.data[0]).toMatchObject({ file: "new.txt", status: "modified", additions: 1, deletions: 0 });
    expect(secondDiff.json.data[0].patch).toContain("+world");

    const ranged = await httpRequest(
      baseUrl,
      "GET",
      `/api/session/${first.sessionID}/diff?from=${first.userID}&to=${second.userID}&context=2`,
      { token },
    );
    expect(ranged.status).toBe(200);
    expect(ranged.json.data.map((entry: any) => entry.file).sort()).toEqual(["a.txt", "b.txt", "new.txt"]);

    const reversed = await httpRequest(
      baseUrl,
      "GET",
      `/api/session/${first.sessionID}/diff?from=${second.userID}&to=${first.userID}`,
      { token },
    );
    expect(reversed.status).toBe(400);

    const unknown = await httpRequest(
      baseUrl,
      "GET",
      `/api/session/${first.sessionID}/diff?from=msg_missing`,
      { token },
    );
    expect(unknown.status).toBe(404);
    expect(unknown.json.name).toBe("MessageNotFoundError");

    const messages = await httpRequest(baseUrl, "GET", `/api/session/${first.sessionID}/message?order=asc`, { token });
    const assistantID = messages.json.data.find((message: any) => message.type === "assistant").id as string;
    const nonUser = await httpRequest(
      baseUrl,
      "GET",
      `/api/session/${first.sessionID}/diff?from=${assistantID}`,
      { token },
    );
    expect(nonUser.status).toBe(400);
    expect(nonUser.json.message).toContain("not a user message");

    const badContext = await httpRequest(
      baseUrl,
      "GET",
      `/api/session/${first.sessionID}/diff?context=-1`,
      { token },
    );
    expect(badContext.status).toBe(400);

    // A range that crosses a session move is rejected with the marker mobile recognizes.
    const wt = join(harness.root, "diff-wt");
    git(cwd, ["worktree", "add", "--detach", wt, "HEAD"]);
    const moved = await httpRequest(baseUrl, "POST", `/api/session/${first.sessionID}/move`, {
      token,
      body: { directory: wt },
    });
    expect(moved.status).toBe(204);
    const third = await beginTurn(harness, token, baseUrl, "worktree turn");
    writeFileSync(join(wt, "a.txt"), "worktree\n");
    await finishTurn(harness, "worktree done");

    const across = await httpRequest(
      baseUrl,
      "GET",
      `/api/session/${first.sessionID}/diff?from=${second.userID}&to=${third.userID}`,
      { token },
    );
    expect(across.status).toBe(400);
    expect(across.json.message).toContain("Turn range spans a location change");

    const thirdDiff = await httpRequest(
      baseUrl,
      "GET",
      `/api/session/${first.sessionID}/diff?from=${third.userID}&context=3`,
      { token },
    );
    expect(thirdDiff.status).toBe(200);
    expect(thirdDiff.json.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "a.txt", status: "modified", additions: 1, deletions: 1 }),
      ]),
    );
  });

  it("returns an empty diff in a non-git directory", async () => {
    const { harness, token, baseUrl, cwd } = await setupRepo(false);
    const turn = await beginTurn(harness, token, baseUrl, "no git");
    writeFileSync(join(cwd, "a.txt"), "changed\n");
    await finishTurn(harness, "done");
    const diff = await httpRequest(baseUrl, "GET", `/api/session/${turn.sessionID}/diff`, { token });
    expect(diff.status).toBe(200);
    expect(diff.json.data).toEqual([]);
  });
});
