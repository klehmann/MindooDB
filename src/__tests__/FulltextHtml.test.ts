import { CacheManager } from "../core/cache/CacheManager";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import { DocumentFullTextIndex } from "../core/indexing/fulltext/DocumentFullTextIndex";
import { extractFulltextFields } from "../core/indexing/fulltext/extractFulltextText";
import { htmlToText, looksLikeHtml } from "../core/indexing/fulltext/htmlToText";
import {
  computeFulltextConfigFingerprint,
  resolveFulltextConfig,
  sanitizeFulltextConfig,
} from "../core/indexing/fulltext/types";
import { createWitnessingTenant } from "./_helpers/witnessingTenant";

describe("htmlToText", () => {
  it("keeps the text and separates blocks, not inline elements", () => {
    expect(htmlToText("<div>Unser An<b>gebot</b></div><div>vom Montag</div>")).toBe("Unser Angebot vom Montag");
    expect(htmlToText("<table><tr><td>Preis</td><td>120</td></tr></table>")).toBe("Preis 120");
    expect(htmlToText("eins<br>zwei<br/>drei")).toBe("eins zwei drei");
  });

  it("drops scripts, styles, titles and comments", () => {
    const html =
      "<html><head><title>Titel</title><style>.a{color:red}</style></head><body><!-- Notiz -->" +
      "<!--[if mso]><p>Outlook</p><![endif]--><script>var x = '<p>nein</p>';</script><p>Hallo</p></body></html>";
    expect(htmlToText(html)).toBe("Hallo");
  });

  it("decodes character references", () => {
    expect(htmlToText("<p>Gr&uuml;&szlig;e &amp; K&#252;sse &#x20AC;&nbsp;5 &unknown; AT&T</p>")).toBe("Grüße & Küsse € 5 &unknown; AT&T");
    // Decoded text is not parsed again.
    expect(htmlToText("<p>&lt;script&gt;alert&lt;/script&gt;</p>")).toBe("<script>alert</script>");
  });

  it("removes characters nobody sees inside words", () => {
    expect(htmlToText("<p>Rech&shy;nung An\u200Bgebot</p>")).toBe("Rechnung Angebot");
  });

  it("handles > in attribute values, stray < and unfinished tags", () => {
    expect(htmlToText('<a title="a > b" href=x>Link</a> 3 < 4')).toBe("Link 3 < 4");
    expect(htmlToText("<p>Don't</p> it's <b>ok</b>")).toBe("Don't it's ok");
    expect(htmlToText("<p>Text</p><a href='")).toBe("Text");
    expect(htmlToText("<p>Text</p><!-- offen")).toBe("Text");
  });

  it("leaves out hidden elements with everything in them", () => {
    expect(htmlToText('<div style="display:none">weg <div>auch</div> weg</div><p>da</p>')).toBe("da");
    expect(htmlToText('<p hidden>weg</p><p style="visibility:hidden">weg</p><p style="opacity:0">weg</p>da')).toBe("da");
  });

  it("keeps text that only Outlook hides", () => {
    const button = '<!--[if mso]><v:rect>Outlook</v:rect><![endif]--><a style="mso-hide:all">Bestellung ansehen</a>';
    expect(htmlToText(button)).toBe("Bestellung ansehen");
  });

  it("keeps its position after letters that grow in lower case", () => {
    expect(htmlToText("<div>İİİ İstanbul</div><STYLE>.x{color:red}</STYLE><p>Fat<b>ura</b></p>")).toBe("İİİ İstanbul Fatura");
  });

  it("does not take look-alikes for hidden", () => {
    expect(htmlToText('<div style="overflow:hidden">da</div>')).toBe("da");
    expect(htmlToText('<p class="hidden" title="so hidden here">da</p>')).toBe("da");
    expect(htmlToText('<p style="opacity:0.9">da</p><input type="hidden" value="x"><p>auch</p>')).toBe("da auch");
  });

  it("indexes what follows a hidden element without an end tag", () => {
    expect(htmlToText('<td style="display:none">x<p>Hallo</p>')).toBe("x Hallo");
  });

  it("stays fast on hostile input", () => {
    const start = Date.now();
    htmlToText('<p style="display:none">'.repeat(40_000));
    htmlToText(Array.from({ length: 40_000 }, (_, i) => `<x${i} hidden>`).join(""));
    htmlToText("<".repeat(400_000));
    htmlToText("<style>".repeat(40_000));
    expect(Date.now() - start).toBeLessThan(5_000);
  });

  it("tells HTML from plain text", () => {
    expect(looksLikeHtml("Von: Ada <ada@example.com>, a < b")).toBe(false);
    expect(looksLikeHtml("Hallo<br>Welt")).toBe(true);
  });
});

