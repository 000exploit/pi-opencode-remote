import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakePiHarness, httpRequest, pairHarness } from "./helpers/fake-pi.ts";
import { SseClient } from "./helpers/sse.ts";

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

async function setupRepo() {
  const harness = makeHarness();
  git(harness.cwd, ["init", "-b", "main"]);
  git(harness.cwd, ["config", "user.email", "test@example.com"]);
  git(harness.cwd, ["config", "user.name", "Test User"]);
  writeFileSync(join(harness.cwd, "README.md"), "hello\n");
  git(harness.cwd, ["add", "README.md"]);
  git(harness.cwd, ["commit", "-m", "initial"]);
  await harness.startRemote("local", 0);
  const paired = await pairHarness(harness);
  const location = await httpRequest(
    paired.baseUrl,
    "GET",
    `/api/location?location[directory]=${encodeURIComponent(harness.cwd)}`,
    { token: paired.token },
  );
  return { harness, ...paired, cwd: harness.cwd, projectID: location.json.project.id as string };
}

async function runTurn(
  harness: FakePiHarness,
  token: string,
  baseUrl: string,
  sessionID: string,
  text: string,
  reply: string,
): Promise<void> {
  const prompt = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
    token,
    body: { text },
  });
  expect(prompt.status).toBe(200);
  await harness.deliverNextUserMessage();
  await harness.agentStart();
  await harness.assistantMessage({ text: reply });
  await harness.agentSettled();
}

