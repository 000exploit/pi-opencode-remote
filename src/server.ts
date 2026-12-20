import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { findFiles, isProjectOpenCodeConfig, listDirectory, readFileContent, writeProjectOpenCodeConfig, writeUploadFile } from "./files.ts";
import { getVcsDiff, getVcsInfo, getVcsStatus, listVcsBranches, type VcsDiffMode } from "./git.ts";
import { OPENAPI_DOCUMENT } from "./openapi.ts";
import type { RemoteService } from "./service.ts";
import { PtyExitedError } from "./pty.ts";
import { HttpError, asString, errorMessage, isRecord, parseBasicAuth, parseCookies } from "./util.ts";

const MAX_BODY_BYTES = 40 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const SESSION_COOKIE = "opencode_session";

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(payload.length),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function sendNoContent(res: ServerResponse): void {
  if (res.writableEnded) return;
  res.writeHead(204).end();
}

function sendError(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    try {
      res.destroy();
    } catch {
      // Already gone.
    }
    return;
  }
  if (error instanceof HttpError) {
    const headers: Record<string, string> = {};
    if (error.status === 401) headers["WWW-Authenticate"] = 'Basic realm="opencode", charset="UTF-8"';
    const retryAfter = error.data?.retryAfterSec;
    if (error.status === 429 && typeof retryAfter === "number") headers["Retry-After"] = String(retryAfter);
    sendJson(res, error.status, error.toJSON(), headers);
    return;
  }
  const status = (error as { status?: number } | undefined)?.status;
  if (typeof status === "number" && status >= 400 && status < 600) {
    sendJson(res, status, { name: "Error", message: errorMessage(error) });
    return;
  }
  sendJson(res, 500, { name: "InternalError", message: "Internal server error" });
}

async function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk: Buffer | string) => {
      if (done) return;
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buffer.length;
      if (total > maxBytes) {
        done = true;
        rejectBody(new HttpError(413, "PayloadTooLargeError", "Request body is too large"));
        req.destroy();
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolveBody(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (done) return;
      done = true;
      rejectBody(error);
    });
  });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const buffer = await readBody(req);
  if (buffer.length === 0) return {};
  const text = buffer.toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "InvalidRequestError", "Request body is not valid JSON");
  }
}

function authenticate(service: RemoteService, req: IncomingMessage): boolean {
  const basic = parseBasicAuth(req.headers.authorization);
  if (basic) {
    if (basic.username !== "opencode") return false;
    return service.verifyToken(basic.password);
  }
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (token) return service.verifyToken(token);
  return false;
}

function clientIp(req: IncomingMessage): string {
  const raw = req.socket.remoteAddress ?? "unknown";
  return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
}

function locationDirectory(url: URL): string | undefined {
  return url.searchParams.get("location[directory]") ?? url.searchParams.get("location%5Bdirectory%5D") ?? undefined;
}

function headerLocationDirectory(req: IncomingMessage): string | undefined {
  const raw = req.headers["x-opencode-directory"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function queryInt(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new HttpError(400, "InvalidRequestError", `${name} must be a number`);
  return Math.trunc(value);
}

function queryBool(url: URL, name: string): boolean | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return undefined;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "InvalidRequestError", "Malformed URL segment");
  }
}

function isHtmlRequest(req: IncomingMessage): boolean {
  const accept = String(req.headers.accept ?? "").toLowerCase();
  return accept.includes("text/html") && !accept.includes("application/json");
}

async function handlePairingRedemption(
  service: RemoteService,
  req: IncomingMessage,
  res: ServerResponse,
  code: string,
): Promise<void> {
  const limit = service.rateLimiter.consume(`redeem:${clientIp(req)}`, 20, 60_000);
  if (!limit.allowed) {
    throw new HttpError(429, "RateLimitError", "Too many pairing attempts; try again later", {
      retryAfterSec: limit.retryAfterSec,
    });
  }
  const token = service.redeemPairing(code);
  if (isHtmlRequest(req)) {
    const secure = String(req.headers["x-forwarded-proto"] ?? "").includes("https") ? "; Secure" : "";
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Set-Cookie": `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(service.tokenTtlMs() / 1000)}${secure}`,
    });
    res.end(
      "<!doctype html><html><head><meta charset=\"utf-8\"><title>Paired</title></head>" +
        "<body><h1>Paired</h1><p>This browser session is paired with Pi OpenCode Remote. You can close this window.</p></body></html>",
    );
    return;
  }
  sendJson(res, 200, { token });
}

