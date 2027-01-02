/**
 * Memory of the Cloudflare host while many devices upload or fetch photos at once.
 * An isolate has 128 MB; wrangler does not enforce that, so the test measures.
 * Opt-in like CloudflareWorker.test.ts. MINDOODB_CLOUDFLARE_UPLOADS sets the
 * number of photos (default 40), MINDOODB_CLOUDFLARE_LEVELS how many requests
 * are sent at once, one round after the other (e.g. "10,20"; default: all),
 * MINDOODB_CLOUDFLARE_DOWNLOADS the same for downloads (default 40).
 * MINDOODB_CLOUDFLARE_CHUNKS makes a download larger than 16 chunks: the local
 * network takes in a few MB for a slow client, which Cloudflare does not.
 */

import { execFileSync } from "child_process";
import http from "http";

import { IsolatedInMemoryStoreFactory } from "./_helpers/multiDevice";
import { findWrangler, startCloudflareWorker, type RunningWorker } from "./_helpers/cloudflareWorker";
import { decodeBinaryEntryMessage } from "../core/appendonlystores/network/binaryEntryFraming";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { StoreKind, type PrivateUserId } from "../core/types";

const enabled = process.env.MINDOODB_CLOUDFLARE_TESTS === "1" && findWrangler() !== null;
const describeWorker = enabled ? describe : describe.skip;

const PASSWORD = "cf-upload-pass";
const MB = 1024 * 1024;
const PHOTO_BYTES = 4 * MB;
/** How long a phone sends one photo. */
const UPLOAD_MS = 3000;
const UPLOADS = Number(process.env.MINDOODB_CLOUDFLARE_UPLOADS ?? 40);

/** Highest memory of the Worker's isolate (heap and array buffers), sampled through the inspector. */
async function watchMemory(port: number) {
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { webSocketDebuggerUrl: string }[];
  const socket = new WebSocket(targets[0].webSocketDebuggerUrl, {
    // Wrangler's inspector refuses connections without an origin it knows.
    headers: { Origin: `http://127.0.0.1:${port}` },
  } as unknown as string[]);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let id = 0;
  let peak = 0;
  let samples = 0;
  let last: Record<string, number> = {};
  const ask = () => socket.send(JSON.stringify({ id: ++id, method: "Runtime.getHeapUsage" }));
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    if (!message.result || message.result.usedSize === undefined) return;
    last = message.result;
    samples++;
    peak = Math.max(peak, (last.usedSize ?? 0) + (last.backingStorageSize ?? 0));
  };
  const timer = setInterval(ask, 10);
  return {
    read: () => ({ peakMB: Math.round(peak / MB), samples, last }),
    reset: () => void (peak = 0),
    stop: () => {
      clearInterval(timer);
      socket.close();
    },
  };
}

/**
 * Growth of the workerd process in MB until the returned function is called.
 * Answers on their way to a client are outside of what the inspector counts.
 */
function watchProcess(url: string): () => number {
  const pid = execFileSync("lsof", ["-nP", "-t", `-iTCP:${new URL(url).port}`, "-sTCP:LISTEN"], { encoding: "utf-8" }).trim();
  const read = () => Number(execFileSync("ps", ["-o", "rss=", "-p", pid], { encoding: "utf-8" })) / 1024;
  const before = read();
  let peak = before;
  const timer = setInterval(() => (peak = Math.max(peak, read())), 50);
  return () => {
    clearInterval(timer);
    return Math.round(peak - before);
  };
}

/** Send a request the way a phone does: in pieces, over `ms` milliseconds. */
function postSlowly(upload: Upload, ms: number): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      upload.url,
      { method: "POST", headers: { ...upload.headers, "content-length": upload.body.byteLength } },
      (response) => {
        const parts: Buffer[] = [];
        response.on("data", (part) => parts.push(part));
        response.on("end", () =>
          resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(parts).toString()) }),
        );
      },
    );
    request.on("error", reject);
    const pieces = 20;
    const size = Math.ceil(upload.body.byteLength / pieces);
    let sent = 0;
    const next = () => {
      const more = request.write(upload.body.subarray(sent, sent + size));
      sent += size;
      if (sent >= upload.body.byteLength) request.end();
      else if (more) setTimeout(next, ms / pieces);
      else request.once("drain", () => setTimeout(next, ms / pieces));
    };
    next();
  });
}

