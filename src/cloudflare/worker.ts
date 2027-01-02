/**
 * The MindooDB Worker: routes every request of the MindooDB HTTP API to the
 * Durable Object that serves it.
 *
 * - `/system/*` (including `/system/peer/*` and `/system/cluster/*`) and
 *   discovery → the server object (config, tenants, key bag, peer replication)
 * - `/:tenantId/auth/*`, `/:tenantId/timestamps/*`, the event stream → the
 *   tenant's `directory` object
 * - `/:tenantId/sync/:kind/:op` → the object of the database named by `dbId`
 *   (query string for GET, JSON body, or the binary message header; the rest
 *   of a binary upload is passed on unread)
 *
 * Paths, status codes and bodies match the Node server. The cron trigger
 * drives peer replication (`scheduled`).
 */

import { validateIdentifier, validateTenantIdFormat, ValidationError } from "../server/validation";
import {
  clientAddressKey,
  corsPreflight,
  decorateResponse,
  INTERNAL_HEADER,
  INTERNAL_ORIGIN,
  isPublicBodyRoute,
  jsonResponse,
  matchRoute,
  parseCorsOrigins,
  readLimitedBody,
  type MatchedRoute,
} from "./http";
import {
  createHostSettings,
  databaseObject,
  internalHeaders,
  OBJECT_HEADER,
  rateLimited,
  serverObject,
} from "./host";
import { MAX_PUBLIC_BODY_BYTES } from "../server/http/MindooDBServerCore";
import type { ExecutionContext, MindooCloudflareEnv } from "./types";
import { contentLength, isBinaryEntriesRequest, peekUploadDbId } from "./entryStreams";

const DIRECTORY_DB_ID = "directory";
const JOIN_REQUESTS_DB_ID = "joinrequests";

/** Copy of the request for an object, with internal headers set and client-supplied ones dropped. */
function forward(
  request: Request,
  url: URL,
  body: Uint8Array | ReadableStream<Uint8Array> | null,
  headers: Record<string, string>,
): Request {
  const forwarded = new Headers();
  request.headers.forEach((value, name) => {
    if (!name.toLowerCase().startsWith("x-mindoodb-")) forwarded.set(name, value);
  });
  for (const [name, value] of Object.entries(headers)) forwarded.set(name, value);
  return new Request(`${INTERNAL_ORIGIN}${url.pathname}${url.search}`, {
    method: request.method,
    headers: forwarded,
    body: body && request.method !== "GET" && request.method !== "HEAD" ? (body as unknown as BodyInit) : undefined,
  });
}

/** The database a sync request is for, from wherever the client put `dbId`. */
function syncDbId(request: Request, url: URL, body: Uint8Array | null, name: string): unknown {
  if (request.method === "GET") {
    const dbId = url.searchParams.get("dbId");
    return name === "events" ? dbId || DIRECTORY_DB_ID : dbId;
  }
  if (!body) return undefined;
  try {
    return (JSON.parse(new TextDecoder().decode(body)) as { dbId?: unknown })?.dbId;
  } catch {
    return undefined;
  }
}

