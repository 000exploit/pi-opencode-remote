import { ADAPTER_VERSION } from "./mapping.ts";

const json = (schema: unknown) => ({ "application/json": { schema } });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const ok = (description: string, schema?: unknown) => ({
  description,
  ...(schema ? { content: json(schema) } : {}),
});
const err = (description: string) => ({ description, content: json(ref("Error")) });
const unauthorized = { $ref: "#/components/responses/Unauthorized" };
const notFound = { $ref: "#/components/responses/NotFound" };
const locationParam = { $ref: "#/components/parameters/LocationDirectory" };
const sessionParam = { $ref: "#/components/parameters/SessionID" };
const jsonBody = (schema: unknown, required = true) => ({
  required,
  content: json(schema),
});
const object = (properties: Record<string, unknown>, required?: string[]) => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
  additionalProperties: true,
});

const stringArray = { type: "array", items: { type: "string" } };
const modelRef = object(
  {
    id: { type: "string" },
    providerID: { type: "string" },
    variant: { type: "string" },
  },
  ["id", "providerID"],
);

const locationRef = object({ directory: { type: "string" } }, ["directory"]);

const sessionInfo = object(
  {
    id: { type: "string" },
    projectID: { type: "string" },
    parentID: { type: "string" },
    fork: object({ sessionID: { type: "string" }, boundary: { type: "object", additionalProperties: true } }),
    revert: object({ messageID: { type: "string" }, partID: { type: "string" } }, ["messageID"]),
    title: { type: "string" },
    version: { type: "string" },
    agent: { type: "string" },
    model: modelRef,
    location: locationRef,
    outcome: { type: "string", enum: ["succeeded", "failed", "interrupted"] },
    cost: { type: "number" },
    tokens: ref("Tokens"),
    time: object({
      created: { type: "integer", format: "int64" },
      updated: { type: "integer", format: "int64" },
      busy: { type: "integer", format: "int64" },
      idle: { type: "integer", format: "int64" },
      viewed: { type: "integer", format: "int64" },
      archived: { type: "integer", format: "int64" },
    }),
  },
  ["id", "title"],
);

const message = {
  type: "object",
  description:
    "OpenCode v2 session message. User and assistant messages keep stable IDs; assistant tool results are folded into the issuing assistant message content.",
  properties: {
    id: { type: "string" },
    type: {
      type: "string",
      enum: [
        "user",
        "assistant",
        "model-switched",
        "agent-switched",
        "location-switched",
        "synthetic",
        "system",
        "shell",
        "compaction",
        "idle",
      ],
    },
    time: object({
      created: { type: "integer", format: "int64" },
      completed: { type: "integer", format: "int64" },
    }),
  },
  required: ["id", "type"],
  additionalProperties: true,
};

const permission = object(
  {
    id: { type: "string" },
    sessionID: { type: "string" },
    action: { type: "string" },
    resources: stringArray,
    save: stringArray,
    metadata: { type: "object", additionalProperties: true },
    message: { type: "string" },
    source: object({
      type: { type: "string", const: "tool" },
      messageID: { type: "string" },
      id: { type: "string" },
    }),
  },
  ["id", "sessionID", "action", "resources", "metadata", "save"],
);