/** Fetch entries the way a phone does: taking the answer in over `ms` milliseconds. */
function readSlowly(url: string, token: string, ids: string[], ms: number, leaveAfterBytes = Infinity) {
  return new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
    const request = http.request(
      url,
      { method: "POST", agent: false, headers: { "content-type": "application/json", authorization: token } },
      (response) => {
        const parts: Buffer[] = [];
        let size = 0;
        const start = Date.now();
        response.on("data", (part: Buffer) => {
          parts.push(part);
          size += part.byteLength;
          if (size >= leaveAfterBytes) {
            request.destroy();
            resolve({ status: 0, body: Buffer.alloc(0) });
            return;
          }
          const ahead = (size / (ids.length * 256 * 1024)) * ms - (Date.now() - start);
          if (ahead > 0) {
            response.pause();
            setTimeout(() => response.resume(), ahead);
          }
        });
        response.on("end", () => resolve({ status: response.statusCode!, body: Buffer.concat(parts) }));
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end(JSON.stringify({ dbId: "photos", ids }));
  });
}

interface Upload {
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

describeWorker("photo uploads to the Cloudflare host", () => {
  jest.setTimeout(600_000);
  let worker: RunningWorker;
  let sysadmin: PrivateUserId;
  const crypto = new NodeCryptoAdapter();
  const factory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), crypto);

  beforeAll(async () => {
    const globals = globalThis as { __MINDOODB_PBKDF2_ITERATIONS?: number };
    globals.__MINDOODB_PBKDF2_ITERATIONS = 100_000;
    const serverIdentity = await factory.createUserId("CN=cf-upload-server", PASSWORD);
    delete globals.__MINDOODB_PBKDF2_ITERATIONS;
    sysadmin = await factory.createUserId("cn=sysadmin/o=cf-upload", PASSWORD);
    worker = await startCloudflareWorker({ serverIdentity, serverPassword: PASSWORD, systemAdmin: sysadmin });
  });
  afterAll(async () => worker?.stop());