describe("worktrees", () => {
  it("lists, creates from a base ref, refreshes and removes git worktrees", async () => {
    const { harness, token, baseUrl, cwd, projectID } = await setupRepo();
    const baseCommit = git(cwd, ["rev-parse", "HEAD"]);
    git(cwd, ["branch", "base-branch"]);
    writeFileSync(join(cwd, "second.txt"), "second\n");
    git(cwd, ["add", "second.txt"]);
    git(cwd, ["commit", "-m", "second"]);
    const mainHead = git(cwd, ["rev-parse", "HEAD"]);

    const initial = await httpRequest(baseUrl, "GET", `/api/worktree?projectID=${projectID}`, { token });
    expect(initial.status).toBe(200);
    expect(initial.json).toEqual([{ directory: cwd }]);

    const created = await httpRequest(baseUrl, "POST", "/api/worktree", {
      token,
      body: { projectID, from: cwd, name: "feature-one", branch: "base-branch" },
    });
    expect(created.status).toBe(200);
    const wt = created.json.directory as string;
    expect(typeof wt).toBe("string");
    expect(existsSync(wt)).toBe(true);
    expect(git(wt, ["rev-parse", "HEAD"])).toBe(baseCommit);
    expect(git(wt, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");

    const wtHead = await httpRequest(baseUrl, "POST", "/api/worktree", {
      token,
      body: { projectID, from: cwd, name: "feature-two" },
    });
    expect(wtHead.status).toBe(200);
    const wt2 = wtHead.json.directory as string;
    expect(git(wt2, ["rev-parse", "HEAD"])).toBe(mainHead);

    const located = await httpRequest(
      baseUrl,
      "GET",
      `/api/location?location[directory]=${encodeURIComponent(wt)}`,
      { token },
    );
    expect(located.status).toBe(200);
    expect(located.json.project).toEqual({ id: projectID, directory: wt, canonical: cwd });

    const listed = await httpRequest(baseUrl, "GET", `/api/worktree?projectID=${projectID}`, { token });
    expect(listed.json).toEqual(
      expect.arrayContaining([
        { directory: cwd },
        { directory: wt, strategy: "git" },
        { directory: wt2, strategy: "git" },
      ]),
    );

    const branches = await httpRequest(
      baseUrl,
      "GET",
      `/api/vcs/branch?location[directory]=${encodeURIComponent(wt)}`,
      { token },
    );
    expect(branches.status).toBe(200);
    expect(branches.json.data).toEqual(expect.arrayContaining(["base-branch", "main"]));

    // Manual checkout discovered by refresh.
    const manual = join(harness.root, "manual-wt");
    git(cwd, ["worktree", "add", "--detach", manual, "HEAD"]);
    const refreshed = await httpRequest(baseUrl, "POST", "/api/worktree/refresh", { token, body: { projectID } });
    expect(refreshed.status).toBe(204);
    const afterRefresh = await httpRequest(baseUrl, "GET", `/api/worktree?projectID=${projectID}`, { token });
    expect(afterRefresh.json).toEqual(expect.arrayContaining([{ directory: manual, strategy: "git" }]));
    expect((await httpRequest(baseUrl, "DELETE", "/api/worktree", { token, body: { projectID, directory: manual, force: false } })).status).toBe(204);
    expect(existsSync(manual)).toBe(false);

    // Dirty worktree requires force, and the error body carries data.forceRequired.
    writeFileSync(join(wt, "dirty.txt"), "uncommitted\n");
    const dirtyRefused = await httpRequest(baseUrl, "DELETE", "/api/worktree", {
      token,
      body: { projectID, directory: wt, force: false },
    });
    expect(dirtyRefused.status).toBe(400);
    expect(dirtyRefused.json.name).toBe("WorktreeError");
    expect(dirtyRefused.json.data.forceRequired).toBe(true);
    expect(existsSync(wt)).toBe(true);

    const forced = await httpRequest(baseUrl, "DELETE", "/api/worktree", {
      token,
      body: { projectID, directory: wt, force: true },
    });
    expect(forced.status).toBe(204);
    expect(existsSync(wt)).toBe(false);

    const cleanRemoved = await httpRequest(baseUrl, "DELETE", "/api/worktree", {
      token,
      body: { projectID, directory: wt2, force: false },
    });
    expect(cleanRemoved.status).toBe(204);
    const afterRemove = await httpRequest(baseUrl, "GET", `/api/worktree?projectID=${projectID}`, { token });
    expect(afterRemove.json).toEqual([{ directory: cwd }]);

    expect((await httpRequest(baseUrl, "GET", "/api/worktree", { token })).status).toBe(400);
    const unknown = await httpRequest(baseUrl, "GET", "/api/worktree?projectID=missing-project", { token });
    expect(unknown.status).toBe(404);
    expect(unknown.json.name).toBe("ProjectNotFoundError");
    const removeRoot = await httpRequest(baseUrl, "DELETE", "/api/worktree", {
      token,
      body: { projectID, directory: cwd, force: true },
    });
    expect(removeRoot.status).toBe(400);
    expect(removeRoot.json.name).toBe("WorktreeError");
  });

  it("updates project metadata and runs commands.start for new worktrees, rolling back failures", async () => {
    const { harness, token, baseUrl, cwd, projectID } = await setupRepo();
    const startCommand =
      'printf "%s\\n" "$OPENCODE_WORKTREE_BASE" > base.txt; printf "%s\\n" "$OPENCODE_WORKTREE_PATH" > path.txt';
    const updated = await httpRequest(baseUrl, "PATCH", `/api/project/${projectID}`, {
      token,
      body: {
        name: "Renamed repo",
        icon: { color: "#123456", override: "rocket" },
        commands: { start: startCommand },
      },
    });
    expect(updated.status).toBe(200);
    expect(updated.json).toMatchObject({
      id: projectID,
      canonical: cwd,
      name: "Renamed repo",
      icon: { color: "#123456", override: "rocket" },
      commands: { start: startCommand },
      vcs: "git",
    });

    const projects = await httpRequest(baseUrl, "GET", "/api/project?archived=false", { token });
    expect(projects.json).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: projectID,
          name: "Renamed repo",
          icon: { color: "#123456", override: "rocket" },
          commands: { start: startCommand },
        }),
      ]),
    );

    const created = await httpRequest(baseUrl, "POST", "/api/worktree", {
      token,
      body: { projectID, from: cwd, name: "setup-wt" },
    });
    expect(created.status).toBe(200);
    const wt = created.json.directory as string;
    expect(readFileSync(join(wt, "base.txt"), "utf8").trim()).toBe(cwd);
    expect(readFileSync(join(wt, "path.txt"), "utf8").trim()).toBe(wt);

    const before = await httpRequest(baseUrl, "GET", `/api/worktree?projectID=${projectID}`, { token });
    const beforeCount = before.json.length;
    const failedCommand = "echo setup-boom >&2; exit 7";
    const setFail = await httpRequest(baseUrl, "PATCH", `/api/project/${projectID}`, {
      token,
      body: { commands: { start: failedCommand } },
    });
    expect(setFail.status).toBe(200);
    expect(setFail.json.commands).toEqual({ start: failedCommand });

    const failed = await httpRequest(baseUrl, "POST", "/api/worktree", {
      token,
      body: { projectID, from: cwd, name: "fail-wt" },
    });
    expect(failed.status).toBe(400);
    expect(failed.json.name).toBe("WorktreeError");
    expect(failed.json.data.message).toContain("setup-boom");
    const after = await httpRequest(baseUrl, "GET", `/api/worktree?projectID=${projectID}`, { token });
    expect(after.json).toHaveLength(beforeCount);
    expect(after.json.find((entry: any) => entry.directory.endsWith("fail-wt"))).toBeUndefined();
    expect(existsSync(join(harness.stateDir, "worktrees", projectID.slice(0, 6), "fail-wt"))).toBe(false);

    const metaFile = JSON.parse(readFileSync(join(harness.stateDir, "project-meta.json"), "utf8"));
    expect(metaFile.projects[projectID]).toMatchObject({
      name: "Renamed repo",
      icon: { color: "#123456", override: "rocket" },
      commands: { start: failedCommand },
    });

    const unknown = await httpRequest(baseUrl, "PATCH", "/api/project/not-a-project", {
      token,
      body: { name: "x" },
    });
    expect(unknown.status).toBe(404);
    expect(unknown.json.name).toBe("ProjectNotFoundError");
    expect(
      (await httpRequest(baseUrl, "DELETE", "/api/worktree", { token, body: { projectID, directory: wt, force: true } })).status,
    ).toBe(204);
  });

  it("moves sessions between checkouts, defers busy moves, and lists a project across worktrees", async () => {
    const { harness, token, baseUrl, cwd, projectID } = await setupRepo();
    const created = await httpRequest(baseUrl, "POST", "/api/worktree", {
      token,
      body: { projectID, from: cwd, name: "move-wt" },
    });
    expect(created.status).toBe(200);
    const wt = created.json.directory as string;

    const firstSession = harness.service.openCodeSessionId();
    await runTurn(harness, token, baseUrl, firstSession, "first prompt", "first answer");

    // Active idle session moves: same session id remains active at the destination.
    const moveSse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await moveSse.next(); // connected
      const moved = await httpRequest(baseUrl, "POST", `/api/session/${firstSession}/move`, {
        token,
        body: { directory: wt },
      });
      expect(moved.status).toBe(204);
      const events = await moveSse.collectUntil(
        (event) => event.type === "session.moved" && event.data.sessionID === firstSession,
      );
      const movedEvent = events.find((event) => event.type === "session.moved")!;
      expect(movedEvent.data).toMatchObject({
        sessionID: firstSession,
        location: { directory: wt },
        projectID,
      });
    } finally {
      moveSse.close();
    }
    expect(harness.service.openCodeSessionId()).toBe(firstSession);
    expect(harness.activeCwd).toBe(wt);
    const firstInfo = await httpRequest(baseUrl, "GET", `/api/session/${firstSession}`, { token });
    expect(firstInfo.json.data.location).toEqual({ directory: wt });
    expect(firstInfo.json.data.projectID).toBe(projectID);
    const firstMessages = await httpRequest(baseUrl, "GET", `/api/session/${firstSession}/message?order=asc`, { token });
    expect(firstMessages.json.data.map((message: any) => message.type)).toEqual(["user", "assistant"]);

    // Create a second (empty) session in the main checkout; the first is now stored in the worktree.
    const createdSecond = await httpRequest(baseUrl, "POST", "/api/session", {
      token,
      body: { title: "Second", location: { directory: cwd } },
    });
    expect(createdSecond.status).toBe(200);
    const secondSession = createdSecond.json.data.id as string;
    expect(harness.service.openCodeSessionId()).toBe(secondSession);
    expect(harness.activeCwd).toBe(cwd);

    const combined = await httpRequest(
      baseUrl,
      "GET",
      `/api/session?project=${projectID}&parentID=null`,
      { token },
    );
    expect(combined.status).toBe(200);
    expect(combined.json.data.map((session: any) => session.id)).toEqual(
      expect.arrayContaining([firstSession, secondSession]),
    );
    expect(combined.json.data.find((session: any) => session.id === firstSession).location).toEqual({ directory: wt });
    expect(combined.json.data.find((session: any) => session.id === secondSession).location).toEqual({ directory: cwd });

    // Inactive stored session moves without disturbing the active binding.
    const moveInactive = await httpRequest(baseUrl, "POST", `/api/session/${firstSession}/move`, {
      token,
      body: { directory: cwd },
    });
    expect(moveInactive.status).toBe(204);
    expect(harness.service.openCodeSessionId()).toBe(secondSession);
    expect(harness.activeCwd).toBe(cwd);
    const inactiveInfo = await httpRequest(baseUrl, "GET", `/api/session/${firstSession}`, { token });
    expect(inactiveInfo.json.data.location).toEqual({ directory: cwd });
    const stillMessages = await httpRequest(baseUrl, "GET", `/api/session/${firstSession}/message?order=asc`, { token });
    expect(stillMessages.json.data.map((message: any) => message.type)).toEqual(["user", "assistant"]);

    // Moving an empty active session preserves its id and creates its file at the destination.
    const movedEmpty = await httpRequest(baseUrl, "POST", `/api/session/${secondSession}/move`, {
      token,
      body: { directory: wt },
    });
    expect(movedEmpty.status).toBe(204);
    expect(harness.service.openCodeSessionId()).toBe(secondSession);
    expect(harness.activeCwd).toBe(wt);
    const emptyInfo = await httpRequest(baseUrl, "GET", `/api/session/${secondSession}`, { token });
    expect(emptyInfo.json.data.location).toEqual({ directory: wt });

    await runTurn(harness, token, baseUrl, secondSession, "worktree prompt", "worktree answer");

    // Busy move is deferred until the turn settles, then emits session.moved and rebinds the runtime.
    const busySse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await busySse.next(); // connected
      const busyPrompt = await httpRequest(baseUrl, "POST", `/api/session/${secondSession}/prompt`, {
        token,
        body: { text: "busy prompt" },
      });
      expect(busyPrompt.status).toBe(200);
      await harness.deliverNextUserMessage();
      await harness.agentStart();
      const queuedMove = await httpRequest(baseUrl, "POST", `/api/session/${secondSession}/move`, {
        token,
        body: { directory: cwd },
      });
      expect(queuedMove.status).toBe(204);
      const beforeSettle = await httpRequest(baseUrl, "GET", `/api/session/${secondSession}`, { token });
      expect(beforeSettle.json.data.location).toEqual({ directory: wt });

      await harness.assistantMessage({ text: "busy answer" });
      await harness.agentSettled();
      const events = await busySse.collectUntil(
        (event) => event.type === "session.moved" && event.data.sessionID === secondSession,
        5000,
      );
      expect(events.find((event) => event.type === "session.moved")!.data.location).toEqual({ directory: cwd });
    } finally {
      busySse.close();
    }
    expect(harness.service.openCodeSessionId()).toBe(secondSession);
    expect(harness.activeCwd).toBe(cwd);
    const busyInfo = await httpRequest(baseUrl, "GET", `/api/session/${secondSession}`, { token });
    expect(busyInfo.json.data.location).toEqual({ directory: cwd });
    const busyMessages = await httpRequest(baseUrl, "GET", `/api/session/${secondSession}/message?order=asc`, { token });
    expect(busyMessages.json.data.map((message: any) => message.type)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);

    const missing = await httpRequest(baseUrl, "POST", `/api/session/${secondSession}/move`, {
      token,
      body: { directory: join(harness.root, "does-not-exist") },
    });
    expect(missing.status).toBe(400);
    expect((await httpRequest(baseUrl, "DELETE", "/api/worktree", { token, body: { projectID, directory: wt, force: false } })).status).toBe(204);
  });
});
