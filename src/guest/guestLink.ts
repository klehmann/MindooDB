/**
 * The secured link a guest gets (docs/accesscontrol.md §6.14): everything
 * after `#`, so the page's web server never sees it. One format for the
 * owner's client that builds it (Haven, Mindoo Mail) and the guest pages
 * (haven-ext) that read it.
 *
 * `https://haven-ext.mindoodb.com/upload#v1.<base64url(JSON)>`, `/read#…` and
 * `/meet#…` (a call, docs/accesscontrol.md §6.15).
 */

import type { CryptoAdapter } from "../core/crypto/CryptoAdapter";

export const GUEST_LINK_VERSION = 1;

/** A deposit ticket the guest uses: to send files, or to answer a secured message. */
/**
 * The content key wrapped with the secret (`kw`, password links; see
 * `guestKeyWrap.ts`). Binary values base64url without padding.
 */
export interface GuestWrappedKey {
  /** Argon2id salt (16 bytes). */
  s: string;
  /** AES-GCM nonce (12 bytes). */
  i: string;
  /** The 32-byte content key, encrypted (48 bytes with the tag). */
  c: string;
  /** Argon2id memory (KiB) and passes; one lane. */
  m: number;
  t: number;
}

/**
 * Whether a link's wrapped key is well-formed, with an Argon2id cost inside the
 * bounds the server accepts for PINs (1 to 64 MiB, 1 to 10 passes), so a link
 * cannot make the page compute for minutes.
 */
export function isGuestWrappedKey(value: unknown): value is GuestWrappedKey {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.s === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(v.s) &&
    typeof v.i === "string" && /^[A-Za-z0-9_-]{16}$/.test(v.i) &&
    typeof v.c === "string" && /^[A-Za-z0-9_-]{60,80}$/.test(v.c) &&
    Number.isInteger(v.m) && (v.m as number) >= 1024 && (v.m as number) <= 65536 &&
    Number.isInteger(v.t) && (v.t as number) >= 1 && (v.t as number) <= 10
  );
}

export interface GuestLinkDeposit {
  /** Ticket id. */
  ticketId: string;
  /** The ticket's Ed25519 private key, PKCS#8 base64url. */
  privateKey: string;
  /** The mailbox database (`mmail_<grant>` / `tmail_<id>`). */
  dbId: string;
  /** The mailbox's deposit key (RSA-OAEP), SPKI PEM. */
  depositKey: string;
  /** Mindoo Mail account the delivery is filed under (the inviting account). */
  accountId?: string;
  /** That account's inbox folder id. */
  mailboxId?: string;
}

/** A call the guest may knock on (§6.15). */
export interface GuestLinkMeet {
  /** The knock ticket. */
  ticketId: string;
  /** Its Ed25519 private key, PKCS#8 base64url. */
  privateKey: string;
  /** The call's database (the room). */
  dbId: string;
  /** The room's waiting-room key (RSA-OAEP), SPKI PEM: the knock is sealed to it. */
  lobbyKey: string;
  /** The tenant's media gateway (https). */
  gatewayUrl: string;
  /** Title of the call or meeting, shown to the guest. */
  title?: string;
  /** The ticket needs a PIN. */
  needsPin?: boolean;
  /** The inviter's longest call (ms), when limited. */
  maxCallMs?: number;
}

/**
 * The page of an app that shows the link (concept "Gast-Oberflächen aus Apps"):
 * the guest host loads `origin` + `path` in a frame and gives it only what the
 * link's tickets allow. Haven sets it from the app's installed manifest.
 */
export interface GuestLinkUi {
  /** App id (`mindoodb-app-events`). */
  app: string;
  /** Entry id of the manifest's `guest.entries` (`speaker`). */
  entry: string;
  /** `https:` origin of the app (or `http:` on a loopback host). */
  origin: string;
  /** Path below the origin, e.g. `guest/speaker.html`. */
  path: string;
}

function validUi(value: unknown): GuestLinkUi | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.a !== "string" || typeof v.e !== "string" || typeof v.o !== "string" || typeof v.p !== "string") return undefined;
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(v.a) || !/^[A-Za-z0-9._-]{1,60}$/.test(v.e)) return undefined;
  let origin: URL;
  try {
    origin = new URL(v.o);
  } catch {
    return undefined;
  }
  const loopback = origin.hostname === "localhost" || origin.hostname === "127.0.0.1" || origin.hostname === "[::1]";
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && loopback)) return undefined;
  if (origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) return undefined;
  if (!/^[A-Za-z0-9._~/-]{1,300}$/.test(v.p) || v.p.startsWith("/") || v.p.split("/").some((part) => part === ".." || part === ".")) return undefined;
  return { app: v.a, entry: v.e, origin: origin.origin, path: v.p };
}

