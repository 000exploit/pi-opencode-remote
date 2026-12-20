import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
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

async function setup() {
  const harness = makeHarness();
  await harness.startRemote("local", 0);
  const paired = await pairHarness(harness);
  return { harness, ...paired };
}

describe("opening other directories", () => {
  it("reports the server home and allows browsing absolute folders from root", async () => {
    const { harness, token, baseUrl } = await setup();
    const home = await httpRequest(baseUrl, "GET", "/api/location", { token });
    expect(home.status).toBe(200);
    expect(home.json.directory).toBe(homedir());
    expect(home.json.project.directory).toBe(homedir());

    const other = join(harness.root, "other-folder");
    const nested = join(other, "nested");
    mkdirSync(nested, { recursive: true });

    const location = await httpRequest(
      baseUrl,
      "GET",
      `/api/location?location[directory]=${encodeURIComponent(other)}`,
      { token },
    );
    expect(location.status).toBe(200);
    expect(location.json.directory).toBe(other);
    expect(location.json.project).toMatchObject({ directory: other, canonical: other });

    const listed = await httpRequest(
      baseUrl,
      "GET",
      `/api/fs/list?location[directory]=/&path=${encodeURIComponent(other)}`,
      { token },
    );
    expect(listed.status).toBe(200);
    expect(listed.json.location).toEqual({ directory: "/" });
    expect(listed.json.data).toContainEqual({ path: relative("/", nested), type: "directory" });

    const missing = await httpRequest(
      baseUrl,
      "POST",
      "/api/session",
      { token, body: { location: { directory: join(harness.root, "missing-dir") } } },
    );
    expect(missing.status).toBe(404);
  });

  it("creates a new session in another directory by switching the Pi runtime cwd", async () => {
    const { harness, token, baseUrl } = await setup();
    const oldCwd = harness.cwd;
    const oldProject = (await httpRequest(baseUrl, "GET", `/api/location?location[directory]=${encodeURIComponent(oldCwd)}`, { token })).json.project.id as string;

    // Persist one session in the original directory first.
    const oldSession = harness.service.openCodeSessionId();
    await httpRequest(baseUrl, "POST", `/api/session/${oldSession}/prompt`, { token, body: { text: "Old place" } });
    await harness.deliverNextUserMessage();
    await harness.agentStart();
    await harness.assistantMessage({ text: "Old answer" });
    await harness.agentSettled();

    const target = join(harness.root, "home-dir");
    mkdirSync(target, { recursive: true });
    const created = await httpRequest(baseUrl, "POST", "/api/session", {
      token,
      body: { title: "Home session", location: { directory: target } },
    });
    expect(created.status).toBe(200);
    const newSession = created.json.data.id as string;
    expect(newSession).not.toBe(oldSession);
    expect(created.json.data.title).toBe("Home session");
    expect(created.json.data.location).toEqual({ directory: target });
    expect(harness.service.currentBinding()?.cwd).toBe(target);
    expect(harness.service.openCodeSessionId()).toBe(newSession);

    const targetLocation = await httpRequest(
      baseUrl,
      "GET",
      `/api/location?location[directory]=${encodeURIComponent(target)}`,
      { token },
    );
    expect(targetLocation.status).toBe(200);
    const targetProject = targetLocation.json.project.id as string;
    expect(targetProject).not.toBe(oldProject);

    // Listing by project id or directory returns the new session in its directory.
    const byProject = await httpRequest(baseUrl, "GET", `/api/session?project=${targetProject}`, { token });
    expect(byProject.status).toBe(200);
    expect(byProject.json.data.map((session: any) => session.id)).toEqual([newSession]);
    const byDirectory = await httpRequest(
      baseUrl,
      "GET",
      `/api/session?directory=${encodeURIComponent(target)}`,
      { token },
    );
    expect(byDirectory.json.data.map((session: any) => session.id)).toEqual([newSession]);

    // The previous project's persisted session is still listed and reachable.
    const oldList = await httpRequest(baseUrl, "GET", `/api/session?project=${oldProject}`, { token });
    expect(oldList.json.data.map((session: any) => session.id)).toEqual([oldSession]);
    const oldInfo = await httpRequest(baseUrl, "GET", `/api/session/${oldSession}`, { token });
    expect(oldInfo.status).toBe(200);
    expect(oldInfo.json.data.location).toEqual({ directory: oldCwd });

    // Prompting the old session switches the runtime cwd back.
    const prompt = await httpRequest(baseUrl, "POST", `/api/session/${oldSession}/prompt`, {
      token,
      body: { text: "Back again" },
    });
    expect(prompt.status).toBe(200);
    expect(harness.service.currentBinding()?.cwd).toBe(oldCwd);
    expect(harness.service.openCodeSessionId()).toBe(oldSession);
  });
});