async function handleRequest(service: RemoteService, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  const url = new URL(req.url ?? "/", "http://localhost");
  // OpenCode accepts the location both as location[directory] and as the
  // x-opencode-directory header (Android/okhttp and the TUI use the header).
  const headerDirectory = headerLocationDirectory(req);
  if (headerDirectory && !locationDirectory(url)) {
    url.searchParams.set("location[directory]", headerDirectory);
  }
  const pathname = url.pathname;
  const segments = pathname.split("/").filter(Boolean).map(decodeSegment);

  // Pairing redemption is the only route that does not require credentials.
  if (segments.length === 3 && segments[0] === "auth" && segments[1] === "connect" && method === "GET") {
    await handlePairingRedemption(service, req, res, segments[2]!);
    return;
  }

  if (!authenticate(service, req)) {
    sendError(res, new HttpError(401, "UnauthorizedError", "Authentication required"));
    return;
  }

  // Never answer /global/health as a healthy v1 server.
  if (pathname === "/global/health") {
    throw new HttpError(404, "NotFoundError", "Not found");
  }

  if (segments.length === 1 && segments[0] === "openapi.json" && method === "GET") {
    sendJson(res, 200, OPENAPI_DOCUMENT);
    return;
  }

  if (segments[0] !== "api") {
    throw new HttpError(404, "NotFoundError", "Not found");
  }

  const resource = segments[1];
  const rest = segments.slice(2);

  switch (resource) {
    case "info": {
      if (rest.length === 0 && method === "GET") {
        sendJson(res, 200, service.info());
        return;
      }
      break;
    }

    case "health": {
      if (rest.length === 0 && method === "GET") {
        sendJson(res, 200, service.health());
        return;
      }
      break;
    }

    case "pair": {
      if (rest.length === 0 && method === "POST") {
        const limit = service.rateLimiter.consume(`pair:${clientIp(req)}`, 10, 5 * 60_000);
        if (!limit.allowed) {
          throw new HttpError(429, "RateLimitError", "Too many pairing codes requested; try again later", {
            retryAfterSec: limit.retryAfterSec,
          });
        }
        const created = service.createPairing();
        sendJson(res, 200, { code: created.code, expires_in: created.expires_in });
        return;
      }
      break;
    }

    case "location": {
      if (rest.length === 0 && method === "GET") {
        sendJson(res, 200, service.getLocation(locationDirectory(url)));
        return;
      }
      break;
    }

    case "project": {
      if (rest.length === 0 && method === "GET") {
        sendJson(res, 200, service.listProjects(queryBool(url, "archived")));
        return;
      }
      if (rest.length === 1 && method === "PATCH") {
        sendJson(res, 200, service.updateProject(rest[0]!, await readJson(req)));
        return;
      }
      break;
    }

    case "permission": {
      if (rest.length === 1 && rest[0] === "request" && method === "GET") {
        const cwd = service.assertLocation(locationDirectory(url));
        sendJson(res, 200, { location: { directory: cwd }, data: service.pendingPermissionRequests() });
        return;
      }
      if (rest.length === 1 && rest[0] === "saved" && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, service.listSavedPermissions(url.searchParams.get("projectID") ?? undefined));
        return;
      }
      if (rest.length === 2 && rest[0] === "saved" && method === "PATCH") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, service.updateSavedPermission(rest[1]!, await readJson(req)));
        return;
      }
      if (rest.length === 2 && rest[0] === "saved" && method === "DELETE") {
        service.assertLocation(locationDirectory(url));
        service.removeSavedPermission(rest[1]!);
        sendNoContent(res);
        return;
      }
      break;
    }

    case "form": {
      if (rest.length === 0 && method === "GET") {
        const cwd = service.assertLocation(locationDirectory(url));
        sendJson(res, 200, service.listPendingForms(cwd));
        return;
      }
      break;
    }

    case "provider": {
      if (rest.length === 0 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.listProviders());
        return;
      }
      if (rest.length === 1 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.getProviderInfo(rest[0]!));
        return;
      }
      break;
    }

    case "integration": {
      if (rest.length === 0 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.listIntegrations());
        return;
      }
      if (rest.length === 1 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.getIntegration(rest[0]!));
        return;
      }
      if (rest.length === 3 && rest[1] === "connect" && rest[2] === "key" && method === "POST") {
        service.assertLocation(locationDirectory(url));
        await service.connectProviderKey(rest[0]!, await readJson(req));
        sendNoContent(res);
        return;
      }
      if (rest.length >= 2 && rest[1] === "connect" && method === "POST") {
        throw new HttpError(
          501,
          "NotImplementedError",
          "This sign-in method is not available through the adapter. Run /login <provider> in Pi instead.",
        );
      }
      break;
    }

    case "credential": {
      if (rest.length === 0 && method === "GET") {
        sendJson(res, 200, await service.listCredentials());
        return;
      }
      if (rest.length === 1 && method === "DELETE") {
        await service.removeCredential(rest[0]!);
        sendNoContent(res);
        return;
      }
      if (rest.length === 2 && rest[1] === "activate" && method === "POST") {
        await service.activateCredential(rest[0]!);
        sendNoContent(res);
        return;
      }
      if (rest.length === 1 && method === "PATCH") {
        throw new HttpError(501, "NotImplementedError", "Credential labels are managed by Pi.");
      }
      break;
    }

    case "model": {
      if (rest.length === 0 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.listModels(url.searchParams.getAll("types")));
        return;
      }
      if (rest.length === 1 && rest[0] === "default" && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.defaultModel());
        return;
      }
      break;
    }

    case "agent": {
      if (rest.length === 0 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.listAgents());
        return;
      }
      break;
    }

    case "command": {
      if (rest.length === 0 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, service.listCommands());
        return;
      }
      break;
    }

    case "mcp": {
      if (rest.length === 0 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.listMcpServers());
        return;
      }
      if (rest.length === 1 && rest[0] === "resource" && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.listMcpResources());
        return;
      }
      break;
    }

    case "plugin": {
      if (rest.length === 0 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, service.listPlugins());
        return;
      }
      break;
    }

    case "skill": {
      if (rest.length === 0 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.listSkills());
        return;
      }
      break;
    }

    case "vcs": {
      if (rest.length === 0 && method === "GET") {
        const cwd = service.assertLocation(locationDirectory(url));
        sendJson(res, 200, { location: { directory: cwd }, data: await getVcsInfo(cwd) });
        return;
      }
      if (rest.length === 1 && rest[0] === "status" && method === "GET") {
        const cwd = service.assertLocation(locationDirectory(url));
        sendJson(res, 200, { location: { directory: cwd }, data: await getVcsStatus(cwd) });
        return;
      }
      if (rest.length === 1 && rest[0] === "diff" && method === "GET") {
        const cwd = service.assertLocation(locationDirectory(url));
        const modeRaw = url.searchParams.get("mode") ?? "working";
        if (modeRaw !== "working" && modeRaw !== "branch" && modeRaw !== "committed") {
          throw new HttpError(400, "InvalidRequestError", "mode must be working, branch, or committed");
        }
        const untrackedRaw = url.searchParams.get("untracked");
        const data = await getVcsDiff(cwd, modeRaw as VcsDiffMode, {
          base: url.searchParams.get("base") ?? undefined,
          context: queryInt(url, "context"),
          untracked: untrackedRaw === "folders" ? "folders" : "files",
        });
        sendJson(res, 200, { location: { directory: cwd }, data });
        return;
      }
      if (rest.length === 1 && rest[0] === "branch" && method === "GET") {
        const cwd = service.assertLocation(locationDirectory(url));
        const data = await listVcsBranches(cwd, url.searchParams.get("search") ?? undefined);
        sendJson(res, 200, { location: { directory: cwd }, data });
        return;
      }
      break;
    }

    case "fs": {
      if (rest.length === 1 && rest[0] === "list" && method === "GET") {
        const cwd = service.assertLocation(locationDirectory(url));
        const requestedPath = url.searchParams.get("path") ?? undefined;
        const data = await listDirectory(cwd, requestedPath, { allowOutside: true });
        sendJson(res, 200, { location: { directory: cwd }, data });
        return;
      }
      if (rest.length === 1 && rest[0] === "find" && method === "GET") {
        const cwd = service.assertLocation(locationDirectory(url));
        const typeRaw = url.searchParams.get("type");
        const type = typeRaw === "directory" || typeRaw === "file" ? typeRaw : undefined;
        const limit = queryInt(url, "limit") ?? 50;
        const data = await findFiles(cwd, url.searchParams.get("query") ?? "", type, limit);
        sendJson(res, 200, { location: { directory: cwd }, data });
        return;
      }
      if (rest.length >= 2 && rest[0] === "read" && method === "GET") {
        const cwd = service.assertLocation(locationDirectory(url));
        const result = await readFileContent(cwd, rest.slice(1), req.headers.range);
        const headers: Record<string, string | number> = {
          "Content-Type": result.contentType,
          "Content-Length": result.buffer.length,
          "Cache-Control": "no-store",
          "Accept-Ranges": "bytes",
        };
        if (result.contentRange) headers["Content-Range"] = result.contentRange;
        res.writeHead(result.status, headers);
        res.end(result.buffer);
        return;
      }
      break;
    }

    case "experimental": {
      if (rest.length === 1 && rest[0] === "config" && method === "PATCH") {
        service.patchConfig(await readJson(req));
        sendNoContent(res);
        return;
      }
      if (rest[0] === "push") {
        if (rest.length === 1 && method === "GET") {
          sendJson(res, 200, service.pushInfo());
          return;
        }
        if (rest.length === 1 && rest[0] === "push") break;
        if (rest[1] === "settings" && rest.length === 2 && method === "PUT") {
          sendJson(res, 200, service.pushSetSettings(await readJson(req)));
          return;
        }
        if (rest[1] === "session" && rest.length === 3) {
          const sessionID = rest[2]!;
          if (method === "PUT") {
            sendJson(res, 200, service.pushSetSessionBell(sessionID, await readJson(req)));
            return;
          }
          if (method === "DELETE") {
            service.pushRemoveSessionBell(sessionID);
            sendNoContent(res);
            return;
          }
        }
        if (rest[1] === "device" && rest.length === 3) {
          const deviceID = rest[2]!;
          if (method === "PUT") {
            sendJson(res, 200, service.pushRegisterDevice(deviceID, await readJson(req)));
            return;
          }
          if (method === "DELETE") {
            service.pushRemoveDevice(deviceID);
            sendNoContent(res);
            return;
          }
          if (method === "PATCH") {
            sendJson(res, 200, service.pushUpdateDevice(deviceID, await readJson(req)));
            return;
          }
        }
        if (rest[1] === "device" && rest.length === 5 && rest[3] === "session") {
          const deviceID = rest[2]!;
          const sessionID = rest[4]!;
          if (method === "PUT") {
            sendJson(res, 200, service.pushSetDeviceBell(deviceID, sessionID, await readJson(req)));
            return;
          }
          if (method === "DELETE") {
            service.pushRemoveDeviceBell(deviceID, sessionID);
            sendNoContent(res);
            return;
          }
        }
      }
      if (rest[0] === "persistent-pty") {
        if (rest.length === 2 && rest[1] === "shutdown" && method === "POST") {
          service.shutdownPersistentPtys();
          sendNoContent(res);
          return;
        }
        if (rest.length === 2 && rest[1] === "handoff" && method === "POST") {
          sendJson(res, 200, service.persistentPtyHandoff());
          return;
        }
        if (rest.length === 2) {
          const ptyID = rest[1]!;
          if (method === "GET") {
            sendJson(res, 200, service.getPersistentPty(ptyID));
            return;
          }
          if (method === "PUT") {
            sendJson(res, 200, service.updatePersistentPty(ptyID, await readJson(req)));
            return;
          }
          if (method === "DELETE") {
            service.removePersistentPty(ptyID);
            sendNoContent(res);
            return;
          }
        }
        if (rest.length === 3 && rest[2] === "snapshot" && method === "GET") {
          sendJson(res, 200, service.snapshotPersistentPty(rest[1]!));
          return;
        }
        if (rest.length === 3 && rest[2] === "connect-token" && method === "POST") {
          const header = req.headers["x-opencode-ticket"];
          const headerValue = Array.isArray(header) ? header[0] : header;
          sendJson(res, 200, service.issuePersistentPtyConnectToken(rest[1]!, headerValue));
          return;
        }
      }
      if (rest[0] === "session" && rest[2] === "terminal") {
        const sessionID = rest[1]!;
        if (rest.length === 3) {
          if (method === "GET") {
            sendJson(res, 200, service.listPersistentPtys(sessionID));
            return;
          }
          if (method === "POST") {
            sendJson(
              res,
              200,
              await service.createPersistentPty(sessionID, await readJson(req), locationDirectory(url)),
            );
            return;
          }
        }
        if (rest.length === 4 && rest[3] === "read" && method === "GET") {
          const linesRaw = url.searchParams.has("lines") ? (url.searchParams.get("lines") ?? "") : null;
          sendJson(res, 200, service.readPersistentPty(sessionID, linesRaw));
          return;
        }
      }
      // Streamed attachment upload used by OpenCode Mobile (POST /api/experimental/fs/write?path=...).
      if (rest.length === 2 && rest[0] === "fs" && rest[1] === "write" && method === "POST") {
        const cwd = service.assertLocation(locationDirectory(url));
        const targetPath = url.searchParams.get("path");
        if (!targetPath) throw new HttpError(400, "InvalidRequestError", "path query parameter is required");
        const buffer = await readBody(req, MAX_UPLOAD_BYTES);
        if (isProjectOpenCodeConfig(cwd, targetPath)) {
          const saved = await writeProjectOpenCodeConfig(cwd, buffer);
          sendJson(res, 200, { location: { directory: cwd }, data: { path: saved } });
          return;
        }
        const saved = await writeUploadFile(service.tmpDir, targetPath, buffer);
        sendJson(res, 200, { location: { directory: cwd }, data: { path: saved } });
        return;
      }
      if (rest.length === 4 && rest[0] === "session" && rest[2] === "context" && method === "GET") {
        if (rest[3] === "usage") {
          const topRaw = url.searchParams.get("topItems");
          let topItems: number | undefined;
          if (topRaw !== null && topRaw !== "") {
            topItems = Number(topRaw);
            if (!Number.isFinite(topItems)) throw new HttpError(400, "InvalidRequestError", "topItems must be a number");
          }
          sendJson(
            res,
            200,
            await service.getSessionContextUsage(rest[1]!, {
              ...(topItems !== undefined ? { topItems } : {}),
              includeText: queryBool(url, "includeText"),
            }),
          );
          return;
        }
        if (rest[3] === "raw") {
          sendJson(res, 200, await service.getSessionContextRaw(rest[1]!));
          return;
        }
      }
      if (rest.length === 4 && rest[0] === "session" && rest[2] === "instructions" && rest[3] === "entries" && method === "GET") {
        sendJson(res, 200, await service.listInstructionEntries(rest[1]!));
        return;
      }
      if (
        rest.length === 5 &&
        rest[0] === "session" &&
        rest[2] === "instructions" &&
        rest[3] === "entries" &&
        method === "PUT"
      ) {
        await service.putInstructionEntry(rest[1]!, rest[4]!, await readJson(req));
        sendNoContent(res);
        return;
      }
      if (
        rest.length === 5 &&
        rest[0] === "session" &&
        rest[2] === "instructions" &&
        rest[3] === "entries" &&
        method === "DELETE"
      ) {
        await service.deleteInstructionEntry(rest[1]!, rest[4]!);
        sendNoContent(res);
        return;
      }
      if (rest.length >= 3 && rest[0] === "skill" && rest[2] === "file" && method === "GET") {
        service.assertLocation(locationDirectory(url));
        const result = await service.readSkillFile(rest[1]!, rest.slice(3));
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(result.buffer.length),
          "Cache-Control": "no-store",
        });
        res.end(result.buffer);
        return;
      }
      if (rest.length === 1 && rest[0] === "artifacts" && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.listArtifacts(url.searchParams.get("sessionID") ?? undefined, url.searchParams.get("provider") ?? undefined));
        return;
      }
      if (rest.length === 1 && rest[0] === "artifacts" && method === "POST") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.createArtifact(await readJson(req)));
        return;
      }
      if (rest.length === 2 && rest[0] === "artifacts" && rest[1] === "providers" && method === "GET") {
        const cwd = service.assertLocation(locationDirectory(url));
        sendJson(res, 200, { location: { directory: cwd }, data: service.listArtifactProviders() });
        return;
      }
      if (rest.length === 2 && rest[0] === "artifacts" && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.getArtifact(rest[1]!));
        return;
      }
      if (rest.length === 2 && rest[0] === "artifacts" && method === "PATCH") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.updateArtifact(rest[1]!, await readJson(req)));
        return;
      }
      if (rest.length === 2 && rest[0] === "artifacts" && method === "DELETE") {
        service.assertLocation(locationDirectory(url));
        await service.deleteArtifact(rest[1]!);
        sendNoContent(res);
        return;
      }
      if (rest.length >= 3 && rest[0] === "artifacts" && rest[2] === "view" && method === "GET") {
        service.assertLocation(locationDirectory(url));
        const file = await service.readArtifactFile(rest[1]!, rest.slice(3));
        res.writeHead(200, {
          "Content-Type": file.contentType,
          "Content-Length": String(file.buffer.length),
          "Cache-Control": "no-store",
        });
        res.end(file.buffer);
        return;
      }
      if (rest.length >= 2 && rest[0] === "mcp") {
        service.assertLocation(locationDirectory(url));
        const name = rest[1]!;
        if (rest.length === 2 && method === "PUT") {
          await service.addMcpServer(name, await readJson(req));
          sendNoContent(res);
          return;
        }
        if (rest.length === 2 && method === "DELETE") {
          await service.removeMcpServer(name);
          sendNoContent(res);
          return;
        }
        if (rest.length === 3 && rest[2] === "connect" && method === "POST") {
          await service.setMcpConnected(name, true);
          sendNoContent(res);
          return;
        }
        if (rest.length === 3 && rest[2] === "disconnect" && method === "POST") {
          await service.setMcpConnected(name, false);
          sendNoContent(res);
          return;
        }
      }
      break;
    }

    case "worktree": {
      if (rest.length === 0) {
        if (method === "GET") {
          sendJson(res, 200, service.listWorktrees(url.searchParams.get("projectID") ?? undefined));
          return;
        }
        if (method === "POST") {
          sendJson(res, 200, await service.createWorktree(await readJson(req)));
          return;
        }
        if (method === "DELETE") {
          await service.removeWorktree(await readJson(req));
          sendNoContent(res);
          return;
        }
      }
      if (rest.length === 1 && rest[0] === "refresh" && method === "POST") {
        await service.refreshWorktrees(await readJson(req));
        sendNoContent(res);
        return;
      }
      break;
    }

    case "pty": {
      const directory = locationDirectory(url);
      if (rest.length === 0 && method === "GET") {
        sendJson(res, 200, service.listPtys(directory));
        return;
      }
      if (rest.length === 0 && method === "POST") {
        sendJson(res, 200, await service.createPty(await readJson(req), directory));
        return;
      }
      if (rest.length === 1) {
        const ptyID = rest[0]!;
        if (method === "GET") {
          sendJson(res, 200, service.getPty(ptyID, directory));
          return;
        }
        if (method === "PUT") {
          sendJson(res, 200, service.updatePty(ptyID, await readJson(req), directory));
          return;
        }
        if (method === "DELETE") {
          service.removePty(ptyID, directory);
          sendNoContent(res);
          return;
        }
      }
      if (rest.length === 2 && rest[1] === "connect-token" && method === "POST") {
        const header = req.headers["x-opencode-ticket"];
        const headerValue = Array.isArray(header) ? header[0] : header;
        sendJson(res, 200, service.issuePtyConnectToken(rest[0]!, headerValue, directory));
        return;
      }
      break;
    }

    case "shell": {
      if (rest.length === 0 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.listShells());
        return;
      }
      if (rest.length === 0 && method === "POST") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.createShell(await readJson(req)));
        return;
      }
      if (rest.length === 1 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.getShell(rest[0]!));
        return;
      }
      if (rest.length === 1 && method === "DELETE") {
        service.assertLocation(locationDirectory(url));
        await service.deleteShell(rest[0]!);
        sendNoContent(res);
        return;
      }
      if (rest.length === 2 && rest[1] === "output" && method === "GET") {
        service.assertLocation(locationDirectory(url));
        const cursor = queryInt(url, "cursor") ?? 0;
        const limit = queryInt(url, "limit") ?? 65536;
        sendJson(res, 200, await service.getShellOutput(rest[0]!, cursor, limit));
        return;
      }
      break;
    }

    case "config": {
      if (rest.length === 0 && method === "GET") {
        service.assertLocation(locationDirectory(url));
        sendJson(res, 200, await service.listConfigDocuments());
        return;
      }
      break;
    }

    case "rpc": {
      if (rest.length === 2 && method === "POST" && rest[0] === "opencode.goal" && rest[1] === "get") {
        const body = await readJson(req);
        const input = isRecord(body) && isRecord(body.input) ? body.input : {};
        const sessionID = asString(input.sessionID);
        if (!sessionID) throw new HttpError(400, "InvalidRequestError", "input.sessionID is required");
        sendJson(res, 200, await service.getGoalRpc(sessionID));
        return;
      }
      break;
    }

    case "event": {
      if (rest.length === 0 && method === "GET") {
        const types = url.searchParams.getAll("types");
        service.events.subscribe(res, { types, directory: service.cwd() });
        return;
      }
      break;
    }

    case "session": {
      await handleSessionRoutes(service, req, res, method, url, rest);
      return;
    }

    default:
      break;
  }

  throw new HttpError(404, "NotFoundError", "Not found");
}

