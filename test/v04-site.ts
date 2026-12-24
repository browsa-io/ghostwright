// A small site for the 0.4 tests: one invoices page whose data the test changes, downloads (also one that
// stalls and one with a hostile name) and an upload sink.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Socket } from "node:net";

const FIX = new URL("./fixtures/", import.meta.url);

export interface Site {
  base: string;
  /** what the page shows now: change it between a recording and a replay */
  st: { table: boolean; invoice: string; price: string; link: "dl" | "page"; eat: boolean; rename: boolean; empty: boolean };
  /** the files the server received */
  uploads: { name: string; body: string }[];
  /** the paths asked for, in order */
  hits: string[];
  reset(): void;
  close(): Promise<void>;
}

export async function startSite(): Promise<Site> {
  const first = { table: false, invoice: "A-1042", price: "$45", link: "dl" as const, eat: false, rename: false, empty: false };
  const site: Site = { base: "", st: { ...first }, uploads: [], hits: [], reset() { Object.assign(site.st, first); site.uploads.length = 0; site.hits.length = 0; }, close: async () => {} };
  const st = site.st, uploads = site.uploads;
  const sockets = new Set<Socket>();
  const srv = createServer((req, res) => {
    const u = new URL(req.url || "/", "http://x");
    site.hits.push(u.pathname + u.search);
    if (u.pathname === "/dl/invoice") {
      const no = u.searchParams.get("no") || "none";
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="invoice-${no}.txt"` });
      res.end(`invoice ${no}\n`);
    } else if (u.pathname === "/dl/stall") {
      // headers and the first 600 bytes (Chrome starts a download after some body), then nothing: a download that never finishes
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "100000", "content-disposition": 'attachment; filename="stuck.bin"' });
      res.flushHeaders();
      res.write("x".repeat(600));
    } else if (u.pathname === "/dl/slow") {
      // a tiny body, then the end after ?ms=: Chrome starts no download before 600 bytes, so a navigation to it waits for the end
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="slow.bin"' });
      res.write("tiny\n");
      setTimeout(() => res.end(), Number(u.searchParams.get("ms") || 1000));
    } else if (u.pathname === "/dl/long") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${"n".repeat(400)}.txt"` });
      res.end("long\n");
    } else if (u.pathname === "/v04b.html") {
      res.writeHead(200, { "content-type": "text/html" });
      const port = (req.socket.localPort ?? 0);
      res.end(readFileSync(new URL("v04b.html", FIX), "utf8").replaceAll("__BASE__", `http://127.0.0.1:${port}`).replace("__FAR__", `http://localhost:${port}`));
    } else if (u.pathname === "/dl/evil") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="..%2F..%2Fevil.txt"' });
      res.end("evil\n");
    } else if (u.pathname.startsWith("/order/")) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><title>Order</title><h1>Order ${decodeURIComponent(u.pathname.slice(7))}</h1>`);
    } else if (u.pathname === "/upload" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("latin1");
        const name = /filename="([^"]*)"/.exec(raw)?.[1] ?? "";
        const body = raw.split("\r\n\r\n").slice(1).join("\r\n\r\n").replace(/\r\n--[^\r\n]*--\r\n$/, "");
        uploads.push({ name, body });
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`RECEIVED ${name} ${body.length}`);
      });
    } else if (u.pathname === "/v04.html") {
      const link = st.link === "dl" ? `/dl/invoice?no=${st.invoice}` : `/order/${st.invoice}`;
      const html = readFileSync(new URL("v04.html", FIX), "utf8")
        .replace("__LATEST__", st.table ? "" : '<p>Latest invoice <b id="latest">__INVOICE__</b>, total <b id="price">__PRICE__</b></p><p><a href="/order/__INVOICE__">__INVOICE__</a></p>')
        .replaceAll("__INVOICE__", st.empty ? "" : st.invoice).replaceAll("__PRICE__", st.price).replace("__LINK__", link)
        .replace("__EAT__", st.eat ? `onchange="this.value=''"` : "").replace("__RECEIPT__", st.rename ? "Attachment" : "Receipt").replace("__RID__", st.rename ? "attach" : "receipt");
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
    } else { res.writeHead(404); res.end(); }
  });
  srv.on("connection", s => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>(r => srv.listen(0, "127.0.0.1", () => r()));
  site.base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  site.close = async () => { for (const s of sockets) s.destroy(); await new Promise<void>(r => srv.close(() => r())); };
  return site;
}