export interface GuestLink {
  /**
   * `upload` (send files to the owner), `read` (a secured message), `meet`
   * (knock on a call) or `folder` (a folder kept up to date for the guest, with
   * hand-ins: `read` opens the folder, `deposit`, when present, takes files;
   * a team's guest folder in `gfolders_<name>`, e.g. a speaker's folder).
   */
  mode: "upload" | "read" | "meet" | "folder";
  /** Origin of the tenant's sync server. */
  serverUrl: string;
  tenantId: string;
  /** Shown to the guest before the PIN: "Message to Jane Doe". */
  displayName: string;
  /** Hint for the PIN ("Your date of birth"), when the owner gave one. */
  pinHint?: string;
  /** `date`: the secret is a date; the page asks with a date picker and sends `YYYY-MM-DD`. */
  pinInput?: "text" | "date";
  /**
   * Days the guest's browser may stay signed in without the PIN (the tickets'
   * `rememberDays`), so the page can offer "remember this device". The server
   * decides; this only tells the page whether to ask.
   */
  rememberDays?: number;
  /** `upload` (and `folder`, for hand-ins): the ticket to deposit with. */
  deposit?: GuestLinkDeposit;
  /** `read` and `folder`: the ticket that opens the message or folder. */
  read?: {
    ticketId: string;
    privateKey: string;
    dbId: string;
    docId: string;
    /**
     * Symmetric key of the document, base64url (32 bytes). Absent when the link
     * carries it wrapped with the secret instead ({@link wrappedKey}).
     */
    contentKey?: string;
    /**
     * The content key wrapped with the secret (`kw`, password links): the page
     * unwraps it with what the guest typed ({@link unwrapGuestContentKey}).
     */
    wrappedKey?: GuestWrappedKey;
  };
  /** `read`: a deposit ticket for answers, when the owner allows them. */
  reply?: GuestLinkDeposit;
  /** `meet`: the call to knock on. */
  meet?: GuestLinkMeet;
  /** The app's page for this link; absent: the guest host's own page for the mode. */
  ui?: GuestLinkUi;
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): string {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** PEM without header lines and breaks (the link carries only the base64). */
function pemBody(pem: string): string {
  return pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
}

function pemFromBody(body: string): string {
  const lines = body.match(/.{1,64}/g) ?? [body];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join("\n")}\n-----END PUBLIC KEY-----`;
}

function packDeposit(d: GuestLinkDeposit) {
  return {
    k: d.ticketId,
    p: d.privateKey,
    d: d.dbId,
    x: pemBody(d.depositKey),
    ...(d.accountId ? { i: d.accountId } : {}),
    ...(d.mailboxId ? { b: d.mailboxId } : {}),
  };
}

function unpackDeposit(v: unknown): GuestLinkDeposit | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  if (typeof r.k !== "string" || typeof r.p !== "string" || typeof r.d !== "string" || typeof r.x !== "string") return undefined;
  return {
    ticketId: r.k,
    privateKey: r.p,
    dbId: r.d,
    depositKey: pemFromBody(r.x),
    ...(typeof r.i === "string" ? { accountId: r.i.slice(0, 200) } : {}),
    ...(typeof r.b === "string" ? { mailboxId: r.b.slice(0, 200) } : {}),
  };
}

/** The fragment (without `#`) for a link. */
export function encodeGuestLink(link: GuestLink): string {
  const payload: Record<string, unknown> = {
    v: GUEST_LINK_VERSION,
    m: link.mode,
    s: link.serverUrl,
    t: link.tenantId,
    n: link.displayName,
    ...(link.pinHint ? { h: link.pinHint } : {}),
    ...(link.pinInput === "date" ? { f: "date" } : {}),
    ...(link.rememberDays ? { rd: link.rememberDays } : {}),
    ...(link.deposit ? { u: packDeposit(link.deposit) } : {}),
    ...(link.read
      ? {
          r: {
            k: link.read.ticketId,
            p: link.read.privateKey,
            d: link.read.dbId,
            o: link.read.docId,
            ...(link.read.wrappedKey ? { kw: link.read.wrappedKey } : { c: link.read.contentKey }),
          },
        }
      : {}),
    ...(link.reply ? { a: packDeposit(link.reply) } : {}),
    ...(link.ui ? { w: { a: link.ui.app, e: link.ui.entry, o: link.ui.origin, p: link.ui.path } } : {}),
    ...(link.meet
      ? {
          c: {
            k: link.meet.ticketId,
            p: link.meet.privateKey,
            d: link.meet.dbId,
            l: pemBody(link.meet.lobbyKey),
            g: link.meet.gatewayUrl,
            ...(link.meet.title ? { n: link.meet.title } : {}),
            ...(link.meet.needsPin ? { q: 1 } : {}),
            ...(link.meet.maxCallMs ? { x: link.meet.maxCallMs } : {}),
          },
        }
      : {}),
  };
  return `v1.${toBase64Url(JSON.stringify(payload))}`;
}

/**
 * The link in a fragment (with or without `#`), or null when it is not one.
 * Only `https:` servers, or `http:` on a loopback host (development).
 */
export function decodeGuestLink(fragment: string): GuestLink | null {
  const raw = fragment.startsWith("#") ? fragment.slice(1) : fragment;
  if (!raw.startsWith("v1.")) return null;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(fromBase64Url(raw.slice(3))) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (payload.v !== GUEST_LINK_VERSION || (payload.m !== "upload" && payload.m !== "read" && payload.m !== "meet" && payload.m !== "folder")) return null;
  if (typeof payload.s !== "string" || typeof payload.t !== "string" || typeof payload.n !== "string") return null;
  let server: URL;
  try {
    server = new URL(payload.s);
  } catch {
    return null;
  }
  const loopback = server.hostname === "localhost" || server.hostname === "127.0.0.1" || server.hostname === "[::1]";
  if (server.protocol !== "https:" && !(server.protocol === "http:" && loopback)) return null;
  if (server.username || server.password || server.search || server.hash) return null;
  const link: GuestLink = {
    mode: payload.m,
    serverUrl: server.origin + server.pathname.replace(/\/+$/, ""),
    tenantId: payload.t,
    displayName: payload.n.slice(0, 200),
    ...(typeof payload.h === "string" ? { pinHint: payload.h.slice(0, 200) } : {}),
    ...(payload.f === "date" ? { pinInput: "date" as const } : {}),
    ...(Number.isInteger(payload.rd) && (payload.rd as number) >= 1 && (payload.rd as number) <= 30 ? { rememberDays: payload.rd as number } : {}),
  };
  const deposit = unpackDeposit(payload.u);
  if (deposit) link.deposit = deposit;
  const reply = unpackDeposit(payload.a);
  if (reply) link.reply = reply;
  const ui = validUi(payload.w);
  if (ui) link.ui = ui;
  if (payload.r && typeof payload.r === "object") {
    const r = payload.r as Record<string, unknown>;
    if ([r.k, r.p, r.d, r.o].every((v) => typeof v === "string")) {
      const base = { ticketId: r.k as string, privateKey: r.p as string, dbId: r.d as string, docId: r.o as string };
      if (typeof r.c === "string") link.read = { ...base, contentKey: r.c };
      else if (isGuestWrappedKey(r.kw)) link.read = { ...base, wrappedKey: r.kw };
    }
  }
  if (payload.c && typeof payload.c === "object") {
    const c = payload.c as Record<string, unknown>;
    if ([c.k, c.p, c.d, c.l, c.g].every((v) => typeof v === "string")) {
      let gateway: URL | null = null;
      try {
        gateway = new URL(c.g as string);
      } catch {
        gateway = null;
      }
      const gatewayLoopback = gateway && (gateway.hostname === "localhost" || gateway.hostname === "127.0.0.1");
      if (gateway && (gateway.protocol === "https:" || (gateway.protocol === "http:" && gatewayLoopback))) {
        link.meet = {
          ticketId: c.k as string,
          privateKey: c.p as string,
          dbId: c.d as string,
          lobbyKey: pemFromBody(c.l as string),
          gatewayUrl: gateway.origin,
          ...(typeof c.n === "string" ? { title: c.n.slice(0, 200) } : {}),
          ...(c.q === 1 ? { needsPin: true } : {}),
          ...(typeof c.x === "number" && Number.isFinite(c.x) && c.x > 0 ? { maxCallMs: c.x } : {}),
        };
      }
    }
  }
  if (link.mode === "meet" && !link.meet) return null;
  if (link.mode === "upload" && !link.deposit) return null;
  if ((link.mode === "read" || link.mode === "folder") && !link.read) return null;
  return link;
}

/** The browser's Web Crypto as a MindooDB crypto adapter. */
export function webCryptoAdapter(crypto: Crypto = globalThis.crypto): CryptoAdapter {
  return {
    getSubtle: () => crypto.subtle,
    getRandomValues: (array: Uint8Array) => {
      crypto.getRandomValues(array as Uint8Array<ArrayBuffer>);
      return array;
    },
  };
}