async function handleSessionRoutes(
  service: RemoteService,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  url: URL,
  rest: string[],
): Promise<void> {
  if (rest.length === 0) {
    if (method === "GET") {
      const result = await service.listSessions({
        limit: queryInt(url, "limit"),
        order: url.searchParams.get("order") ?? undefined,
        search: url.searchParams.get("search") ?? undefined,
        parentID: url.searchParams.get("parentID") ?? undefined,
        archived: queryBool(url, "archived"),
        directory: url.searchParams.get("directory") ?? (url.searchParams.get("project") ? undefined : locationDirectory(url)),
        project: url.searchParams.get("project") ?? undefined,
        subpath: url.searchParams.get("subpath") ?? undefined,
        cursor: url.searchParams.get("cursor") ?? undefined,
      });
      sendJson(res, 200, result);
      return;
    }
    if (method === "POST") {
      const body = await readJson(req);
      if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
      sendJson(res, 200, await service.createSession(body));
      return;
    }
    throw new HttpError(405, "MethodNotAllowedError", "Method not allowed");
  }

  if (rest.length === 1 && rest[0] === "active" && method === "GET") {
    sendJson(res, 200, service.activeSessions());
    return;
  }

  const sessionID = rest[0]!;
  const tail = rest.slice(1);

  if (tail.length === 0) {
    if (method === "GET") {
      sendJson(res, 200, await service.getSession(sessionID));
      return;
    }
    if (method === "PATCH") {
      const body = await readJson(req);
      if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
      await service.updateSession(sessionID, body);
      sendNoContent(res);
      return;
    }
    if (method === "DELETE") {
      await service.deleteSession(sessionID);
      sendNoContent(res);
      return;
    }
    throw new HttpError(405, "MethodNotAllowedError", "Method not allowed");
  }

  const action = tail[0];

  switch (action) {
    case "message": {
      if (tail.length === 1 && method === "GET") {
        const result = await service.listMessages(sessionID, {
          limit: queryInt(url, "limit"),
          order: url.searchParams.get("order") ?? undefined,
          cursor: url.searchParams.get("cursor") ?? undefined,
          type: url.searchParams.get("type") ?? undefined,
        });
        sendJson(res, 200, result);
        return;
      }
      if (tail.length === 2 && method === "GET") {
        sendJson(res, 200, await service.getMessage(sessionID, tail[1]!));
        return;
      }
      break;
    }
    case "inbox": {
      if (tail.length === 1 && method === "GET") {
        sendJson(res, 200, await service.listInbox(sessionID));
        return;
      }
      if (tail.length === 2 && method === "DELETE") {
        await service.cancelInbox(sessionID, tail[1]!);
        sendNoContent(res);
        return;
      }
      if (tail.length === 2 && method === "PATCH") {
        await service.updateInboxDelivery(sessionID, tail[1]!, await readJson(req));
        sendNoContent(res);
        return;
      }
      break;
    }
    case "diff": {
      if (tail.length === 1 && method === "GET") {
        const contextRaw = url.searchParams.get("context");
        let context: number | undefined;
        if (contextRaw !== null && contextRaw !== "") {
          const parsed = Number(contextRaw);
          if (!Number.isInteger(parsed) || parsed < 0) {
            throw new HttpError(400, "InvalidRequestError", "context must be a non-negative integer");
          }
          context = parsed;
        }
        sendJson(
          res,
          200,
          await service.getSessionDiff(sessionID, {
            ...(url.searchParams.get("from") ? { from: url.searchParams.get("from")! } : {}),
            ...(url.searchParams.get("to") ? { to: url.searchParams.get("to")! } : {}),
            ...(context !== undefined ? { context } : {}),
          }),
        );
        return;
      }
      break;
    }
    case "move": {
      if (tail.length === 1 && method === "POST") {
        await service.moveSession(sessionID, await readJson(req));
        sendNoContent(res);
        return;
      }
      break;
    }
    case "fork": {
      if (tail.length === 1 && method === "POST") {
        sendJson(res, 200, await service.forkSession(sessionID, await readJson(req)));
        return;
      }
      break;
    }
    case "revert": {
      if (tail.length === 1 && method === "DELETE") {
        await service.clearRevert(sessionID);
        sendNoContent(res);
        return;
      }
      if (tail.length === 2 && tail[1] === "stage" && method === "POST") {
        sendJson(res, 200, await service.stageRevert(sessionID, await readJson(req)));
        return;
      }
      if (tail.length === 2 && tail[1] === "commit" && method === "POST") {
        await service.commitRevert(sessionID);
        sendNoContent(res);
        return;
      }
      break;
    }
    case "context": {
      if (tail.length === 1 && method === "GET") {
        sendJson(res, 200, await service.getSessionContext(sessionID));
        return;
      }
      break;
    }
    case "generate": {
      if (tail.length === 1 && method === "POST") {
        sendJson(res, 200, await service.generateText(sessionID, await readJson(req)));
        return;
      }
      break;
    }
    case "synthetic": {
      if (tail.length === 1 && method === "POST") {
        sendJson(res, 200, await service.addSynthetic(sessionID, await readJson(req)));
        return;
      }
      break;
    }
    case "background": {
      if (tail.length === 1 && method === "POST") {
        await service.backgroundSession(sessionID);
        sendNoContent(res);
        return;
      }
      break;
    }
    case "shell": {
      if (tail.length === 1 && method === "POST") {
        await service.runSessionShell(sessionID, await readJson(req));
        sendNoContent(res);
        return;
      }
      break;
    }
    case "prompt": {
      if (tail.length === 1 && method === "POST") {
        const body = await readJson(req);
        sendJson(res, 200, await service.sendPrompt(sessionID, body));
        return;
      }
      break;
    }
    case "interrupt": {
      if (tail.length === 1 && method === "POST") {
        sendJson(res, 200, await service.interrupt(sessionID, { resume: queryBool(url, "resume") }));
        return;
      }
      break;
    }
    case "compact": {
      if (tail.length === 1 && method === "POST") {
        const body = await readJson(req);
        sendJson(res, 200, await service.compactSession(sessionID, body));
        return;
      }
      break;
    }
    case "model": {
      if (tail.length === 1 && method === "POST") {
        await service.switchModel(sessionID, await readJson(req));
        sendNoContent(res);
        return;
      }
      break;
    }
    case "agent": {
      if (tail.length === 1 && method === "POST") {
        await service.switchAgent(sessionID, await readJson(req));
        sendNoContent(res);
        return;
      }
      break;
    }
    case "command": {
      if (tail.length === 1 && method === "POST") {
        await service.runCommand(sessionID, await readJson(req));
        sendNoContent(res);
        return;
      }
      break;
    }
    case "view": {
      if (tail.length === 1 && method === "POST") {
        service.markViewed(sessionID, await readJson(req));
        sendNoContent(res);
        return;
      }
      break;
    }
    case "permission": {
      if (tail.length === 1 && method === "GET") {
        sendJson(res, 200, { data: service.pendingPermissionRequests(sessionID) });
        return;
      }
      if (tail.length === 3 && tail[2] === "reply" && method === "POST") {
        service.replyToPermission(sessionID, tail[1]!, await readJson(req));
        sendNoContent(res);
        return;
      }
      break;
    }
    case "form": {
      if (tail.length === 1 && method === "GET") {
        sendJson(res, 200, service.listSessionForms(sessionID));
        return;
      }
      if (tail.length === 1 && method === "POST") {
        sendJson(res, 200, await service.createSessionForm(sessionID, await readJson(req)));
        return;
      }
      if (tail.length === 2 && method === "GET") {
        sendJson(res, 200, service.getSessionForm(sessionID, tail[1]!));
        return;
      }
      if (tail.length === 2 && method === "DELETE") {
        await service.cancelForm(sessionID, tail[1]!, url.searchParams.get("message") ?? undefined);
        sendNoContent(res);
        return;
      }
      if (tail.length === 3 && tail[2] === "reply" && method === "POST") {
        await service.replyToForm(sessionID, tail[1]!, await readJson(req));
        sendNoContent(res);
        return;
      }
      break;
    }
    default:
      break;
  }

  throw new HttpError(404, "NotFoundError", "Not found");
}