async function handle(
  request: Request,
  env: MindooCloudflareEnv,
  route: MatchedRoute,
  url: URL,
  clientIp: string,
): Promise<Response> {
  const internal = { [INTERNAL_HEADER.clientIp]: clientIp };
  const readBody = () => {
    const limit = createHostSettings(env).jsonBodyLimitBytes;
    return readLimitedBody(
      request,
      isPublicBodyRoute(route) ? Math.min(MAX_PUBLIC_BODY_BYTES, limit ?? MAX_PUBLIC_BODY_BYTES) : limit,
    );
  };
  switch (route.kind) {
    case "health":
      return jsonResponse(200, { status: "ok", timestamp: Date.now() });

    case "notFound":
      return jsonResponse(404, { error: "Not found" });

    case "unsupported":
      return jsonResponse(501, { error: `${route.feature} is not available on this server` });

    case "serverInfo":
    case "clusterMirrors":
    case "publicInfosFingerprints":
      return serverObject(env).fetch(forward(request, url, null, internal));

    case "device": {
      // Discovery scans every tenant's directory; budget per address as on Node.
      const limited = await rateLimited(
        env.MINDOODB_RATE_LIMIT_DEVICE,
        `device:${clientAddressKey(clientIp)}`,
        "Too many device discovery requests, please try again later",
      );
      if (limited) return limited;
      const body = await readBody();
      if (body instanceof Response) return body;
      return serverObject(env).fetch(forward(request, url, body, internal));
    }

    case "peer":
    case "system": {
      // Peer routes are server-to-server traffic with their own budget, as on
      // Node: the admin budget would throttle replication to a crawl.
      const limited = route.kind === "peer"
        ? await rateLimited(
            env.MINDOODB_RATE_LIMIT_PEER,
            `peer:${clientAddressKey(clientIp)}`,
            "Too many peer requests, please try again later",
          )
        : await rateLimited(
            env.MINDOODB_RATE_LIMIT_SYSTEM,
            `system:${clientAddressKey(clientIp)}`,
            "Too many system requests, please try again later",
          );
      if (limited) return limited;
      const body = await readBody();
      if (body instanceof Response) return body;
      return serverObject(env).fetch(forward(request, url, body, internal));
    }
  }

  // Everything below is tenant-scoped.
  const tenantId = route.tenantId.toLowerCase();
  try {
    validateTenantIdFormat(tenantId);
  } catch {
    return jsonResponse(400, { error: "Invalid tenant ID format" });
  }
  // Uploads pass through as a stream: many at once would not fit into memory.
  // The database object stops one that grows beyond the limit on the way.
  const isUpload = route.kind === "sync" && route.name === "putEntriesBinary" && isBinaryEntriesRequest(request);
  let body: Uint8Array | ReadableStream<Uint8Array> | null;
  let uploadDbId: unknown;
  if (isUpload && request.body) {
    const length = contentLength(request);
    const limit = createHostSettings(env).jsonBodyLimitBytes;
    if (length !== null && limit !== null && length > limit) {
      return jsonResponse(413, { error: "Request body too large" });
    }
    ({ dbId: uploadDbId, body } = await peekUploadDbId(request.body, length));
  } else {
    const read = await readBody();
    if (read instanceof Response) return read;
    body = read;
  }
  const toObject = (dbId: string, extra: Record<string, string> = {}) =>
    databaseObject(env, tenantId, dbId).fetch(
      forward(request, url, body, {
        ...internal,
        ...extra,
        [OBJECT_HEADER.tenantId]: tenantId,
        [OBJECT_HEADER.dbId]: dbId,
      }),
    );

  if (route.kind === "joinRequest") {
    // Unauthenticated (the joining device has no grant yet), so budgeted per
    // address as on Node; waiting devices poll their status with a wider one.
    const limited = route.op === "status"
      ? await rateLimited(
          env.MINDOODB_RATE_LIMIT_INVITE_STATUS,
          `invite-status:${clientAddressKey(clientIp)}`,
          "Too many requests, please try again later",
        )
      : await rateLimited(
          env.MINDOODB_RATE_LIMIT_INVITE,
          `invite:${clientAddressKey(clientIp)}`,
          "Too many requests, please try again later",
        );
    if (limited) return limited;
    // The inbox writes to the tenant's `joinrequests` database and reads
    // invitations from its directory replica.
    return toObject(JOIN_REQUESTS_DB_ID);
  }

  if (route.kind !== "sync") {
    return toObject(DIRECTORY_DB_ID);
  }

  let dbId: string;
  try {
    dbId = validateIdentifier(
      isUpload ? uploadDbId : syncDbId(request, url, body as Uint8Array | null, route.name),
      "dbId",
    );
  } catch (error) {
    // The object reports a missing tenant first, as the Node server does.
    const message = error instanceof ValidationError ? error.message : "Invalid dbId";
    const probe = await toObject(DIRECTORY_DB_ID);
    return probe.status === 404 ? probe : jsonResponse(400, { error: message });
  }

  if (route.name !== "events") {
    return toObject(dbId);
  }
  // The read gate of an event stream runs in the database it names; the
  // stream itself lives in the tenant's directory object, where every
  // database of the tenant publishes its changes.
  if (dbId !== DIRECTORY_DB_ID) {
    const gateUrl = new URL(url);
    gateUrl.pathname = url.pathname.replace(/\/events\/?$/i, "/capabilities");
    const gate = await databaseObject(env, tenantId, dbId).fetch(
      forward(request, gateUrl, null, {
        ...internal,
        [OBJECT_HEADER.tenantId]: tenantId,
        [OBJECT_HEADER.dbId]: dbId,
      }),
    );
    if (!gate.ok) return gate;
    return toObject(DIRECTORY_DB_ID, { [INTERNAL_HEADER.eventsGatePassed]: "1" });
  }
  return toObject(DIRECTORY_DB_ID);
}

export default {
  async fetch(request: Request, env: MindooCloudflareEnv, _ctx: ExecutionContext): Promise<Response> {
    const origins = parseCorsOrigins(env.MINDOODB_CORS_ORIGIN);
    const preflight = corsPreflight(request, origins);
    if (preflight) return preflight;

    const url = new URL(request.url);
    const clientIp = request.headers.get("cf-connecting-ip") ?? "unknown";
    try {
      const limited = await rateLimited(
        env.MINDOODB_RATE_LIMIT_GLOBAL,
        `global:${clientAddressKey(clientIp)}`,
        "Too many requests, please try again later",
      );
      const response =
        limited ?? (await handle(request, env, matchRoute(request.method, url.pathname), url, clientIp));
      return decorateResponse(request, response, origins);
    } catch (error) {
      console.error("[MindooDB Worker] Unhandled error:", error);
      return decorateResponse(request, jsonResponse(500, { error: "Internal server error" }), origins);
    }
  },

  /**
   * Cron trigger (`triggers.crons` in wrangler.jsonc): one peer replication
   * pass. Replication runs only when `config.json` sets `cluster.autoSync`.
   */
  async scheduled(_controller: unknown, env: MindooCloudflareEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      serverObject(env)
        .fetch(`${INTERNAL_ORIGIN}/internal/cluster/tick`, { method: "POST", headers: internalHeaders() })
        .then(async (response) => {
          if (!response.ok) console.error(`[MindooDB Worker] Cluster tick failed: ${await response.text()}`);
        }),
    );
  },
};