  test(`${UPLOADS} photos at the same time, up and down, stay below the memory limit`, async () => {
    const admin = await factory.createUserId("cn=admin/o=cf-upload", PASSWORD);
    const user = await factory.createUserId("cn=user/o=cf-upload", PASSWORD);
    const { tenant } = await factory.createTenant({
      tenantId: "cf-upload",
      adminUser: admin,
      adminPassword: PASSWORD,
      appUser: user,
      userPassword: PASSWORD,
    });
    await tenant.publishToServer(worker.baseUrl, {
      systemAdminUser: sysadmin,
      systemAdminPassword: PASSWORD,
      adminUsername: admin.username,
    });
    const directory = await tenant.openDB("directory", { adminOnlyDb: true });
    await directory.pushChangesTo(await tenant.connectToServer(worker.baseUrl, "directory"), {
      networkAuthOverride: { user: admin, password: PASSWORD },
    });

    const photos = await tenant.openDB("photos");
    for (let i = 0; i < UPLOADS; i++) {
      const doc = await photos.createDocument();
      const bytes = new Uint8Array(PHOTO_BYTES);
      for (let at = 0; at < PHOTO_BYTES; at += 65536) globalThis.crypto.getRandomValues(bytes.subarray(at, at + 65536));
      await photos.changeDoc(doc, async (d) => {
        await d.addAttachment(bytes, `photo-${i}.jpg`, "image/jpeg");
      });
    }

    // Record the upload requests of the real client, then send them at once.
    const uploads: Upload[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      if (!/attachments\/putEntriesBinary/.test(String(input))) return realFetch(input, init);
      uploads.push({
        url: String(input),
        headers: init!.headers as Record<string, string>,
        body: new Uint8Array(init!.body as ArrayBuffer),
      });
      return new Response(JSON.stringify({ receipts: [], rejected: [] }), { status: 200 });
    }) as typeof fetch;
    try {
      const local = photos.getAttachmentStore();
      const remote = await tenant.connectToServer(worker.baseUrl, "photos", StoreKind.attachments);
      await remote.putEntries(await local.getEntries(await local.getAllIds()));
    } finally {
      globalThis.fetch = realFetch;
    }
    const mb = (n: number) => (n / MB).toFixed(1);
    console.log(`${uploads.length} requests, ${mb(uploads[0].body.length)} MB each`);

    // A refused upload gets its answer although the body is still arriving.
    const refused = await postSlowly(
      { ...uploads[0], headers: { ...uploads[0].headers, Authorization: "Bearer not.a.token" } },
      500,
    );
    expect([refused.status, refused.body.type]).toEqual([401, "INVALID_TOKEN"]);
    const nonsense = await postSlowly({ ...uploads[0], body: new Uint8Array(MB).fill(255) }, 500);
    expect(nonsense.status).toBe(400);

    const memory = await watchMemory(worker.inspectorPort);
    const levels = (process.env.MINDOODB_CLOUDFLARE_LEVELS ?? "").split(",").filter(Boolean).map(Number);
    const sizes = levels.length ? levels : [uploads.length];
    let peakMB = 0;
    let next = 0;
    for (const size of sizes) {
      const batch = uploads.slice(next, next + size);
      next += size;
      await new Promise((resolve) => setTimeout(resolve, 3000));
      memory.reset();
      const rss = watchProcess(await worker.directUrl());
      const start = Date.now();
      const answers = await Promise.all(
        batch.map((upload) => postSlowly(upload, UPLOAD_MS)),
      );
      const { peakMB: peak, samples } = memory.read();
      peakMB = Math.max(peakMB, peak);
      console.log(`${batch.length} at once: peak ${peak} MB, process grew by ${rss()} MB, ${Date.now() - start} ms, ${samples} samples`);
      expect(answers.filter((a) => a.status !== 200)).toEqual([]);
      expect(answers.every((a) => a.body.receipts.length > 0 && a.body.rejected.length === 0)).toBe(true);
    }

    // The same photos again, as downloads of 16 chunks (4 MB).
    const local = photos.getAttachmentStore();
    const stored = new Set(uploads.slice(0, next).flatMap((u) => decodeBinaryEntryMessage(u.body).entries.map((e) => String(e.meta.id))));
    const ids = (await local.getAllIds()).filter((id) => stored.has(id));
    const url = uploads[0].url
      .replace("putEntriesBinary", "getEntriesBinary")
      .replace(worker.baseUrl, await worker.directUrl());
    const token = uploads[0].headers.Authorization;
    const chunks = Number(process.env.MINDOODB_CLOUDFLARE_CHUNKS ?? 16);
    const request = (i: number, count = chunks) => Array.from({ length: count }, (_, k) => ids[(i * 16 + k) % ids.length]);
    for (const size of (process.env.MINDOODB_CLOUDFLARE_DOWNLOADS ?? "40").split(",").map(Number)) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      memory.reset();
      const rss = watchProcess(url);
      const start = Date.now();
      const answers = await Promise.all(Array.from({ length: size }, (_, i) => readSlowly(url, token, request(i), 3000)));
      const { peakMB: peak } = memory.read();
      peakMB = Math.max(peakMB, peak);
      console.log(`${size} downloads at once: peak ${peak} MB, process grew by ${rss()} MB, ${Date.now() - start} ms`);
      expect(answers.every((a) => a.status === 200 && decodeBinaryEntryMessage(a.body).entries.length === chunks)).toBe(true);
    }
    // Both directions together.
    memory.reset();
    const rss = watchProcess(url);
    const mixed = uploads.slice(0, 20);
    const [sent, fetched] = await Promise.all([
      Promise.all(mixed.map((upload) => postSlowly(upload, UPLOAD_MS))),
      Promise.all(Array.from({ length: 40 }, (_, i) => readSlowly(url, token, request(i, 16), 3000))),
    ]);
    expect([...sent, ...fetched].every((answer) => answer.status === 200)).toBe(true);
    peakMB = Math.max(peakMB, memory.read().peakMB);
    console.log(`${mixed.length} uploads and 40 downloads at once: peak ${memory.read().peakMB} MB, process grew by ${rss()} MB`);

    // Devices that leave in the middle give back what was set aside for them.
    await Promise.all(Array.from({ length: 80 }, (_, i) => readSlowly(url, token, request(i), 3000, MB)));
    const remote = await tenant.connectToServer(worker.baseUrl, "photos", StoreKind.attachments);
    const copies = await remote.getEntries(request(1, 16));
    const originals = new Map((await local.getEntries(request(1, 16))).map((entry) => [entry.id, entry.encryptedData]));
    expect(copies.length).toBe(16);
    expect(copies.every((copy) => Buffer.from(copy.encryptedData).equals(Buffer.from(originals.get(copy.id)!)))).toBe(true);
    expect((await readSlowly(url, "Bearer not.a.token", request(1), 0)).status).toBe(401);
    memory.stop();
    expect(peakMB).toBeLessThan(110);
  });
});