function rejectUpgrade(socket: Duplex, status: number, name: string, message: string, extraHeaders = ""): void {
  try {
    const payload = JSON.stringify({ name, message });
    socket.end(
      `HTTP/1.1 ${status} ${name}\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\n` +
        `Content-Length: ${Buffer.byteLength(payload)}\r\n${extraHeaders}\r\n${payload}`,
    );
  } catch {
    // The peer may already be gone.
    socket.destroy();
  }
}

function ptyMetaFrame(cursor: number): Buffer {
  const json = Buffer.from(JSON.stringify({ cursor }), "utf8");
  const frame = Buffer.allocUnsafe(json.length + 1);
  frame[0] = 0;
  json.copy(frame, 1);
  return frame;
}

function parseConnectCursor(raw: string | null): number | undefined {
  if (raw === null || raw === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < -1) return undefined;
  return parsed;
}

function wsDataToBuffer(data: unknown): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]);
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return Buffer.from(String(data), "utf8");
}

async function handlePersistentPtyUpgrade(
  service: RemoteService,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  wss: WebSocketServer,
  url: URL,
  ptyID: string,
): Promise<void> {
  if (url.searchParams.has("ticket")) {
    const ticket = url.searchParams.get("ticket") ?? "";
    if (!service.consumePersistentPtyTicket(ticket, ptyID)) {
      rejectUpgrade(socket, 403, "ForbiddenError", "Invalid persistent PTY connect ticket");
      return;
    }
  } else if (!authenticate(service, req)) {
    rejectUpgrade(socket, 401, "UnauthorizedError", "Authentication required", 'WWW-Authenticate: Basic realm="opencode", charset="UTF-8"\r\n');
    return;
  }
  const cursor = Number(url.searchParams.get("cursor") ?? "0");
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    rejectUpgrade(socket, 400, "InvalidRequestError", "cursor must be a non-negative integer");
    return;
  }
  const role = url.searchParams.get("role") === "observer" ? "observer" : "controller";
  const framedInput = url.searchParams.get("input_protocol") === "1";
  const attachmentID = url.searchParams.get("attachment_id") || randomUUID();
  const takeover = url.searchParams.get("takeover") === "true";
  wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
    let attachment: ReturnType<RemoteService["attachPersistentPty"]> | undefined;
    let keepalive: NodeJS.Timeout | undefined;
    const detach = () => {
      if (keepalive) {
        clearInterval(keepalive);
        keepalive = undefined;
      }
      try {
        attachment?.detach();
      } catch {
        // Already detaching.
      }
      attachment = undefined;
    };
    try {
      attachment = service.attachPersistentPty(ptyID, {
        cursor,
        attachmentID,
        role,
        takeover,
        onEvent: (event) => {
          if (ws.readyState !== 1) return;
          if (event.type === "output") {
            ws.send(event.data, { binary: true });
            return;
          }
          if (event.type === "resized") {
            ws.send(
              JSON.stringify({
                type: "resized",
                cols: event.cols,
                rows: event.rows,
                generation: event.generation,
                checkpoint: event.checkpoint.toString("base64"),
              }),
            );
            return;
          }
          ws.send(JSON.stringify(event));
        },
        onEnd: () => {
          try {
            ws.close(1000);
          } catch {
            // Socket already closed.
          }
        },
      });
    } catch {
      try {
        ws.close(4404, "terminal unavailable");
      } catch {
        // Ignore close errors.
      }
      return;
    }
    const attachmentRef = attachment;
    ws.send(
      JSON.stringify({
        type: "attached",
        attachmentID,
        inputProtocol: framedInput ? 1 : 0,
        info: attachmentRef.info,
        role: attachmentRef.role,
        generation: attachmentRef.generation,
        replay: {
          requestedOffset: attachmentRef.replay.requestedOffset,
          availableOffset: attachmentRef.replay.availableOffset,
          endOffset: attachmentRef.replay.endOffset,
          truncated: attachmentRef.replay.truncated,
        },
      }),
    );
    const replay = attachmentRef.replay.data;
    for (let offset = 0; offset < replay.length; offset += 64 * 1024) {
      ws.send(replay.subarray(offset, offset + 64 * 1024), { binary: true });
    }
    ws.send(JSON.stringify({ type: "replay_complete", endOffset: attachmentRef.replay.endOffset }));
    keepalive = setInterval(() => {
      if (ws.readyState !== 1) return;
      try {
        ws.send(JSON.stringify({ type: "keepalive" }));
      } catch {
        // The close handler will detach.
      }
    }, 20_000);
    keepalive.unref?.();
    attachmentRef.activate();
    ws.on("message", (data) => {
      if (!attachment) return;
      const buffer = wsDataToBuffer(data);
      if (framedInput) {
        if (buffer.length < 5) return;
        const type = buffer[0];
        const cols = buffer.readUInt16BE(1);
        const rows = buffer.readUInt16BE(3);
        if ((type !== 0 && type !== 1) || cols === 0 || rows === 0) return;
        if (type === 0) {
          try {
            service.controlPersistentPty(ptyID, attachmentID, cols, rows);
          } catch {
            // Ignore control errors like the OpenCode handler.
          }
        } else {
          try {
            service.inputPersistentPty(ptyID, attachmentID, cols, rows, buffer.subarray(5));
          } catch {
            // Ignore input errors like the OpenCode handler.
          }
        }
        return;
      }
      if (buffer.length === 0) return;
      const size = attachment.info.size;
      try {
        service.inputPersistentPty(ptyID, attachmentID, size.cols, size.rows, buffer);
      } catch {
        // Ignore input errors like the OpenCode handler.
      }
    });
    ws.on("close", detach);
    ws.on("error", detach);
  });
}