export const OPENAPI_DOCUMENT = {
  openapi: "3.1.0",
  info: {
    title: "Pi OpenCode Mobile Compatibility API",
    version: "1.0.0",
    summary: "OpenCode v2-compatible API profile implemented by the Pi OpenCode Remote extension.",
    description:
      "Implementation profile for connecting the unmodified opencode-mobile/opencode-mobile Android and iOS client " +
      "to a running Pi coding-agent process. Transport is HTTP JSON plus Server-Sent Events (SSE). " +
      "Provider credentials (opencode / opencode-go) are used only by Pi for inference and are never sent to clients. " +
      "Remote API authentication uses HTTP Basic with a 30-day token obtained through the one-time pairing-code exchange. " +
      `Adapter: ${ADAPTER_VERSION}.`,
  },
  servers: [{ url: "http://127.0.0.1:4096", description: "Local example; phones need a LAN/Tailscale or OpenTunnel URL." }],
  security: [{ basicAuth: [] }],
  tags: [
    { name: "Discovery" },
    { name: "Pairing" },
    { name: "Location and projects" },
    { name: "Sessions" },
    { name: "Messages" },
    { name: "Catalog" },
    { name: "Permissions" },
    { name: "VCS" },
    { name: "Filesystem" },
    { name: "Events" },
  ],
  paths: {
    "/api/info": {
      get: {
        tags: ["Discovery"],
        operationId: "getServerInfo",
        summary: "Identify the v2-compatible Pi adapter",
        responses: { "200": ok("Server identity and advertised origins.", ref("ServerInfo")), "401": unauthorized },
      },
    },
    "/api/health": {
      get: {
        tags: ["Discovery"],
        operationId: "getHealth",
        summary: "v2 health payload with the adapter identity",
        responses: { "200": ok("Healthy v2 identity.", ref("HealthInfo")), "401": unauthorized },
      },
    },
    "/api/pair": {
      post: {
        tags: ["Pairing"],
        operationId: "createPairingCode",
        summary: "Create a short-lived, single-use pairing code",
        responses: {
          "200": ok("New pairing code.", ref("PairingCode")),
          "401": unauthorized,
          "429": { $ref: "#/components/responses/RateLimited" },
        },
      },
    },
    "/auth/connect/{code}": {
      get: {
        tags: ["Pairing"],
        operationId: "redeemPairingCode",
        summary: "Exchange a one-time pairing code for a 30-day server token",
        security: [],
        parameters: [
          {
            name: "code",
            in: "path",
            required: true,
            schema: { type: "string", minLength: 1 },
          },
        ],
        responses: {
          "200": ok("Server session token. Browsers receive a session cookie instead.", ref("PairingSession")),
          "401": err("Invalid, expired, or already-used code."),
          "403": err("Pairing disabled or policy denied."),
          "429": { $ref: "#/components/responses/RateLimited" },
        },
      },
    },
    "/openapi.json": {
      get: {
        tags: ["Discovery"],
        operationId: "getOpenApiDocument",
        summary: "Return the runtime API contract used for v2 capability detection",
        responses: { "200": ok("OpenAPI 3.1 document for this adapter.", { type: "object", additionalProperties: true }) },
      },
    },
    "/api/location": {
      get: {
        tags: ["Location and projects"],
        operationId: "getLocation",
        summary: "Resolve a location (defaults to the server home; any existing directory is accepted)",
        parameters: [locationParam],
        responses: { "200": ok("Location / project information.", ref("LocationInfo")), "401": unauthorized, "404": notFound },
      },
    },
    "/api/project": {
      get: {
        tags: ["Location and projects"],
        operationId: "listProjects",
        summary: "List projects opened by this Pi server (active cwd plus known directories)",
        parameters: [{ name: "archived", in: "query", schema: { type: "boolean" } }],
        responses: {
          "200": ok("Project list (direct array).", { type: "array", items: ref("Project") }),
          "401": unauthorized,
        },
      },
    },
    "/api/project/{projectID}": {
      parameters: [{ name: "projectID", in: "path", required: true, schema: { type: "string" } }],
      patch: {
        tags: ["Location and projects"],
        operationId: "updateProject",
        summary: "Update project canonical directory, display metadata, and worktree setup command",
        requestBody: jsonBody(ref("ProjectUpdateRequest")),
        responses: {
          "200": ok("Updated project.", ref("Project")),
          "400": err("Invalid project metadata."),
          "401": unauthorized,
          "404": err("Project not found."),
        },
      },
    },
    "/api/session": {
      get: {
        tags: ["Sessions"],
        operationId: "listSessions",
        summary: "List Pi sessions in the current project",
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1 } },
          { name: "order", in: "query", schema: { type: "string", enum: ["asc", "desc"] } },
          { name: "search", in: "query", schema: { type: "string" } },
          { name: "parentID", in: "query", schema: { type: "string" } },
          { name: "archived", in: "query", schema: { type: "boolean" } },
          { name: "directory", in: "query", schema: { type: "string" } },
          { name: "project", in: "query", schema: { type: "string" } },
          { name: "subpath", in: "query", schema: { type: "string" } },
          { name: "cursor", in: "query", schema: { type: "string" } },
        ],
        responses: { "200": ok("Session page.", ref("SessionPage")), "401": unauthorized, "400": err("Invalid cursor.") },
      },
      post: {
        tags: ["Sessions"],
        operationId: "createSession",
        summary: "Create a new Pi session",
        requestBody: jsonBody(ref("CreateSessionRequest")),
        responses: {
          "200": ok("Created session.", ref("SessionEnvelope")),
          "400": err("Unsupported request."),
          "401": unauthorized,
        },
      },
    },
    "/api/session/active": {
      get: {
        tags: ["Sessions"],
        operationId: "listActiveSessions",
        summary: "List sessions whose Pi agent is currently running",
        responses: { "200": ok("Map of session IDs to running status.", ref("ActiveSessions")), "401": unauthorized },
      },
    },
    "/api/session/{sessionID}": {
      parameters: [sessionParam],
      get: {
        tags: ["Sessions"],
        operationId: "getSession",
        summary: "Get session metadata",
        responses: { "200": ok("Session metadata.", ref("SessionEnvelope")), "401": unauthorized, "404": notFound },
      },
      patch: {
        tags: ["Sessions"],
        operationId: "updateSession",
        summary: "Update mutable session metadata (title and archive state)",
        requestBody: jsonBody(ref("UpdateSessionRequest")),
        responses: { "204": { description: "Updated." }, "400": err("Unsupported field."), "401": unauthorized, "404": notFound },
      },
      delete: {
        tags: ["Sessions"],
        operationId: "deleteSession",
        summary: "Delete a Pi session",
        responses: {
          "204": { description: "Deleted." },
          "401": unauthorized,
          "404": notFound,
          "409": err("Session is running."),
        },
      },
    },
    "/api/session/{sessionID}/message": {
      parameters: [sessionParam],
      get: {
        tags: ["Messages"],
        operationId: "listSessionMessages",
        summary: "Read a page of transcript messages",
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200 } },
          { name: "order", in: "query", schema: { type: "string", enum: ["asc", "desc"] } },
          { name: "cursor", in: "query", schema: { type: "string" } },
          { name: "type", in: "query", schema: { type: "string" } },
        ],
        responses: { "200": ok("Message page.", ref("MessagePage")), "400": err("Invalid cursor."), "404": notFound },
      },
    },
    "/api/session/{sessionID}/message/{messageID}": {
      parameters: [sessionParam, { name: "messageID", in: "path", required: true, schema: { type: "string" } }],
      get: {
        tags: ["Messages"],
        operationId: "getSessionMessage",
        summary: "Read one transcript message",
        responses: { "200": ok("Message object.", ref("MessageEnvelope")), "404": notFound },
      },
    },
    "/api/session/{sessionID}/inbox": {
      parameters: [sessionParam],
      get: {
        tags: ["Messages"],
        operationId: "listSessionInbox",
        summary: "List user items queued but not yet delivered to Pi",
        responses: { "200": ok("Pending inbox items.", ref("InboxListEnvelope")), "404": notFound },
      },
    },
    "/api/session/{sessionID}/inbox/{inboxID}": {
      parameters: [sessionParam, { name: "inboxID", in: "path", required: true, schema: { type: "string" } }],
      delete: {
        tags: ["Messages"],
        operationId: "cancelSessionInbox",
        summary: "Cancel a pending inbox item",
        responses: { "204": { description: "Cancelled or unavailable (no-op)." }, "404": notFound },
      },
      patch: {
        tags: ["Messages"],
        operationId: "updateSessionInbox",
        summary: "Change a pending inbox item's delivery mode",
        requestBody: jsonBody(object({ delivery: { type: "string", enum: ["steer", "queue"] } }, ["delivery"])),
        responses: {
          "204": { description: "Delivery updated." },
          "400": err("Invalid delivery."),
          "404": notFound,
          "409": err("Item already delivered to Pi."),
        },
      },
    },
    "/api/session/{sessionID}/prompt": {
      parameters: [sessionParam],
      post: {
        tags: ["Messages"],
        operationId: "sendPrompt",
        summary: "Queue a user prompt in the selected Pi session",
        description:
          "Returns as soon as the input is accepted; progress and completion arrive on /api/event and the transcript is read through the message endpoint. Reusing an id with the same text is idempotent; conflicting reuse returns 409.",
        requestBody: jsonBody(ref("PromptRequest")),
        responses: {
          "200": ok("Accepted user inbox item.", ref("InboxUserEnvelope")),
          "400": err("Invalid prompt."),
          "404": notFound,
          "409": err("Conflicting reuse of a message ID or no model selected."),
        },
      },
    },
    "/api/session/{sessionID}/interrupt": {
      parameters: [sessionParam],
      post: {
        tags: ["Sessions"],
        operationId: "interruptSession",
        summary: "Interrupt the active Pi turn",
        parameters: [{ name: "resume", in: "query", schema: { type: "boolean" } }],
        responses: { "200": ok("Whether an active execution was interrupted.", ref("InterruptResult")), "404": notFound },
      },
    },
    "/api/session/{sessionID}/compact": {
      parameters: [sessionParam],
      post: {
        tags: ["Sessions"],
        operationId: "compactSession",
        summary: "Compact the session context through Pi",
        description:
          "Runs Pi's manual compaction (aborting any active turn first). Progress and the summary arrive on /api/event as session.compaction.started / session.compaction.ended / session.compaction.failed, and the completed compaction appears in the transcript.",
        requestBody: jsonBody(
          object({
            id: { type: "string" },
            delivery: { type: "string", enum: ["steer", "queue"] },
          }),
        ),
        responses: {
          "200": ok("Queued compaction inbox item.", ref("CompactionInboxEnvelope")),
          "400": err("Invalid request."),
          "404": notFound,
          "409": err("No model selected or compaction already running."),
        },
      },
    },
    "/api/session/{sessionID}/diff": {
      parameters: [sessionParam],
      get: {
        tags: ["Sessions"],
        operationId: "getSessionDiff",
        summary: "Diff the files changed by a session turn",
        description:
          "Compares the adapter's per-turn git-tree snapshots captured before and after a turn. `from` defaults to the newest user message; `to` extends through a later turn; a running turn compares its start snapshot with the live working copy. Ranges spanning a location change are rejected. Non-git projects have no snapshots and return an empty array.",
        parameters: [
          { name: "from", in: "query", required: false, schema: { type: "string" }, description: "User message whose turn to diff." },
          { name: "to", in: "query", required: false, schema: { type: "string" }, description: "Later user message whose turn ends the range." },
          { name: "context", in: "query", required: false, schema: { type: "integer", minimum: 0 }, description: "Unchanged lines around each hunk; omitted returns full-file patches." },
        ],
        responses: {
          "200": ok("Per-file turn diffs.", object({ data: { type: "array", items: ref("FileDiff") } }, ["data"])),
          "400": err("Invalid turn range or message type."),
          "404": err("Session or message not found."),
        },
      },
    },
    "/api/session/{sessionID}/move": {
      parameters: [sessionParam],
      post: {
        tags: ["Sessions"],
        operationId: "moveSession",
        summary: "Move a session to another directory",
        description:
          "Moves an idle session immediately; a busy session moves when its current turn ends. Emits session.moved with the new location.",
        requestBody: jsonBody(ref("MoveSessionRequest")),
        responses: {
          "204": { description: "Move accepted." },
          "400": err("Destination is missing or not a directory."),
          "404": notFound,
        },
      },
    },
    "/api/session/{sessionID}/fork": {
      parameters: [sessionParam],
      post: {
        tags: ["Sessions"],
        operationId: "forkSession",
        summary: "Fork a Pi session",
        description: "Creates a new Pi session containing this session's history before `before`, or the full history when omitted.",
        requestBody: jsonBody(object({ before: { anyOf: [{ type: "string" }, { type: "null" }] } })),
        responses: {
          "200": ok("New forked session.", ref("SessionEnvelope")),
          "400": err("Invalid request."),
          "404": err("Session or message not found."),
        },
      },
    },
    "/api/session/{sessionID}/revert/stage": {
      parameters: [sessionParam],
      post: {
        tags: ["Sessions"],
        operationId: "stageSessionRevert",
        summary: "Stage a revert boundary at a user message",
        requestBody: jsonBody(
          object({ messageID: { type: "string" }, partID: { type: "string" }, files: { type: "boolean" } }, ["messageID"]),
        ),
        responses: {
          "200": ok("Staged revert.", object({ data: ref("SessionRevert") }, ["data"])),
          "400": err("Invalid request."),
          "404": err("Session or message not found."),
        },
      },
    },
    "/api/session/{sessionID}/revert": {
      parameters: [sessionParam],
      delete: {
        tags: ["Sessions"],
        operationId: "clearSessionRevert",
        summary: "Clear a staged revert",
        responses: { "204": { description: "Revert cleared." }, "404": notFound },
      },
    },
    "/api/session/{sessionID}/revert/commit": {
      parameters: [sessionParam],
      post: {
        tags: ["Sessions"],
        operationId: "commitSessionRevert",
        summary: "Commit the staged revert",
        description: "Moves Pi's active branch before the staged user message and emits session.revert.committed.",
        responses: {
          "204": { description: "Revert committed." },
          "404": notFound,
          "409": err("Session is busy."),
        },
      },
    },
    "/api/session/{sessionID}/context": {
      parameters: [sessionParam],
      get: {
        tags: ["Messages"],
        operationId: "getSessionContext",
        summary: "Get active context messages after the last compaction",
        responses: {
          "200": ok("Active context messages.", object({ data: { type: "array", items: message } }, ["data"])),
          "404": notFound,
        },
      },
    },
    "/api/session/{sessionID}/generate": {
      parameters: [sessionParam],
      post: {
        tags: ["Messages"],
        operationId: "generateSessionText",
        summary: "Answer a side question from the session context without mutating history",
        requestBody: jsonBody(object({ prompt: { type: "string" } }, ["prompt"])),
        responses: {
          "200": ok("Generated text with usage.", ref("SessionGenerateResponse")),
          "400": err("Invalid request."),
          "404": notFound,
          "503": err("No model selected or the model request failed."),
        },
      },
    },
    "/api/session/{sessionID}/synthetic": {
      parameters: [sessionParam],
      post: {
        tags: ["Messages"],
        operationId: "addSyntheticMessage",
        summary: "Add a synthetic message the model reads as user input",
        requestBody: jsonBody(
          object(
            {
              id: { type: "string" },
              text: { type: "string" },
              description: { type: "string" },
              metadata: { type: "object", additionalProperties: true },
              delivery: { type: "string", enum: ["steer", "queue"] },
              resume: { type: "boolean" },
            },
            ["text"],
          ),
        ),
        responses: {
          "200": ok("Accepted synthetic inbox item.", object({ data: ref("SyntheticInboxItem") }, ["data"])),
          "400": err("Invalid request."),
          "404": notFound,
          "409": err("Conflicting reuse of a message ID."),
        },
      },
    },
    "/api/session/{sessionID}/background": {
      parameters: [sessionParam],
      post: {
        tags: ["Sessions"],
        operationId: "backgroundSession",
        summary: "Move active blocking work to the background",
        responses: {
          "204": { description: "Blocking work moved to the background." },
          "404": notFound,
        },
      },
    },
    "/api/session/{sessionID}/shell": {
      parameters: [sessionParam],
      post: {
        tags: ["Sessions"],
        operationId: "runSessionShell",
        summary: "Run a shell command in the session's working directory",
        requestBody: jsonBody(
          object({ id: { type: "string" }, command: { type: "string" } }, ["command"]),
        ),
        responses: {
          "204": { description: "Command started; progress arrives as session.shell.started/ended." },
          "400": err("Invalid request."),
          "404": notFound,
        },
      },
    },
    "/api/experimental/artifacts": {
      get: {
        tags: ["Catalog"],
        operationId: "listArtifacts",
        summary: "List published local artifacts",
        parameters: [locationParam],
        responses: {
          "200": ok(
            "Artifacts.",
            object({ location: locationRef, data: { type: "array", items: ref("ArtifactInfo") } }, ["data"]),
          ),
          "403": err("Artifacts are disabled."),
        },
      },
      post: {
        tags: ["Catalog"],
        operationId: "createArtifact",
        summary: "Publish a local artifact",
        parameters: [locationParam],
        requestBody: jsonBody(
          object(
            {
              title: { type: "string" },
              files: { type: "object", additionalProperties: { type: "string" } },
              entry: { type: "string" },
              sessionID: { type: "string" },
            },
            ["title", "files"],
          ),
        ),
        responses: {
          "200": ok("Created artifact.", object({ location: locationRef, data: ref("ArtifactInfo") }, ["data"])),
          "403": err("Artifacts are disabled."),
        },
      },
    },
    "/api/experimental/artifacts/providers": {
      get: {
        tags: ["Catalog"],
        operationId: "listArtifactProviders",
        summary: "List artifact providers",
        parameters: [locationParam],
        responses: {
          "200": ok(
            "Providers.",
            object({ location: locationRef, data: { type: "array", items: { type: "object", additionalProperties: true } } }, ["data"]),
          ),
        },
      },
    },
    "/api/experimental/artifacts/{artifactID}": {
      parameters: [{ name: "artifactID", in: "path", required: true, schema: { type: "string" } }],
      get: {
        tags: ["Catalog"],
        operationId: "getArtifact",
        summary: "Get one artifact",
        parameters: [locationParam],
        responses: {
          "200": ok("Artifact.", object({ location: locationRef, data: ref("ArtifactInfo") }, ["data"])),
          "404": notFound,
        },
      },
      patch: {
        tags: ["Catalog"],
        operationId: "updateArtifact",
        summary: "Update an artifact",
        parameters: [locationParam],
        requestBody: jsonBody(object({ title: { type: "string" }, files: { type: "object", additionalProperties: { type: "string" } }, entry: { type: "string" } })),
        responses: {
          "200": ok("Updated artifact.", object({ location: locationRef, data: ref("ArtifactInfo") }, ["data"])),
          "404": notFound,
        },
      },
      delete: {
        tags: ["Catalog"],
        operationId: "deleteArtifact",
        summary: "Delete an artifact",
        parameters: [locationParam],
        responses: { "204": { description: "Deleted." }, "404": notFound },
      },
    },
    "/api/experimental/artifacts/{artifactID}/view/*": {
      parameters: [{ name: "artifactID", in: "path", required: true, schema: { type: "string" } }],
      get: {
        tags: ["Catalog"],
        operationId: "viewArtifact",
        summary: "Serve an artifact file",
        parameters: [locationParam],
        responses: {
          "200": { description: "File bytes.", content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
          "403": err("Artifacts are disabled."),
          "404": notFound,
        },
      },
    },
    "/api/experimental/session/{sessionID}/context/usage": {
      parameters: [sessionParam],
      get: {
        tags: ["Messages"],
        operationId: "getSessionContextUsage",
        summary: "Experimental per-step context usage and bucket breakdown",
        parameters: [
          { name: "topItems", in: "query", schema: { type: "integer", minimum: 1, maximum: 50 } },
          { name: "includeText", in: "query", schema: { type: "boolean" } },
        ],
        responses: { "200": ok("Context usage.", object({ data: { type: "object", additionalProperties: true } }, ["data"])) },
      },
    },
    "/api/experimental/session/{sessionID}/context/raw": {
      parameters: [sessionParam],
      get: {
        tags: ["Messages"],
        operationId: "getSessionContextRaw",
        summary: "Experimental ordered raw context index",
        responses: { "200": ok("Raw context index.", object({ data: { type: "object", additionalProperties: true } }, ["data"])) },
      },
    },
    "/api/experimental/session/{sessionID}/instructions/entries": {
      parameters: [sessionParam],
      get: {
        tags: ["Messages"],
        operationId: "listInstructionEntries",
        summary: "List API-managed instruction entries attached to the session",
        responses: {
          "200": ok(
            "Instruction entries.",
            object({ data: { type: "array", items: ref("InstructionEntry") } }, ["data"]),
          ),
          "404": notFound,
        },
      },
    },
    "/api/experimental/session/{sessionID}/instructions/entries/{key}": {
      parameters: [sessionParam, { name: "key", in: "path", required: true, schema: { type: "string" } }],
      put: {
        tags: ["Messages"],
        operationId: "putInstructionEntry",
        summary: "Attach or replace one instruction entry",
        requestBody: jsonBody(object({ value: {} }, ["value"])),
        responses: {
          "204": { description: "Stored." },
          "400": err("Invalid key or body."),
          "404": notFound,
          "413": err("Value too large."),
        },
      },
      delete: {
        tags: ["Messages"],
        operationId: "removeInstructionEntry",
        summary: "Remove one instruction entry",
        responses: { "204": { description: "Removed." }, "404": notFound },
      },
    },
    "/api/experimental/skill/{skillID}/file/{path}": {
      parameters: [
        { name: "skillID", in: "path", required: true, schema: { type: "string" } },
        { name: "path", in: "path", required: true, schema: { type: "string" } },
        locationParam,
      ],
      get: {
        tags: ["Catalog"],
        operationId: "getSkillFile",
        summary: "Read a file of a Pi skill",
        responses: {
          "200": { description: "File bytes.", content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
          "404": notFound,
        },
      },
    },
    "/api/session/{sessionID}/model": {
      parameters: [sessionParam],
      post: {
        tags: ["Catalog"],
        operationId: "switchSessionModel",
        summary: "Change the model for subsequent turns",
        requestBody: jsonBody(object({ model: modelRef }, ["model"])),
        responses: {
          "204": { description: "Model changed." },
          "400": err("Unknown or unavailable model."),
          "404": notFound,
          "409": err("Model authentication is not configured."),
        },
      },
    },
    "/api/session/{sessionID}/agent": {
      parameters: [sessionParam],
      post: {
        tags: ["Catalog"],
        operationId: "switchSessionAgent",
        summary: "Select the session agent: build (full tools) or plan (read-only, shell asks)",
        requestBody: jsonBody(object({ agent: { type: "string" } }, ["agent"])),
        responses: { "204": { description: "Agent selected." }, "400": err("Unknown agent."), "404": notFound },
      },
    },
    "/api/session/{sessionID}/command": {
      parameters: [sessionParam],
      post: {
        tags: ["Catalog"],
        operationId: "runSessionCommand",
        summary: "Run a Pi slash command in the selected session",
        requestBody: jsonBody(
          object({ name: { type: "string" }, text: { type: "string" }, delivery: { type: "string" } }, ["name"]),
        ),
        responses: { "204": { description: "Command accepted." }, "400": err("Unknown command."), "404": notFound },
      },
    },
    "/api/session/{sessionID}/view": {
      parameters: [sessionParam],
      post: {
        tags: ["Sessions"],
        operationId: "markSessionViewed",
        summary: "Move the session's viewed watermark",
        requestBody: jsonBody(object({ idle: { type: "integer", format: "int64" } }, ["idle"])),
        responses: { "204": { description: "Viewed." }, "404": notFound },
      },
    },
    "/api/session/{sessionID}/permission": {
      parameters: [sessionParam],
      get: {
        tags: ["Permissions"],
        operationId: "listSessionPermissions",
        summary: "List pending permission requests owned by this session",
        responses: {
          "200": ok("Pending permissions.", object({ data: { type: "array", items: ref("PermissionRequest") } }, ["data"])),
          "404": notFound,
        },
      },
    },
    "/api/session/{sessionID}/permission/{requestID}/reply": {
      parameters: [sessionParam, { name: "requestID", in: "path", required: true, schema: { type: "string" } }],
      post: {
        tags: ["Permissions"],
        operationId: "replyToPermission",
        summary: "Approve or reject a pending tool permission request",
        requestBody: jsonBody(
          object(
            {
              decision: { type: "string", enum: ["once", "always", "reject"] },
              message: { type: "string" },
            },
            ["decision"],
          ),
        ),
        responses: { "204": { description: "Decision recorded." }, "400": err("Invalid decision."), "404": notFound },
      },
    },
    "/api/session/{sessionID}/form": {
      parameters: [sessionParam],
      get: {
        tags: ["Permissions"],
        operationId: "session.form.list",
        summary: "List pending forms from attached question providers",
        responses: {
          "200": ok("Pending forms.", object({ data: { type: "array", items: ref("FormInfo") } }, ["data"])),
        },
      },
      post: {
        tags: ["Permissions"],
        operationId: "session.form.create",
        summary: "Create a form through the built-in system question provider",
        requestBody: jsonBody(ref("FormCreate")),
        responses: {
          "200": ok("Created form.", object({ data: ref("FormInfo") }, ["data"])),
          "400": err("Invalid form."),
          "409": err("Form already exists."),
        },
      },
    },
    "/api/session/{sessionID}/form/{formID}": {
      parameters: [sessionParam, { name: "formID", in: "path", required: true, schema: { type: "string" } }],
      get: {
        tags: ["Permissions"],
        operationId: "session.form.get",
        summary: "Get one form and its current state",
        responses: {
          "200": ok("Form detail.", object({ data: ref("FormDetail") }, ["data"])),
          "404": notFound,
        },
      },
      delete: {
        tags: ["Permissions"],
        operationId: "session.form.cancel",
        summary: "Cancel a pending multi-question form",
        parameters: [{ name: "message", in: "query", schema: { type: "string" } }],
        responses: { "204": { description: "Cancelled." }, "404": notFound, "409": err("Form already settled.") },
      },
    },
    "/api/session/{sessionID}/form/{formID}/reply": {
      parameters: [sessionParam, { name: "formID", in: "path", required: true, schema: { type: "string" } }],
      post: {
        tags: ["Permissions"],
        operationId: "session.form.reply",
        summary: "Answer a pending question form",
        requestBody: jsonBody(ref("FormReply")),
        responses: {
          "204": { description: "Answered." },
          "400": err("Invalid answer."),
          "404": notFound,
          "409": err("Form already settled."),
        },
      },
    },
    "/api/permission/request": {
      get: {
        tags: ["Permissions"],
        operationId: "listPendingPermissions",
        summary: "List all pending permission requests for the location",
        parameters: [locationParam],
        responses: {
          "200": ok(
            "Pending permissions.",
            object({ location: locationRef, data: { type: "array", items: ref("PermissionRequest") } }, ["data"]),
          ),
        },
      },
    },
    "/api/permission/saved": {
      get: {
        tags: ["Permissions"],
        operationId: "listSavedPermissions",
        summary: "List saved permission rules for the active project",
        parameters: [locationParam, { name: "projectID", in: "query", schema: { type: "string" } }],
        responses: {
          "200": ok("Saved permissions.", object({ data: { type: "array", items: ref("SavedPermission") } }, ["data"])),
        },
      },
    },
    "/api/permission/saved/{id}": {
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      patch: {
        tags: ["Permissions"],
        operationId: "updateSavedPermission",
        summary: "Update a saved permission's action or resource",
        requestBody: jsonBody(object({ action: { type: "string" }, resource: { type: "string" } })),
        responses: {
          "200": ok("Updated saved permission.", object({ data: ref("SavedPermission") }, ["data"])),
          "404": notFound,
          "409": err("Duplicate saved permission."),
        },
      },
      delete: {
        tags: ["Permissions"],
        operationId: "removeSavedPermission",
        summary: "Remove a saved permission",
        responses: { "204": { description: "Removed." }, "404": notFound },
      },
    },
    "/api/form": {
      get: {
        tags: ["Permissions"],
        operationId: "form.list",
        summary: "List pending question forms for the location",
        parameters: [locationParam],
        responses: { "200": ok("Pending forms.", ref("LocatedFormList")) },
      },
    },
    "/api/experimental/push": {
      get: {
        tags: ["Catalog"],
        operationId: "experimental.push.get",
        summary: "Get push notification settings, registered phones, bells and pauses",
        responses: { "200": ok("Push info.", object({ data: ref("PushInfo") }, ["data"])) },
      },
    },
    "/api/experimental/push/device/{deviceID}": {
      parameters: [{ name: "deviceID", in: "path", required: true, schema: { type: "string" } }],
      put: {
        tags: ["Catalog"],
        operationId: "experimental.push.device.register",
        summary: "Register or renew a phone relay callback and public key",
        requestBody: jsonBody(ref("PushRegister")),
        responses: {
          "200": ok("Registered.", object({ data: ref("PushRegistered") }, ["data"])),
          "400": err("Invalid push registration."),
        },
      },
      delete: {
        tags: ["Catalog"],
        operationId: "experimental.push.device.remove",
        summary: "Stop sending notifications to a phone",
        responses: { "204": { description: "Removed." } },
      },
      patch: {
        tags: ["Catalog"],
        operationId: "experimental.push.device.update",
        summary: "Pause or update a phone's notification level",
        requestBody: jsonBody(ref("PushDevicePatch")),
        responses: {
          "200": ok("Updated phone.", object({ data: ref("PushDevice") }, ["data"])),
          "404": notFound,
        },
      },
    },
    "/api/experimental/push/device/{deviceID}/session/{sessionID}": {
      parameters: [
        { name: "deviceID", in: "path", required: true, schema: { type: "string" } },
        { name: "sessionID", in: "path", required: true, schema: { type: "string" } },
      ],
      put: {
        tags: ["Catalog"],
        operationId: "experimental.push.device.session.set",
        summary: "Set one phone's bell for one session",
        requestBody: jsonBody(ref("PushBell")),
        responses: {
          "200": ok("Bell.", object({ data: ref("PushBell") }, ["data"])),
          "404": notFound,
        },
      },
      delete: {
        tags: ["Catalog"],
        operationId: "experimental.push.device.session.remove",
        summary: "Clear one phone's session bell",
        responses: { "204": { description: "Removed." }, "404": notFound },
      },
    },
    "/api/experimental/push/session/{sessionID}": {
      parameters: [{ name: "sessionID", in: "path", required: true, schema: { type: "string" } }],
      put: {
        tags: ["Catalog"],
        operationId: "experimental.push.session.set",
        summary: "Set the shared bell for one session",
        requestBody: jsonBody(ref("PushBell")),
        responses: { "200": ok("Bell.", object({ data: ref("PushBell") }, ["data"])) },
      },
      delete: {
        tags: ["Catalog"],
        operationId: "experimental.push.session.remove",
        summary: "Clear the shared session bell",
        responses: { "204": { description: "Removed." } },
      },
    },
    "/api/experimental/push/settings": {
      put: {
        tags: ["Catalog"],
        operationId: "experimental.push.settings.set",
        summary: "Pause or resume notifications for every phone",
        requestBody: jsonBody(ref("PushSettings")),
        responses: { "200": ok("Settings.", object({ data: ref("PushSettings") }, ["data"])) },
      },
    },
    "/api/provider": {
      get: {
        tags: ["Catalog"],
        operationId: "listProviders",
        summary: "List configured OpenCode providers visible to Pi",
        parameters: [locationParam],
        responses: { "200": ok("Location-scoped provider catalogue.", ref("LocatedProviderList")) },
      },
    },
    "/api/provider/{providerID}": {
      get: {
        tags: ["Catalog"],
        operationId: "getProvider",
        summary: "Get one configured provider",
        parameters: [{ name: "providerID", in: "path", required: true, schema: { type: "string" } }, locationParam],
        responses: {
          "200": ok("Location-scoped provider.", ref("LocatedProvider")),
          "404": notFound,
        },
      },
    },
    "/api/integration": {
      get: {
        tags: ["Catalog"],
        operationId: "listIntegrations",
        summary: "Connections view of providers available in Pi",
        description:
          "Lists each available Pi provider as an OpenCode integration. Key-based providers advertise a key connect method; OAuth providers advertise a command method pointing to Pi's /login. Secret values are never returned.",
        parameters: [locationParam],
        responses: { "200": ok("Location-scoped integrations.", ref("LocatedIntegrationList")) },
      },
    },
    "/api/integration/{integrationID}": {
      get: {
        tags: ["Catalog"],
        operationId: "getIntegration",
        summary: "Get one Pi provider as an OpenCode integration",
        parameters: [{ name: "integrationID", in: "path", required: true, schema: { type: "string" } }, locationParam],
        responses: {
          "200": ok("Location-scoped integration.", ref("LocatedIntegration")),
          "404": notFound,
        },
      },
    },
    "/api/integration/{integrationID}/connect/key": {
      post: {
        tags: ["Catalog"],
        operationId: "connectIntegrationKey",
        summary: "Connect an API-key provider by saving its key in Pi's auth.json",
        parameters: [{ name: "integrationID", in: "path", required: true, schema: { type: "string" } }, locationParam],
        requestBody: jsonBody(object({ key: { type: "string" }, label: { type: "string" } }, ["key"])),
        responses: {
          "204": { description: "Credential stored and Pi model availability refreshed." },
          "400": err("Missing key or provider requires OAuth /login."),
          "404": notFound,
        },
      },
    },
    "/api/credential": {
      get: {
        tags: ["Catalog"],
        operationId: "listCredentials",
        summary: "List credential metadata for available Pi providers without secret material",
        description:
          "Every entry references an external credential owned by Pi; key/OAuth secrets are never returned. Deleting an entry removes the provider credential from Pi's auth.json.",
        responses: { "200": ok("Credential metadata.", ref("CredentialList")) },
      },
    },
    "/api/credential/{credentialID}": {
      delete: {
        tags: ["Catalog"],
        operationId: "removeCredential",
        summary: "Sign out a provider by removing its credential from Pi's auth.json",
        parameters: [{ name: "credentialID", in: "path", required: true, schema: { type: "string" } }],
        responses: { "204": { description: "Credential removed." }, "404": notFound },
      },
    },
    "/api/credential/{credentialID}/activate": {
      post: {
        tags: ["Catalog"],
        operationId: "activateCredential",
        summary: "Mark a stored provider credential active (Pi keeps one credential per provider)",
        parameters: [{ name: "credentialID", in: "path", required: true, schema: { type: "string" } }],
        responses: { "204": { description: "Credential is active." }, "404": notFound },
      },
    },
    "/api/model": {
      get: {
        tags: ["Catalog"],
        operationId: "listModels",
        summary: "List selectable Pi models for the configured OpenCode providers",
        parameters: [
          locationParam,
          {
            name: "types",
            in: "query",
            style: "form",
            explode: true,
            schema: { type: "array", items: { type: "string" } },
          },
        ],
        responses: { "200": ok("Location-scoped model catalogue.", ref("LocatedModelList")) },
      },
    },
    "/api/model/default": {
      get: {
        tags: ["Catalog"],
        operationId: "getDefaultModel",
        summary: "Get the Pi session's current/default model",
        parameters: [locationParam],
        responses: { "200": ok("Location and default model.", ref("LocatedModel")), "503": err("No model available.") },
      },
    },
    "/api/agent": {
      get: {
        tags: ["Catalog"],
        operationId: "listAgents",
        summary: "List OpenCode-compatible primary agents: build (default) and plan",
        parameters: [locationParam],
        responses: { "200": ok("Location-scoped agent list.", ref("LocatedAgentList")) },
      },
    },
    "/api/command": {
      get: {
        tags: ["Catalog"],
        operationId: "listCommands",
        summary: "List slash commands actually available to this Pi session",
        parameters: [locationParam],
        responses: { "200": ok("Location-scoped command list.", ref("LocatedCommandList")) },
      },
    },
    "/api/mcp": {
      get: {
        tags: ["Catalog"],
        operationId: "listMcpServers",
        summary: "List configured MCP servers and inferred connection status",
        parameters: [locationParam],
        responses: {
          "200": ok("MCP servers.", object({ location: locationRef, data: { type: "array", items: ref("McpServer") } }, ["data"])),
        },
      },
    },
    "/api/mcp/resource": {
      get: {
        tags: ["Catalog"],
        operationId: "listMcpResources",
        summary: "List MCP resources and resource templates from configured/connected MCP servers",
        parameters: [locationParam],
        responses: {
          "200": ok(
            "Resource catalog.",
            object(
              {
                location: locationRef,
                data: object(
                  { resources: { type: "array", items: ref("McpResource") }, templates: { type: "array", items: ref("McpResourceTemplate") } },
                  ["resources", "templates"],
                ),
              },
              ["data"],
            ),
          ),
        },
      },
    },
    "/api/experimental/mcp/{server}": {
      parameters: [{ name: "server", in: "path", required: true, schema: { type: "string" } }],
      put: {
        tags: ["Catalog"],
        operationId: "addMcpServer",
        summary: "Register an MCP server at runtime",
        parameters: [locationParam],
        requestBody: jsonBody(object({ config: { type: "object", additionalProperties: true } }, ["config"])),
        responses: { "204": { description: "Registered." }, "400": err("Invalid config.") },
      },
      delete: {
        tags: ["Catalog"],
        operationId: "removeMcpServer",
        summary: "Unregister an MCP server",
        parameters: [locationParam],
        responses: { "204": { description: "Removed." }, "404": notFound },
      },
    },
    "/api/experimental/mcp/{server}/connect": {
      parameters: [{ name: "server", in: "path", required: true, schema: { type: "string" } }],
      post: {
        tags: ["Catalog"],
        operationId: "connectMcpServer",
        summary: "Connect an MCP server",
        parameters: [locationParam],
        responses: { "204": { description: "Connected." }, "404": notFound },
      },
    },
    "/api/experimental/mcp/{server}/disconnect": {
      parameters: [{ name: "server", in: "path", required: true, schema: { type: "string" } }],
      post: {
        tags: ["Catalog"],
        operationId: "disconnectMcpServer",
        summary: "Disconnect an MCP server",
        parameters: [locationParam],
        responses: { "204": { description: "Disconnected." }, "404": notFound },
      },
    },
    "/api/plugin": {
      get: {
        tags: ["Catalog"],
        operationId: "plugin.list",
        summary: "List enabled Pi extensions and packages as OpenCode Plugin.Info entries (read-only)",
        parameters: [locationParam],
        responses: {
          "200": ok("Plugins.", ref("LocatedPluginList")),
        },
      },
    },
    "/api/skill": {
      get: {
        tags: ["Catalog"],
        operationId: "listSkills",
        summary: "List skills registered in Pi",
        parameters: [locationParam],
        responses: {
          "200": ok("Skills.", object({ location: locationRef, data: { type: "array", items: ref("SkillInfo") } }, ["data"])),
        },
      },
    },
    "/api/config": {
      get: {
        tags: ["Catalog"],
        operationId: "config.get",
        summary: "Return Pi adapter configuration documents for the active location",
        parameters: [locationParam],
        responses: {
          "200": ok(
            "Configuration documents.",
            { type: "array", items: { type: "object", additionalProperties: true } },
          ),
        },
      },
    },
    "/api/experimental/config": {
      patch: {
        tags: ["Catalog"],
        operationId: "experimental.config.update",
        summary:
          "Patch the adapter config: agents.<build|plan>.model, agents.<id>.permissions, plan.allowedCommands",
        requestBody: jsonBody(
          object({
            agents: { type: "object", additionalProperties: true },
            plan: { type: "object", additionalProperties: true },
          }),
          false,
        ),
        responses: { "204": { description: "Configuration updated." }, "400": err("Invalid configuration.") },
      },
    },
    "/api/rpc/{rpcID}/{method}": {
      parameters: [
        { name: "rpcID", in: "path", required: true, schema: { type: "string" } },
        { name: "method", in: "path", required: true, schema: { type: "string" } },
      ],
      post: {
        tags: ["Catalog"],
        operationId: "rpc.call",
        summary: "Plugin RPC endpoint (supports opencode.goal/get)",
        parameters: [locationParam],
        requestBody: jsonBody(object({ input: { type: "object", additionalProperties: true } }), false),
        responses: {
          "200": ok("RPC output.", object({ output: { anyOf: [{ type: "object", additionalProperties: true }, { type: "null" }] } }, ["output"])),
          "400": err("Invalid RPC input."),
          "404": notFound,
        },
      },
    },
    "/api/worktree": {
      get: {
        tags: ["Location and projects"],
        operationId: "listWorktrees",
        summary: "Return the project's saved worktree inventory",
        parameters: [{ name: "projectID", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          "200": ok("Worktree directory inventory.", { type: "array", items: ref("WorktreeDirectory") }),
          "401": unauthorized,
          "404": err("Project not found."),
        },
      },
      post: {
        tags: ["Location and projects"],
        operationId: "createWorktree",
        summary: "Create a detached git worktree for a project and remember it",
        requestBody: jsonBody(ref("WorktreeCreateRequest")),
        responses: {
          "200": ok("Created worktree.", ref("WorktreeInfo")),
          "400": err("Worktree creation failed."),
          "404": err("Project not found."),
        },
      },
      delete: {
        tags: ["Location and projects"],
        operationId: "removeWorktree",
        summary: "Remove a saved worktree from disk and inventory",
        requestBody: jsonBody(ref("WorktreeRemoveRequest")),
        responses: {
          "204": { description: "Removed." },
          "400": err("Worktree removal failed (forceRequired for dirty worktrees)."),
          "404": err("Project not found."),
        },
      },
    },
    "/api/worktree/refresh": {
      post: {
        tags: ["Location and projects"],
        operationId: "refreshWorktrees",
        summary: "Discover git worktrees of a project and reconcile saved inventory",
        requestBody: jsonBody(ref("WorktreeRefreshRequest")),
        responses: {
          "204": { description: "Refreshed." },
          "400": err("Worktree refresh failed."),
          "404": err("Project not found."),
        },
      },
    },
    "/api/experimental/session/{sessionID}/terminal/read": {
      get: {
        tags: ["Sessions"],
        operationId: "experimental.persistentPty.read",
        summary: "Read the session's most recently controlled terminal",
        parameters: [
          sessionParam,
          {
            name: "lines",
            in: "query",
            required: false,
            schema: { type: "string" },
            description: "Number of trailing rows to read, up to 65535. Defaults to the live terminal height.",
          },
        ],
        responses: {
          "200": ok(
            "Current terminal screen, or null when none is selected.",
            object({ data: { anyOf: [ref("PersistentPtyReadResult"), { type: "null" }] } }, ["data"]),
          ),
          "400": err("Invalid lines value."),
          "401": unauthorized,
        },
      },
    },
    "/api/experimental/session/{sessionID}/terminal": {
      get: {
        tags: ["Sessions"],
        operationId: "experimental.persistentPty.list",
        summary: "List persistent terminals for a session",
        parameters: [sessionParam],
        responses: {
          "200": ok(
            "Session terminals.",
            object({ data: { type: "array", items: ref("PersistentPtyInfo") } }, ["data"]),
          ),
          "401": unauthorized,
        },
      },
      post: {
        tags: ["Sessions"],
        operationId: "experimental.persistentPty.create",
        summary: "Create a persistent terminal for a session",
        parameters: [sessionParam],
        requestBody: jsonBody(ref("PersistentPtyCreateRequest")),
        responses: {
          "200": ok("Created persistent terminal.", object({ data: ref("PersistentPtyInfo") }, ["data"])),
          "400": err("Invalid request or working directory."),
          "401": unauthorized,
          "503": err("Terminal service unavailable."),
        },
      },
    },
    "/api/experimental/persistent-pty/shutdown": {
      post: {
        tags: ["Sessions"],
        operationId: "experimental.persistentPty.shutdown",
        summary: "Terminate all persistent terminals",
        responses: { "204": { description: "Shut down." }, "401": unauthorized },
      },
    },
    "/api/experimental/persistent-pty/handoff": {
      post: {
        tags: ["Sessions"],
        operationId: "experimental.persistentPty.handoff",
        summary: "Prepare a persistent terminal handoff for server replacement",
        description: "The adapter keeps terminals in-process, so no daemon handoff can be prepared and handoff is null.",
        responses: {
          "200": ok(
            "Prepared handoff, or null when none is available.",
            object(
              {
                handoff: {
                  anyOf: [
                    object(
                      {
                        directory: { type: "string" },
                        instanceID: { type: "string" },
                        ticket: { type: "string" },
                        expiresAt: { type: "number" },
                      },
                      ["directory", "instanceID", "ticket", "expiresAt"],
                    ),
                    { type: "null" },
                  ],
                },
              },
              ["handoff"],
            ),
          ),
          "401": unauthorized,
        },
      },
    },
    "/api/experimental/persistent-pty/{ptyID}": {
      parameters: [{ name: "ptyID", in: "path", required: true, schema: { type: "string" } }],
      get: {
        tags: ["Sessions"],
        operationId: "experimental.persistentPty.get",
        summary: "Get one persistent terminal",
        responses: {
          "200": ok("Persistent terminal.", object({ data: ref("PersistentPtyInfo") }, ["data"])),
          "401": unauthorized,
          "404": notFound,
        },
      },
      put: {
        tags: ["Sessions"],
        operationId: "experimental.persistentPty.update",
        summary: "Resize or rename a persistent terminal",
        requestBody: jsonBody(ref("PersistentPtyUpdateRequest"), false),
        responses: {
          "200": ok("Updated persistent terminal.", object({ data: ref("PersistentPtyInfo") }, ["data"])),
          "400": err("Invalid request."),
          "401": unauthorized,
          "404": notFound,
          "503": err("Terminal service unavailable or controller mismatch."),
        },
      },
      delete: {
        tags: ["Sessions"],
        operationId: "experimental.persistentPty.remove",
        summary: "Terminate and remove a persistent terminal",
        responses: { "204": { description: "Removed." }, "401": unauthorized, "404": notFound },
      },
    },
    "/api/experimental/persistent-pty/{ptyID}/snapshot": {
      parameters: [{ name: "ptyID", in: "path", required: true, schema: { type: "string" } }],
      get: {
        tags: ["Sessions"],
        operationId: "experimental.persistentPty.snapshot",
        summary: "Restore a persistent terminal screen from a snapshot checkpoint",
        responses: {
          "200": ok("Terminal snapshot.", object({ data: ref("PersistentPtySnapshot") }, ["data"])),
          "401": unauthorized,
          "404": notFound,
        },
      },
    },
    "/api/experimental/persistent-pty/{ptyID}/connect-token": {
      parameters: [{ name: "ptyID", in: "path", required: true, schema: { type: "string" } }],
      post: {
        tags: ["Sessions"],
        operationId: "experimental.persistentPty.connectToken",
        summary: "Create a single-use persistent terminal WebSocket ticket",
        parameters: [{ name: "x-opencode-ticket", in: "header", required: false, schema: { type: "string" } }],
        responses: {
          "200": ok("Connect ticket.", object({ data: ref("PtyConnectToken") }, ["data"])),
          "401": unauthorized,
          "403": err("Invalid ticket request."),
          "404": notFound,
        },
      },
    },
    "/api/experimental/persistent-pty/{ptyID}/connect": {
      parameters: [{ name: "ptyID", in: "path", required: true, schema: { type: "string" } }],
      get: {
        tags: ["Sessions"],
        operationId: "experimental.persistentPty.connect",
        summary: "Connect to a persistent PTY",
        description:
          "WebSocket upgrade. Sends an attached JSON frame, optional binary replay bytes, replay_complete JSON, then live binary output and JSON events. With input_protocol=1, client binary frames have a 5-byte header (type, uint16 cols, uint16 rows) followed by input bytes; type 0 applies size/control only.",
        "x-websocket": true,
        parameters: [
          { name: "attachment_id", in: "query", required: false, schema: { type: "string" } },
          { name: "cursor", in: "query", required: false, schema: { type: "string" }, description: "Output byte offset to replay from. Defaults to 0." },
          { name: "role", in: "query", required: false, schema: { type: "string" }, description: "controller (default) or observer." },
          { name: "takeover", in: "query", required: false, schema: { type: "string" } },
          { name: "input_protocol", in: "query", required: false, schema: { type: "string" } },
          { name: "ticket", in: "query", required: false, schema: { type: "string" } },
        ],
        responses: {
          "200": ok("WebSocket upgrade.", { type: "boolean" }),
          "400": err("Invalid cursor."),
          "401": unauthorized,
          "403": err("Invalid ticket."),
          "404": notFound,
        },
      },
    },
    "/api/pty": {
      get: {
        tags: ["Sessions"],
        operationId: "listPtys",
        summary: "List PTY sessions for the location (including exited sessions retained until removal)",
        parameters: [locationParam],
        responses: {
          "200": ok(
            "PTY sessions.",
            object({ location: locationRef, data: { type: "array", items: ref("PtyInfo") } }, ["data"]),
          ),
          "401": unauthorized,
        },
      },
      post: {
        tags: ["Sessions"],
        operationId: "createPty",
        summary: "Create a pseudo-terminal session for the location",
        parameters: [locationParam],
        requestBody: jsonBody(ref("PtyCreateRequest"), false),
        responses: {
          "200": ok("Created PTY session.", object({ location: locationRef, data: ref("PtyInfo") }, ["data"])),
          "400": err("Invalid request."),
          "503": err("PTY sessions are unavailable in this runtime."),
        },
      },
    },
    "/api/pty/{ptyID}": {
      parameters: [{ name: "ptyID", in: "path", required: true, schema: { type: "string" } }],
      get: {
        tags: ["Sessions"],
        operationId: "getPty",
        summary: "Get one PTY session including its exit code once exited",
        parameters: [locationParam],
        responses: {
          "200": ok("PTY session.", object({ location: locationRef, data: ref("PtyInfo") }, ["data"])),
          "404": notFound,
        },
      },
      put: {
        tags: ["Sessions"],
        operationId: "updatePty",
        summary: "Update a PTY session title or viewport size",
        parameters: [locationParam],
        requestBody: jsonBody(ref("PtyUpdateRequest"), false),
        responses: {
          "200": ok("Updated PTY session.", object({ location: locationRef, data: ref("PtyInfo") }, ["data"])),
          "400": err("Invalid request."),
          "404": notFound,
        },
      },
      delete: {
        tags: ["Sessions"],
        operationId: "removePty",
        summary: "Terminate and remove one PTY session",
        parameters: [locationParam],
        responses: { "204": { description: "Removed." }, "404": notFound },
      },
    },
    "/api/pty/{ptyID}/connect-token": {
      parameters: [{ name: "ptyID", in: "path", required: true, schema: { type: "string" } }],
      post: {
        tags: ["Sessions"],
        operationId: "createPtyConnectToken",
        summary: "Create a short-lived single-use ticket for opening a PTY WebSocket",
        parameters: [
          locationParam,
          { name: "x-opencode-ticket", in: "header", required: false, schema: { type: "string" } },
        ],
        responses: {
          "200": ok(
            "PTY connect ticket.",
            object(
              {
                location: locationRef,
                data: object({ ticket: { type: "string" }, expires_in: { type: "integer", minimum: 1 } }, [
                  "ticket",
                  "expires_in",
                ]),
              },
              ["data"],
            ),
          ),
          "403": err("Invalid ticket request."),
          "404": notFound,
        },
      },
    },
    "/api/pty/{ptyID}/connect": {
      parameters: [{ name: "ptyID", in: "path", required: true, schema: { type: "string" } }],
      get: {
        tags: ["Sessions"],
        operationId: "connectPty",
        summary: "Establish a WebSocket streaming PTY output and accepting terminal input",
        description:
          "WebSocket upgrade. Authenticate with the normal credentials on the upgrade request or a single-use ticket query from createPtyConnectToken. Outbound text frames carry raw terminal output; a binary frame starting with 0x00 carries {cursor} after replay. Inbound text/binary frames are written to the PTY.",
        "x-websocket": true,
        parameters: [
          locationParam,
          { name: "cursor", in: "query", required: false, schema: { type: "string" }, description: "Output offset to replay from. Use -1 to start at the current end." },
          { name: "ticket", in: "query", required: false, schema: { type: "string" }, description: "Single-use ticket from createPtyConnectToken." },
        ],
        responses: {
          "200": ok("WebSocket upgrade.", { type: "boolean" }),
          "401": unauthorized,
          "403": err("Invalid ticket."),
          "404": notFound,
        },
      },
    },
    "/api/shell": {
      get: {
        tags: ["Sessions"],
        operationId: "listShells",
        summary: "List running shell commands for the location",
        parameters: [locationParam],
        responses: {
          "200": ok(
            "Running shells.",
            object({ location: locationRef, data: { type: "array", items: ref("ShellInfo") } }, ["data"]),
          ),
        },
      },
      post: {
        tags: ["Sessions"],
        operationId: "createShell",
        summary: "Run one non-interactive shell command",
        parameters: [locationParam],
        requestBody: jsonBody(
          object(
            {
              command: { type: "string" },
              cwd: { type: "string" },
              timeout: { type: "integer", minimum: 0 },
              metadata: { type: "object", additionalProperties: true },
            },
            ["command"],
          ),
        ),
        responses: {
          "200": ok("Started shell.", object({ location: locationRef, data: ref("ShellInfo") }, ["data"])),
          "400": err("Invalid request."),
        },
      },
    },
    "/api/shell/{id}": {
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      get: {
        tags: ["Sessions"],
        operationId: "getShell",
        summary: "Get one shell command including its status",
        parameters: [locationParam],
        responses: {
          "200": ok("Shell info.", object({ location: locationRef, data: ref("ShellInfo") }, ["data"])),
          "404": notFound,
        },
      },
      delete: {
        tags: ["Sessions"],
        operationId: "removeShell",
        summary: "Terminate and remove a shell command",
        parameters: [locationParam],
        responses: { "204": { description: "Removed." } },
      },
    },
    "/api/shell/{id}/output": {
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      get: {
        tags: ["Sessions"],
        operationId: "getShellOutput",
        summary: "Page through captured combined shell output",
        parameters: [
          locationParam,
          { name: "cursor", in: "query", schema: { type: "number" } },
          { name: "limit", in: "query", schema: { type: "number" } },
        ],
        responses: {
          "200": ok("Output page.", object({ location: locationRef, data: ref("ShellOutput") }, ["data"])),
          "404": notFound,
        },
      },
    },
    "/api/vcs": {
      get: {
        tags: ["VCS"],
        operationId: "getVcsInfo",
        summary: "Read git branch metadata for the active project",
        parameters: [locationParam],
        responses: { "200": ok("Location-scoped VCS info.", ref("LocatedVcsInfo")) },
      },
    },
    "/api/vcs/status": {
      get: {
        tags: ["VCS"],
        operationId: "getVcsStatus",
        summary: "List working-tree changes",
        parameters: [locationParam],
        responses: { "200": ok("Location-scoped VCS status.", ref("LocatedVcsStatus")) },
      },
    },
    "/api/vcs/diff": {
      get: {
        tags: ["VCS"],
        operationId: "getVcsDiff",
        summary: "Return real per-file diffs from git",
        parameters: [
          locationParam,
          { name: "mode", in: "query", schema: { type: "string", enum: ["working", "branch", "committed"] } },
          { name: "base", in: "query", schema: { type: "string" } },
          { name: "context", in: "query", schema: { type: "integer", minimum: 0 } },
          { name: "untracked", in: "query", schema: { type: "string", enum: ["files", "folders"] } },
        ],
        responses: { "200": ok("Location-scoped diff.", ref("LocatedFileDiffList")), "400": err("Invalid query.") },
      },
    },
    "/api/vcs/branch": {
      get: {
        tags: ["VCS"],
        operationId: "listVcsBranches",
        summary: "List local and remote branches",
        parameters: [locationParam, { name: "search", in: "query", schema: { type: "string" } }],
        responses: { "200": ok("Branch names.", object({ location: locationRef, data: stringArray }, ["data"])) },
      },
    },
    "/api/fs/list": {
      get: {
        tags: ["Filesystem"],
        operationId: "listFiles",
        summary: "List a directory inside the active project root",
        parameters: [locationParam, { name: "path", in: "query", schema: { type: "string" } }],
        responses: { "200": ok("Directory entries.", ref("LocatedFsEntries")), "403": err("Path escapes project root."), "404": notFound },
      },
    },
    "/api/fs/find": {
      get: {
        tags: ["Filesystem"],
        operationId: "findFiles",
        summary: "Find files inside the active project root",
        parameters: [
          locationParam,
          { name: "query", in: "query", schema: { type: "string" } },
          { name: "type", in: "query", schema: { type: "string", enum: ["file", "directory"] } },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1 } },
        ],
        responses: { "200": ok("Matching entries.", ref("LocatedFsEntries")) },
      },
    },
    "/api/fs/read/{path}": {
      get: {
        tags: ["Filesystem"],
        operationId: "readFile",
        summary: "Read a file inside the active project root (supports a single byte Range)",
        parameters: [locationParam, { name: "path", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "Raw file bytes." },
          "206": { description: "Partial content." },
          "403": err("Path escapes project root."),
          "404": notFound,
        },
      },
    },
    "/api/experimental/fs/write": {
      post: {
        tags: ["Filesystem"],
        operationId: "writeExperimentalFs",
        summary: "Stream an attachment to the server's uploads directory",
        description:
          "Used by OpenCode Mobile for streamed attachment uploads. The absolute path goes in the query and must point inside <paths.tmp>/uploads/; the raw request body is application/octet-stream. Returns the stored path in data.path, which a prompt then names in metadata.attachments.",
        parameters: [
          { name: "path", in: "query", required: true, schema: { type: "string" } },
          locationParam,
        ],
        requestBody: {
          required: true,
          content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
        },
        responses: {
          "200": ok(
            "Stored upload.",
            object(
              {
                location: locationRef,
                data: object({ path: { type: "string" } }, ["path"]),
              },
              ["data"],
            ),
          ),
          "400": err("Missing or invalid path."),
          "403": err("Path escapes the uploads directory."),
          "413": err("Upload is too large."),
        },
      },
    },
    "/api/event": {
      get: {
        tags: ["Events"],
        operationId: "subscribeToEvents",
        summary: "Subscribe to server-wide v2 events over SSE",
        description:
          "The first event on every stream is server.connected. Delivery is volatile; clients re-read sessions, messages, permissions and diffs after reconnect.",
        parameters: [
          {
            name: "types",
            in: "query",
            required: false,
            style: "form",
            explode: true,
            schema: stringArray,
          },
        ],
        responses: {
          "200": {
            description: "Server-Sent Events stream.",
            content: { "text/event-stream": { schema: { type: "string" } } },
          },
          "401": unauthorized,
        },
      },
    },
  },
  components: {
    securitySchemes: {
      basicAuth: {
        type: "http",
        scheme: "basic",
        description:
          "Username is `opencode`. Password is the 30-day session token returned by `/auth/connect/{code}` (or a browser session cookie). Never the OpenCode inference API key.",
      },
    },
    parameters: {
      SessionID: { name: "sessionID", in: "path", required: true, schema: { type: "string" } },
      LocationDirectory: {
        name: "location[directory]",
        in: "query",
        required: false,
        schema: { type: "string" },
      },
    },
    responses: {
      Unauthorized: { description: "Missing or invalid credentials.", content: json(ref("Error")) },
      NotFound: { description: "Resource not found.", content: json(ref("Error")) },
      RateLimited: { description: "Rate limited.", content: json(ref("Error")) },
    },
    schemas: {
      Error: object({ name: { type: "string" }, message: { type: "string" }, data: { type: "object" } }),
      ServerInfo: object(
        {
          version: { type: "string" },
          pid: { type: "integer", minimum: 0 },
          hostname: { type: "string" },
          urls: stringArray,
          paths: object({ tmp: { type: "string" } }, ["tmp"]),
          capabilities: object({ persistentPty: { anyOf: [{ type: "boolean" }, { type: "null" }] } }),
        },
        ["version", "pid", "urls", "paths"],
      ),
      HealthInfo: object(
        {
          healthy: { type: "boolean" },
          version: { type: "string" },
          pid: { type: "integer", minimum: 0 },
          hostname: { type: "string" },
          urls: stringArray,
          paths: object({ tmp: { type: "string" } }, ["tmp"]),
        },
        ["healthy", "version", "pid"],
      ),
      PairingCode: object({ code: { type: "string" }, expires_in: { type: "integer" } }, ["code", "expires_in"]),
      PairingSession: object({ token: { type: "string" } }, ["token"]),
      LocationRef: locationRef,
      LocationInfo: object({
        directory: { type: "string" },
        project: object({ id: { type: "string" }, directory: { type: "string" }, canonical: { type: "string" } }),
      }),
      Project: object(
        {
          id: { type: "string" },
          canonical: { type: "string" },
          name: { type: "string" },
          vcs: { type: "string" },
          icon: object({ url: { type: "string" }, override: { type: "string" }, color: { type: "string" } }),
          commands: object({ start: { type: "string" } }),
          time: { type: "object", additionalProperties: true },
          sandboxes: stringArray,
        },
        ["id", "canonical"],
      ),
      ProjectUpdateRequest: object({
        canonical: { type: "string" },
        name: { type: "string" },
        icon: object({ url: { type: "string" }, override: { type: "string" }, color: { type: "string" } }),
        commands: object({ start: { type: "string" } }),
      }),
      Tokens: object({
        input: { type: "number" },
        output: { type: "number" },
        reasoning: { type: "number" },
        cache: object({ read: { type: "number" }, write: { type: "number" } }),
      }),
      SessionInfo: sessionInfo,
      SessionRevert: object({ messageID: { type: "string" }, partID: { type: "string" } }, ["messageID"]),
      SessionGenerateResponse: object(
        {
          data: object(
            {
              text: { type: "string" },
              tokens: ref("Tokens"),
              cost: { type: "number" },
            },
            ["text", "tokens", "cost"],
          ),
        },
        ["data"],
      ),
      SessionEnvelope: object({ data: ref("SessionInfo") }, ["data"]),
      SessionPage: object(
        {
          data: { type: "array", items: ref("SessionInfo") },
          cursor: object({ previous: { type: "string" }, next: { type: "string" } }),
        },
        ["data", "cursor"],
      ),
      CreateSessionRequest: object({
        id: { type: "string" },
        parentID: { type: "string" },
        title: { type: "string" },
        agent: { type: "string" },
        model: modelRef,
        location: locationRef,
        metadata: { type: "object", additionalProperties: true },
        permissions: { type: "array", items: { type: "object" } },
      }),
      UpdateSessionRequest: object({
        title: { type: "string" },
        archived: {
          type: "boolean",
          description: "Archive the session with true or restore it with false. Repeating the current state is a no-op.",
        },
        metadata: { type: "object", additionalProperties: true },
      }),
      ModelRef: modelRef,
      PromptRequest: object(
        {
          id: { type: "string" },
          text: { type: "string" },
          files: { type: "array", items: { type: "object", additionalProperties: true } },
          agents: { type: "array", items: { type: "object", additionalProperties: true } },
          skills: { type: "array", items: { type: "object", additionalProperties: true } },
          metadata: { type: "object", additionalProperties: true },
          delivery: { type: "string", enum: ["steer", "queue"] },
          resume: { type: "boolean", const: true },
        },
        ["text"],
      ),
      InboxUserEnvelope: object({ data: ref("InboxItem") }, ["data"]),
      InboxItem: object({
        id: { type: "string" },
        sessionID: { type: "string" },
        time: object({ created: { type: "integer", format: "int64" } }),
        type: { type: "string", const: "user" },
        delivery: { type: "string", enum: ["steer", "queue"] },
        payload: object({ text: { type: "string" } }),
      }),
      InboxListEnvelope: object({ data: { type: "array", items: ref("InboxItem") } }, ["data"]),
      CompactionInboxItem: object({
        id: { type: "string" },
        sessionID: { type: "string" },
        time: object({ created: { type: "integer", format: "int64" } }),
        type: { type: "string", const: "compaction" },
        delivery: { type: "string", enum: ["steer", "queue"] },
        payload: { type: "object", additionalProperties: true },
      }),
      CompactionInboxEnvelope: object({ data: ref("CompactionInboxItem") }, ["data"]),
      SyntheticInboxItem: object({
        id: { type: "string" },
        sessionID: { type: "string" },
        time: object({ created: { type: "integer", format: "int64" } }),
        type: { type: "string", const: "synthetic" },
        delivery: { type: "string", enum: ["steer", "queue"] },
        payload: object({
          text: { type: "string" },
          description: { type: "string" },
          metadata: { type: "object", additionalProperties: true },
        }, ["text"]),
      }),
      SavedPermission: object(
        {
          id: { type: "string" },
          projectID: { type: "string" },
          action: { type: "string" },
          resource: { type: "string" },
          time: object({
            created: { type: "integer", format: "int64" },
            updated: { type: "integer", format: "int64" },
          }),
        },
        ["id", "projectID", "action", "resource", "time"],
      ),
      InstructionEntry: object({ key: { type: "string" }, value: {} }, ["key", "value"]),
      WorktreeDirectory: object(
        {
          directory: { type: "string" },
          strategy: { type: "string" },
        },
        ["directory"],
      ),
      WorktreeInfo: object({ directory: { type: "string" } }, ["directory"]),
      WorktreeCreateRequest: object(
        {
          projectID: { type: "string" },
          from: { type: "string" },
          branch: { type: "string" },
          directory: { type: "string" },
          name: { type: "string" },
        },
        ["projectID"],
      ),
      WorktreeRemoveRequest: object(
        {
          projectID: { type: "string" },
          directory: { type: "string" },
          force: { type: "boolean" },
        },
        ["projectID", "directory", "force"],
      ),
      WorktreeRefreshRequest: object({ projectID: { type: "string" } }, ["projectID"]),
      MoveSessionRequest: object(
        {
          directory: { type: "string" },
          delivery: { type: "string", enum: ["steer", "queue"] },
        },
        ["directory"],
      ),
      PtyInfo: object(
        {
          id: { type: "string" },
          title: { type: "string" },
          command: { type: "string" },
          args: stringArray,
          cwd: { type: "string" },
          status: { type: "string", enum: ["running", "exited"] },
          pid: { type: "integer", minimum: 0 },
          exitCode: { type: "integer", minimum: 0 },
        },
        ["id", "title", "command", "args", "cwd", "status", "pid"],
      ),
      PtyCreateRequest: object({
        command: { type: "string" },
        args: stringArray,
        cwd: { type: "string" },
        title: { type: "string" },
        env: { type: "object", additionalProperties: { type: "string" } },
      }),
      PtyUpdateRequest: object({
        title: { type: "string" },
        size: object({ rows: { type: "integer", minimum: 1 }, cols: { type: "integer", minimum: 1 } }, ["rows", "cols"]),
      }),
      PtyConnectToken: object(
        {
          ticket: { type: "string" },
          expires_in: { type: "integer", minimum: 1 },
        },
        ["ticket", "expires_in"],
      ),
      PersistentPtyInfo: object(
        {
          id: { type: "string" },
          title: { type: "string" },
          command: { type: "string" },
          args: stringArray,
          cwd: { type: "string" },
          status: { type: "string", enum: ["running", "exited"] },
          pid: { type: "integer", minimum: 0 },
          exitCode: { type: "integer", minimum: 0 },
          sessionID: { type: "string" },
          userTitle: { anyOf: [{ type: "string" }, { type: "null" }] },
          foregroundProcess: { anyOf: [{ type: "string" }, { type: "null" }] },
          size: object(
            { cols: { type: "integer", minimum: 1 }, rows: { type: "integer", minimum: 1 } },
            ["cols", "rows"],
          ),
          output: object(
            { head: { type: "integer", minimum: 0 }, tail: { type: "integer", minimum: 0 } },
            ["head", "tail"],
          ),
        },
        [
          "id",
          "title",
          "command",
          "args",
          "cwd",
          "status",
          "pid",
          "sessionID",
          "userTitle",
          "foregroundProcess",
          "size",
          "output",
        ],
      ),
      PersistentPtyCreateRequest: object(
        {
          command: { type: "string" },
          args: stringArray,
          cwd: { type: "string" },
          title: { type: "string" },
          env: { type: "object", additionalProperties: { type: "string" } },
          size: object(
            { cols: { type: "integer", minimum: 1 }, rows: { type: "integer", minimum: 1 } },
            ["cols", "rows"],
          ),
        },
        ["args", "title", "env"],
      ),
      PersistentPtyUpdateRequest: object({
        attachmentID: { type: "string" },
        size: object(
          { cols: { type: "integer", minimum: 1 }, rows: { type: "integer", minimum: 1 } },
          ["cols", "rows"],
        ),
        title: { anyOf: [{ type: "string" }, { type: "null" }] },
      }),
      PersistentPtyReadResult: object(
        {
          ptyID: { type: "string" },
          title: { type: "string" },
          cwd: { type: "string" },
          foregroundProcess: { anyOf: [{ type: "string" }, { type: "null" }] },
          screen: object(
            {
              text: { type: "string" },
              cols: { type: "integer", minimum: 1 },
              rows: { type: "integer", minimum: 1 },
              cursor: object(
                { x: { type: "integer", minimum: 0 }, y: { type: "integer", minimum: 0 } },
                ["x", "y"],
              ),
            },
            ["text", "cols", "rows", "cursor"],
          ),
        },
        ["ptyID", "title", "cwd", "foregroundProcess", "screen"],
      ),
      PersistentPtySnapshot: object(
        {
          info: ref("PersistentPtyInfo"),
          text: { type: "string" },
          checkpoint: { type: "string", format: "byte", contentEncoding: "base64" },
          cursor: object({ x: { type: "integer", minimum: 0 }, y: { type: "integer", minimum: 0 } }, ["x", "y"]),
        },
        ["info", "text", "checkpoint", "cursor"],
      ),
      ShellInfo: object(
        {
          id: { type: "string" },
          status: { type: "string", enum: ["running", "exited", "timeout", "killed"] },
          command: { type: "string" },
          cwd: { type: "string" },
          shell: { type: "string" },
          file: { type: "string" },
          pid: { type: "integer" },
          exit: { type: "number" },
          metadata: { type: "object", additionalProperties: true },
          time: object(
            {
              started: { type: "number" },
              completed: { type: "number" },
            },
            ["started"],
          ),
        },
        ["id", "status", "command", "cwd", "shell", "file", "metadata", "time"],
      ),
      ShellOutput: object(
        {
          output: { type: "string" },
          cursor: { type: "integer" },
          size: { type: "integer" },
          truncated: { type: "boolean" },
        },
        ["output", "cursor", "size", "truncated"],
      ),
      ArtifactInfo: object(
        {
          id: { type: "string" },
          provider: { type: "string" },
          sessionID: { type: "string" },
          title: { type: "string" },
          entry: { type: "string" },
          url: { type: "string" },
          visibility: { type: "string", enum: ["local", "private", "public"] },
          time: object(
            {
              created: { type: "number" },
              updated: { type: "number" },
            },
            ["created", "updated"],
          ),
        },
        ["id", "provider", "title", "entry", "url", "time"],
      ),
      MessagePage: object(
        {
          data: { type: "array", items: message },
          cursor: object({ previous: { type: "string" }, next: { type: "string" } }),
        },
        ["data", "cursor"],
      ),
      MessageEnvelope: object({ data: message }, ["data"]),
      PermissionRequest: permission,
      ProviderInfo: object({ id: { type: "string" }, name: { type: "string" }, disabled: { type: "boolean" } }),
      LocatedProvider: object({ location: locationRef, data: ref("ProviderInfo") }, ["data"]),
      IntegrationInfo: object(
        {
          id: { type: "string" },
          name: { type: "string" },
          methods: { type: "array", items: { type: "object", additionalProperties: true } },
          connections: {
            type: "array",
            items: object({
              type: { type: "string", enum: ["credential", "env"] },
              id: { type: "string" },
              label: { type: "string" },
              name: { type: "string" },
              method: { type: "string", enum: ["key", "oauth", "external"] },
            }),
          },
        },
        ["id", "name", "methods", "connections"],
      ),
      LocatedIntegrationList: object(
        { location: locationRef, data: { type: "array", items: ref("IntegrationInfo") } },
        ["data"],
      ),
      LocatedIntegration: object({ location: locationRef, data: ref("IntegrationInfo") }, ["data"]),
      CredentialEntry: object(
        {
          id: { type: "string" },
          integrationID: { type: "string" },
          label: { type: "string" },
          active: { type: "boolean" },
          value: object({
            type: { type: "string", const: "external" },
            methodID: { type: "string" },
            metadata: { type: "object", additionalProperties: true },
          }),
        },
        ["id", "integrationID", "label", "active", "value"],
      ),
      CredentialList: object({ data: { type: "array", items: ref("CredentialEntry") } }, ["data"]),
      ModelInfo: object(
        {
          id: { type: "string" },
          modelID: { type: "string" },
          providerID: { type: "string" },
          name: { type: "string" },
          capabilities: { type: "object", additionalProperties: true },
          variants: { type: "array", items: { type: "object" } },
          cost: { type: "array", items: { type: "object" } },
          limit: { type: "object", additionalProperties: true },
        },
        ["id", "providerID", "name"],
      ),
      AgentInfo: object(
        {
          id: { type: "string" },
          name: { type: "string" },
          description: { type: "string" },
          mode: { type: "string" },
          hidden: { type: "boolean" },
          model: modelRef,
          permissions: {
            type: "array",
            items: object(
              {
                action: { type: "string" },
                resource: { type: "string" },
                effect: { type: "string", enum: ["allow", "deny", "ask"] },
              },
              ["action", "resource", "effect"],
            ),
          },
        },
        ["id", "name"],
      ),
      CommandInfo: object({ name: { type: "string" }, description: { type: "string" }, source: { type: "string" } }, ["name"]),
      McpResource: object(
        {
          server: { type: "string" },
          name: { type: "string" },
          uri: { type: "string" },
          description: { type: "string" },
          mimeType: { type: "string" },
        },
        ["server", "name", "uri"],
      ),
      McpResourceTemplate: object(
        {
          server: { type: "string" },
          name: { type: "string" },
          uriTemplate: { type: "string" },
          description: { type: "string" },
          mimeType: { type: "string" },
        },
        ["server", "name", "uriTemplate"],
      ),
      McpServer: object(
        {
          name: { type: "string" },
          status: object({ status: { type: "string", enum: ["connected", "pending", "disabled", "failed", "needs_auth"] } }, ["status"]),
        },
        ["name", "status"],
      ),
      SkillInfo: object(
        {
          id: { type: "string" },
          name: { type: "string" },
          description: { type: "string" },
          autoinvoke: { type: "boolean" },
          path: { type: "string" },
          content: { type: "string" },
        },
        ["id", "name", "path", "content"],
      ),
      FormOption: object(
        {
          value: { type: "string" },
          label: { type: "string" },
          description: { type: "string" },
        },
        ["value", "label"],
      ),
      FormField: object(
        {
          key: { type: "string" },
          type: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          required: { type: "boolean" },
          custom: { type: "boolean" },
          options: { type: "array", items: ref("FormOption") },
        },
        ["key", "type"],
      ),
      FormInfo: object(
        {
          id: { type: "string" },
          sessionID: { type: "string" },
          title: { type: "string" },
          metadata: { type: "object", additionalProperties: true },
          fields: { type: "array", items: ref("FormField") },
        },
        ["id", "sessionID", "title", "fields"],
      ),
      FormState: {
        anyOf: [
          object({ status: { type: "string", enum: ["pending"] } }, ["status"]),
          object(
            {
              status: { type: "string", enum: ["answered"] },
              answer: { type: "object", additionalProperties: true },
            },
            ["status", "answer"],
          ),
          object(
            {
              status: { type: "string", enum: ["cancelled"] },
              message: { type: "string" },
            },
            ["status"],
          ),
        ],
      },
      FormDetail: {
        allOf: [
          ref("FormInfo"),
          object({ state: ref("FormState") }, ["state"]),
        ],
      },
      FormReply: object({ answer: { type: "object", additionalProperties: true } }, ["answer"]),
      FormCreate: object(
        {
          id: { type: "string" },
          title: { type: "string" },
          metadata: { type: "object", additionalProperties: true },
          fields: { type: "array", items: ref("FormField") },
        },
        ["title", "fields"],
      ),
      LocatedFormList: object(
        { location: locationRef, data: { type: "array", items: ref("FormInfo") } },
        ["location", "data"],
      ),
      PushLevel: { type: "string", enum: ["all", "attention", "none"] },
      PushBell: object(
        { level: ref("PushLevel"), until: { type: "integer" } },
        ["level"],
      ),
      PushSettings: object(
        { paused: { type: "boolean" }, until: { type: "integer" } },
        ["paused"],
      ),
      PushDeviceSettings: object({ default: ref("PushLevel") }, ["default"]),
      PushDevice: object(
        {
          id: { type: "string" },
          name: { type: "string" },
          platform: { type: "string", enum: ["ios", "android"] },
          expiresAt: { type: "integer" },
          settings: ref("PushDeviceSettings"),
          paused: { type: "boolean" },
          sessions: { type: "object", additionalProperties: ref("PushBell") },
          time: object({ created: { type: "integer" }, updated: { type: "integer" } }, ["created", "updated"]),
        },
        ["id", "name", "platform", "expiresAt", "settings", "paused", "sessions", "time"],
      ),
      PushInfo: object(
        {
          settings: ref("PushSettings"),
          devices: { type: "array", items: ref("PushDevice") },
          sessions: { type: "object", additionalProperties: ref("PushBell") },
        },
        ["settings", "devices", "sessions"],
      ),
      PushRegister: object(
        {
          callbackURL: { type: "string" },
          expiresAt: { type: "integer" },
          publicKey: { type: "string" },
          platform: { type: "string", enum: ["ios", "android"] },
          name: { type: "string" },
          settings: ref("PushDeviceSettings"),
        },
        ["callbackURL", "expiresAt", "publicKey", "platform", "name"],
      ),
      PushRegistered: object({ publicKey: { type: "string" } }, ["publicKey"]),
      PushDevicePatch: object({
        paused: { type: "boolean" },
        settings: ref("PushDeviceSettings"),
      }),
      PluginID: { type: "string" },
      PluginSource: {
        anyOf: [
          {
            type: "object",
            properties: { type: { type: "string", enum: ["builtin"] } },
            required: ["type"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: {
              type: { type: "string", enum: ["package"] },
              target: { type: "string" },
              version: { type: "string" },
              outdated: { type: "boolean", enum: [true] },
              updating: { type: "boolean", enum: [true] },
            },
            required: ["type", "target"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: {
              type: { type: "string", enum: ["local"] },
              path: { type: "string" },
            },
            required: ["type", "path"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: { type: { type: "string", enum: ["sdk"] } },
            required: ["type"],
            additionalProperties: false,
          },
        ],
      },
      PluginFeatures: {
        type: "object",
        properties: {
          server: { type: "boolean", enum: [true] },
          tui: { type: "boolean", enum: [true] },
          rpc: { type: "boolean", enum: [true] },
          gui: { type: "boolean", enum: [true] },
        },
        additionalProperties: false,
      },
      PluginState: {
        anyOf: [
          {
            type: "object",
            properties: { status: { type: "string", enum: ["active"] } },
            required: ["status"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: {
              status: { type: "string", enum: ["failed"] },
              error: { type: "string" },
              ref: { type: "string" },
            },
            required: ["status", "error"],
            additionalProperties: false,
          },
        ],
      },
      PluginInfo: {
        type: "object",
        properties: {
          id: ref("PluginID"),
          source: ref("PluginSource"),
          features: ref("PluginFeatures"),
          state: ref("PluginState"),
        },
        required: ["source", "features", "state"],
        additionalProperties: false,
      },
      LocatedPluginList: {
        type: "object",
        properties: {
          location: locationRef,
          data: { type: "array", items: ref("PluginInfo") },
        },
        required: ["location", "data"],
        additionalProperties: false,
      },
      VcsInfo: object({
        provider: { type: "string" },
        branch: object({ current: { type: "string" }, default: { type: "string" } }),
      }),
      VcsFileStatus: object(
        {
          file: { type: "string" },
          additions: { type: "integer" },
          deletions: { type: "integer" },
          status: { type: "string", enum: ["added", "deleted", "modified"] },
        },
        ["file", "additions", "deletions", "status"],
      ),
      FileDiff: object(
        {
          file: { type: "string" },
          patch: { type: "string" },
          additions: { type: "integer" },
          deletions: { type: "integer" },
          status: { type: "string", enum: ["added", "deleted", "modified"] },
        },
        ["file", "patch", "additions", "deletions", "status"],
      ),
      FsEntry: object({ path: { type: "string" }, type: { type: "string", enum: ["file", "directory"] } }, ["path", "type"]),
      LocatedProviderList: object(
        { location: locationRef, data: { type: "array", items: ref("ProviderInfo") } },
        ["data"],
      ),
      LocatedModelList: object({ location: locationRef, data: { type: "array", items: ref("ModelInfo") } }, ["data"]),
      LocatedModel: object(
        { location: locationRef, data: { anyOf: [ref("ModelInfo"), { type: "null" }] } },
        ["data"],
      ),
      LocatedAgentList: object({ location: locationRef, data: { type: "array", items: ref("AgentInfo") } }, ["data"]),
      LocatedCommandList: object({ location: locationRef, data: { type: "array", items: ref("CommandInfo") } }, ["data"]),
      LocatedVcsInfo: object({ location: locationRef, data: ref("VcsInfo") }, ["data"]),
      LocatedVcsStatus: object(
        { location: locationRef, data: { type: "array", items: ref("VcsFileStatus") } },
        ["data"],
      ),
      LocatedFileDiffList: object(
        { location: locationRef, data: { type: "array", items: ref("FileDiff") } },
        ["data"],
      ),
      LocatedFsEntries: object(
        { location: locationRef, data: { type: "array", items: ref("FsEntry") } },
        ["data"],
      ),
      ActiveSessions: object(
        {
          data: {
            type: "object",
            additionalProperties: object({ type: { type: "string", const: "running" } }, ["type"]),
          },
        },
        ["data"],
      ),
      InterruptResult: object({ interrupted: { type: "boolean" } }, ["interrupted"]),
    },
  },
} as const;

export function openApiJson(): string {
  return JSON.stringify(OPENAPI_DOCUMENT);
}
