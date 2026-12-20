import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakePiHarness, httpRequest, pairHarness } from "./helpers/fake-pi.ts";

const harnesses: FakePiHarness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose();
});

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

describe("VCS and filesystem endpoints", () => {
  it("reports real git branch/status/diff/branches for the active project", async () => {
    const harness = new FakePiHarness({ auth: ["opencode-go"] });
    harnesses.push(harness);
    const cwd = harness.cwd;
    git(cwd, ["init", "-q", "-b", "main"]);
    git(cwd, ["config", "user.email", "test@example.com"]);
    git(cwd, ["config", "user.name", "Test"]);
    writeFileSync(join(cwd, "tracked.txt"), "one\ntwo\n");
    git(cwd, ["add", "tracked.txt"]);
    git(cwd, ["commit", "-q", "-m", "initial"]);
    writeFileSync(join(cwd, "tracked.txt"), "one\nchanged\nthree\n");
    writeFileSync(join(cwd, "untracked.txt"), "fresh\nfile\n");
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "app.ts"), "export const x = 1;\n");

    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);
    const location = encodeURIComponent(cwd);

    const info = await httpRequest(baseUrl, "GET", `/api/vcs?location[directory]=${location}`, { token });
    expect(info.status).toBe(200);
    expect(info.json.location).toEqual({ directory: cwd });
    expect(info.json.data.provider).toBe("git");
    expect(info.json.data.branch.current).toBe("main");
    expect(info.json.data.branch.default).toBe("main");

    const status = await httpRequest(baseUrl, "GET", `/api/vcs/status?location[directory]=${location}`, { token });
    expect(status.status).toBe(200);
    const tracked = status.json.data.find((entry: any) => entry.file === "tracked.txt");
    expect(tracked).toMatchObject({ status: "modified", additions: 2, deletions: 1 });
    const untracked = status.json.data.find((entry: any) => entry.file === "untracked.txt");
    expect(untracked).toMatchObject({ status: "added", additions: 2, deletions: 0 });

    const diff = await httpRequest(baseUrl, "GET", `/api/vcs/diff?mode=working&location[directory]=${location}`, { token });
    expect(diff.status).toBe(200);
    const trackedDiff = diff.json.data.find((entry: any) => entry.file === "tracked.txt");
    expect(trackedDiff).toMatchObject({ status: "modified", additions: 2, deletions: 1 });
    expect(trackedDiff.patch).toContain("-two");
    expect(trackedDiff.patch).toContain("+changed");
    const untrackedDiff = diff.json.data.find((entry: any) => entry.file === "untracked.txt");
    expect(untrackedDiff).toMatchObject({ status: "added", additions: 2, deletions: 0 });
    expect(untrackedDiff.patch).toContain("+fresh");

    const committed = await httpRequest(baseUrl, "GET", `/api/vcs/diff?mode=committed&location[directory]=${location}`, { token });
    expect(committed.status).toBe(200);
    expect(committed.json.data).toEqual([]);

    const badMode = await httpRequest(baseUrl, "GET", `/api/vcs/diff?mode=weird&location[directory]=${location}`, { token });
    expect(badMode.status).toBe(400);

    const branches = await httpRequest(baseUrl, "GET", `/api/vcs/branch?location[directory]=${location}`, { token });
    expect(branches.status).toBe(200);
    expect(branches.json.data).toContain("main");
  });

  it("handles non-git projects truthfully", async () => {
    const harness = new FakePiHarness({ auth: ["opencode-go"] });
    harnesses.push(harness);
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);
    const info = await httpRequest(baseUrl, "GET", "/api/vcs", { token });
    expect(info.json.data).toEqual({ branch: {} });
    expect((await httpRequest(baseUrl, "GET", "/api/vcs/status", { token })).json.data).toEqual([]);
    expect((await httpRequest(baseUrl, "GET", "/api/vcs/diff?mode=working", { token })).json.data).toEqual([]);
    expect((await httpRequest(baseUrl, "GET", "/api/vcs/branch", { token })).json.data).toEqual([]);
  });

  it("lists, finds, and reads files inside the project root and blocks escapes", async () => {
    const harness = new FakePiHarness({ auth: ["opencode-go"] });
    harnesses.push(harness);
    const cwd = harness.cwd;
    mkdirSync(join(cwd, "src", "nested"), { recursive: true });
    writeFileSync(join(cwd, "README.md"), "hello world\nsecond line\n");
    writeFileSync(join(cwd, "src", "main.ts"), "export const answer = 42;\n");
    writeFileSync(join(cwd, "src", "nested", "deep.txt"), "deep\n");
    writeFileSync(join(cwd, "..", "outside-secret.txt"), "top secret\n");
    symlinkSync(join(cwd, "..", "outside-secret.txt"), join(cwd, "escape-link.txt"));
    mkdirSync(join(cwd, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(cwd, "node_modules", "pkg", "index.js"), "ignored\n");

    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);
    const location = encodeURIComponent(cwd);

    const rootList = await httpRequest(baseUrl, "GET", `/api/fs/list?location[directory]=${location}`, { token });
    expect(rootList.status).toBe(200);
    expect(rootList.json.location).toEqual({ directory: cwd });
    expect(rootList.json.data).toEqual(
      expect.arrayContaining([
        { path: "src", type: "directory" },
        { path: "README.md", type: "file" },
      ]),
    );
    expect(rootList.json.data.some((entry: any) => entry.path.includes("escape-link"))).toBe(false);

    const subList = await httpRequest(
      baseUrl,
      "GET",
      `/api/fs/list?location[directory]=${location}&path=${encodeURIComponent(join(cwd, "src"))}`,
      { token },
    );
    expect(subList.json.data.map((entry: any) => entry.path).sort()).toEqual(["src/main.ts", "src/nested"]);

    const find = await httpRequest(baseUrl, "GET", `/api/fs/find?location[directory]=${location}&query=deep&type=file`, { token });
    expect(find.json.data).toEqual([{ path: "src/nested/deep.txt", type: "file" }]);

    const read = await httpRequest(baseUrl, "GET", `/api/fs/read/README.md?location[directory]=${location}`, { token });
    expect(read.status).toBe(200);
    expect(read.text).toBe("hello world\nsecond line\n");
    expect(read.headers.get("content-type")).toContain("text/markdown");

    const ranged = await httpRequest(baseUrl, "GET", `/api/fs/read/README.md?location[directory]=${location}`, {
      token,
      headers: { Range: "bytes=0-4" },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.text).toBe("hello");
    expect(ranged.headers.get("content-range")).toBe("bytes 0-4/24");

    const traversal = await httpRequest(baseUrl, "GET", `/api/fs/read/..%2Foutside-secret.txt?location[directory]=${location}`, { token });
    expect(traversal.status).toBe(403);
    const symlinkEscape = await httpRequest(baseUrl, "GET", `/api/fs/read/escape-link.txt?location[directory]=${location}`, { token });
    expect(symlinkEscape.status).toBe(403);

    // fs/list follows OpenCode navigation semantics: absolute paths (or `..`) may leave the
    // location, with entries returned relative to the location root. Android/okhttp sends the
    // absolute path without a location query.
    const parentList = await httpRequest(
      baseUrl,
      "GET",
      `/api/fs/list?path=${encodeURIComponent(join(cwd, ".."))}`,
      { token },
    );
    expect(parentList.status).toBe(200);
    expect(parentList.json.location).toEqual({ directory: cwd });
    expect(parentList.json.data).toEqual(
      expect.arrayContaining([{ path: "../outside-secret.txt", type: "file" }]),
    );

    const headerList = await httpRequest(
      baseUrl,
      "GET",
      `/api/fs/list?path=${encodeURIComponent(join(cwd, "src"))}`,
      { token, headers: { "x-opencode-directory": encodeURIComponent(cwd) } },
    );
    expect(headerList.status).toBe(200);
    expect(headerList.json.location).toEqual({ directory: cwd });
    expect(headerList.json.data.map((entry: any) => entry.path).sort()).toEqual(["src/main.ts", "src/nested"]);

    const missingLocation = await httpRequest(baseUrl, "GET", `/api/fs/list?location[directory]=/definitely/not/here`, { token });
    expect(missingLocation.status).toBe(404);
    expect((await httpRequest(baseUrl, "GET", `/api/fs/read/missing.txt?location[directory]=${location}`, { token })).status).toBe(404);
  });
});