async function handleUpgrade(service: RemoteService, req: IncomingMessage, socket: Duplex, head: Buffer, wss: WebSocketServer): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET") {
    rejectUpgrade(socket, 405, "MethodNotAllowedError", "Method not allowed");
    return;
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  let segments: string[];
  try {
    segments = url.pathname.split("/").filter(Boolean).map(decodeSegment);
  } catch {
    rejectUpgrade(socket, 400, "InvalidRequestError", "Malformed URL");
    return;
  }
  if (
    segments.length === 5 &&
    segments[0] === "api" &&
    segments[1] === "experimental" &&
    segments[2] === "persistent-pty" &&
    segments[4] === "connect"
  ) {
    await handlePersistentPtyUpgrade(service, req, socket, head, wss, url, segments[3]!);
    return;
  }
  if (segments.length !== 4 || segments[0] !== "api" || segments[1] !== "pty" || segments[3] !== "connect") {
    rejectUpgrade(socket, 404, "NotFoundError", "Not found");
    return;
  }
  const ptyID = segments[2]!;
  const directoryParam = locationDirectory(url) ?? headerLocationDirectory(req);
  let directory: string;
  try {
    directory = service.assertLocation(directoryParam);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 404;
    const name = error instanceof HttpError ? error.errorName : "LocationNotFoundError";
    rejectUpgrade(socket, status, name, errorMessage(error));
    return;
  }
  const ticket = url.searchParams.get("ticket");
  if (ticket) {
    if (!service.consumePtyTicket(ticket, ptyID, directory)) {
      rejectUpgrade(socket, 403, "ForbiddenError", "Invalid PTY connect ticket");
      return;
    }
  } else if (!authenticate(service, req)) {
    rejectUpgrade(socket, 401, "UnauthorizedError", "Authentication required", 'WWW-Authenticate: Basic realm="opencode", charset="UTF-8"\r\n');
    return;
  }
  const info = service.getPtyInfo(ptyID);
  if (!info) {
    rejectUpgrade(socket, 404, "PtyNotFoundError", `PTY session not found: ${ptyID}`);
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
    let attachment: ReturnType<RemoteService["attachPty"]> | undefined;
    const detach = () => {
      try {
        attachment?.detach();
      } catch {
        // Already detaching.
      }
      attachment = undefined;
    };
    try {
      attachment = service.attachPty(ptyID, parseConnectCursor(url.searchParams.get("cursor")), {
        onData: (chunk: string) => {
          if (ws.readyState === 1) ws.send(chunk);
        },
        onEnd: () => {
          try {
            ws.close(1000);
          } catch {
            // Socket already closed.
          }
        },
      });
    } catch (error) {
      try {
        if (error instanceof PtyExitedError) ws.close(4404, "session exited");
        else if (error instanceof HttpError && error.status === 404) ws.close(4404, "session not found");
        else ws.close(1011, "PTY attach failed");
      } catch {
        // Ignore close errors.
      }
      return;
    }
    const attachmentRef = attachment;
    for (let index = 0; index < attachmentRef.replay.length; index += 64 * 1024) {
      ws.send(attachmentRef.replay.slice(index, index + 64 * 1024));
    }
    ws.send(ptyMetaFrame(attachmentRef.cursor), { binary: true });
    attachmentRef.activate();
    ws.on("message", (data, isBinary) => {
      if (!attachment) return;
      let text: string | undefined;
      if (isBinary) {
        const buffer = Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.isBuffer(data)
            ? data
            : Buffer.from(data as ArrayBuffer);
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
        } catch {
          return;
        }
      } else if (typeof data === "string") {
        text = data;
      } else {
        const buffer = Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.isBuffer(data)
            ? data
            : Buffer.from(data as ArrayBuffer);
        text = buffer.toString("utf8");
      }
      if (text) attachment.write(text);
    });
    ws.on("close", detach);
    ws.on("error", detach);
  });
}

export function createHttpServer(service: RemoteService): Server {
  const wss = new WebSocketServer({ noServer: true, clientTracking: true, perMessageDeflate: false, maxPayload: 4 * 1024 * 1024 });
  const server = createServer((req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    handleRequest(service, req, res).catch((error) => sendError(res, error));
  });
  server.on("upgrade", (req, socket, head) => {
    handleUpgrade(service, req, socket, head, wss).catch(() => {
      socket.destroy();
    });
  });
  server.on("close", () => {
    for (const client of wss.clients) {
      try {
        client.close(1001, "server closing");
      } catch {
        // Ignore.
      }
    }
    wss.close();
  });
  return server;
}