describe("full-text configuration for HTML fields", () => {
  const config = resolveFulltextConfig({
    enabled: true,
    include: ["subject", "htmlBody|textBody"],
    html: ["htmlBody", "textBody"],
  });

  it("indexes the first alternative with text, HTML without markup", () => {
    expect(extractFulltextFields({ subject: "A < B", htmlBody: "<p>Hallo</p>", textBody: "Plain" }, config)).toEqual({
      subject: "A < B",
      "htmlBody|textBody": "Hallo",
    });
    expect(extractFulltextFields({ htmlBody: "<img src=x>", textBody: "Von Ada <ada@example.com>" }, config)).toEqual({
      "htmlBody|textBody": "Von Ada <ada@example.com>",
    });
  });

  it("strips HTML before the size cap", () => {
    const small = resolveFulltextConfig({ enabled: true, html: ["body"], maxFieldBytes: 5 });
    expect(extractFulltextFields({ body: `<div class="${"x".repeat(100)}">Hallo Welt</div>` }, small)).toEqual({ body: "Hallo" });
  });

  it("sanitizes html and keeps the fingerprint of configurations without it", () => {
    expect(sanitizeFulltextConfig({ html: ["a", 1] })).toEqual({ html: ["a"] });
    const plain = resolveFulltextConfig({ enabled: true, include: ["a"] });
    expect(computeFulltextConfigFingerprint(plain)).not.toContain("html");
    expect(computeFulltextConfigFingerprint({ ...plain, html: ["a"] })).not.toBe(computeFulltextConfigFingerprint(plain));
  });

  it("finds mail by its visible text through the setup document", async () => {
    const { tenant } = await createWitnessingTenant();
    const db = await tenant.openDB("mail");
    await db.setFulltextSetup({ enabled: true, include: ["subject", "htmlBody|textBody"], html: ["htmlBody", "textBody"] });
    expect((await db.getFulltextSetup())?.html).toEqual(["htmlBody", "textBody"]);
    const doc = await db.createDocument();
    await db.changeDoc(doc, (d) => {
      const data = d.getData();
      data.subject = "Konditionen";
      data.htmlBody = '<div style="display:none">geheim</div><p>Unsere Listen<b>preise</b> steigen</p>';
      data.textBody = "Alternative";
    });
    const hits = async (query: string) => (await db.searchText(query)).hits.map((hit) => hit.docId);
    expect(await hits("listenpreise steigen")).toEqual([doc.getId()]);
    expect(await hits("konditionen")).toEqual([doc.getId()]);
    for (const query of ["geheim", "div", "alternative"]) expect(await hits(query)).toEqual([]);
  });
});

describe("maxMemoryDocuments", () => {
  it("keeps no index in memory above the limit, and builds it below", async () => {
    const { tenant } = await createWitnessingTenant();
    const db = await tenant.openDB("mail");
    const add = async (subject: string) => {
      const doc = await db.createDocument();
      await db.changeDoc(doc, (d) => {
        d.getData().subject = subject;
      });
    };
    // The setup document counts too.
    await db.setFulltextSetup({ enabled: true, include: ["subject"], maxMemoryDocuments: 2 });
    await add("eins");
    expect((await db.searchText("eins")).hits).toHaveLength(1);

    await add("zwei");
    await expect(db.searchText("eins")).rejects.toThrow("not enabled");
    expect(db.getFullTextIndex().getSize()).toBe(0);
    expect(db.getFullTextIndex().hasDirtyState()).toBe(false);
    await expect(db.query({ text: { query: "eins" } })).rejects.toMatchObject({ code: "fulltext-not-enabled" });

    await db.setFulltextSetup({ enabled: true, include: ["subject"], maxMemoryDocuments: 10 });
    expect((await db.searchText("eins")).hits).toHaveLength(1);
    expect((await db.searchText("zwei")).hits).toHaveLength(1);
  });

  it("removes the persisted index as well", async () => {
    const { tenant } = await createWitnessingTenant();
    const db = await tenant.openDB("mail");
    const doc = await db.createDocument();
    await db.changeDoc(doc, (d) => {
      d.getData().subject = "eins";
    });
    const store = new InMemoryLocalCacheStore();
    const manager = new CacheManager(store, { flushIntervalMs: 60_000 });
    const index = new DocumentFullTextIndex(db, { enabled: true });
    index.attachCache(manager, "p");
    await index.update();
    await manager.flush();
    expect(await store.list("fulltext")).toHaveLength(2);
    await db.createDocument();
    index.setConfig({ enabled: true, maxMemoryDocuments: 1 });
    await index.update();
    await manager.flush();
    expect(await store.list("fulltext")).toEqual([]);
    await manager.dispose();
  });

  it("does not trust a stored position without its content", async () => {
    const { tenant } = await createWitnessingTenant();
    const db = await tenant.openDB("mail");
    const doc = await db.createDocument();
    await db.changeDoc(doc, (d) => {
      d.getData().subject = "eins";
    });
    const store = new InMemoryLocalCacheStore();
    const manager = new CacheManager(store, { flushIntervalMs: 60_000 });
    const first = new DocumentFullTextIndex(db, { enabled: true });
    first.attachCache(manager, "p");
    await first.update();
    await manager.flush();
    await store.delete("fulltext", "p/engine");
    const second = new DocumentFullTextIndex(db, { enabled: true });
    second.attachCache(manager, "p");
    expect((await second.search("eins")).hits).toHaveLength(1);
    await manager.dispose();
  });

  it("does not limit an index kept in SQLite", async () => {
    const index = new DocumentFullTextIndex({ countChangesSince: () => 1000 } as never, { enabled: true, maxMemoryDocuments: 5 });
    const check = () => (index as unknown as { checkMemoryLimit(): Promise<boolean> }).checkMemoryLimit();
    expect(await check()).toBe(true);
    (index as unknown as { table: unknown }).table = {};
    expect(await check()).toBe(false);
    expect(index.isEnabled()).toBe(true);
  });
});
