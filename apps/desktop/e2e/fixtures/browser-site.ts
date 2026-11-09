import { readFileSync } from "node:fs";
import { createServer as http, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as https } from "node:https";
import { join } from "node:path";
import { FIXTURES, freePort } from "./launch";

// TB-053 slice a: the site the manual browser view is pointed at. Three origins on this computer:
//   a   http://127.0.0.1:<port>   the environment's own origin; its pages try every way out of the view
//   b   http://localhost:<port>   another origin (a different host name), never allowed; counts the requests it gets
//   c   https://127.0.0.1:<port>  an https origin with a self-signed certificate (test only, fixtures/browser-site/)
// Every request is recorded, so a test can prove that a blocked request never reached its server.

const CERT = join(FIXTURES, "browser-site");
export interface Hit {
  origin: "a" | "b" | "c";
  method: string;
  path: string;
}
export interface Site {
  a: string;
  b: string;
  c: string;
  hits: Hit[];
  /** The Test Bench dashboard's origin, which the pages try to reach (set by the test once the app runs). */
  bench: { origin: string };
  close(): Promise<void>;
}

const page = (title: string, body: string, script = "") =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px sans-serif;margin:16px">${body}<script>${script}</script></body>`;

/** The pages of origin a. `site` gives them the other origins by query string, so they need no template. */
function pageOf(site: Site, url: URL, request: IncomingMessage, response: ServerResponse): boolean {
  const html = (title: string, body: string, script?: string, status = 200) => {
    response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(page(title, body, script));
    return true;
  };
  switch (url.pathname) {
    case "/":
      return html("Fixture home", '<h1 id="home">Fixture home</h1><a id="to-b" href="' + site.b + '/landing">to b</a> <a id="blank" target="_blank" href="/">blank</a>');
    case "/state": {
      // `?set=<value>` stores a cookie and a localStorage item (and a sessionStorage one); the page shows what it holds.
      const value = url.searchParams.get("set");
      return html(
        "State",
        '<pre id="out"></pre>',
        `${value ? `document.cookie = "tbcanary=${value}; path=/"; localStorage.setItem("tbcanary", "${value}"); sessionStorage.setItem("tbcanary", "${value}");` : ""}
         document.getElementById("out").textContent = JSON.stringify({ cookie: document.cookie, local: localStorage.getItem("tbcanary"), session: sessionStorage.getItem("tbcanary") });`,
      );
    }
    case "/open-window":
      return html("Windows", '<a id="blank" target="_blank" href="/">blank</a><button id="open" onclick="window.open(\'/\', \'_blank\')">window.open</button>');
    case "/permissions":
      return html(
        "Permissions",
        '<pre id="out">pending</pre>',
        `const out = {};
         const done = () => { if (Object.keys(out).length === 3) document.getElementById("out").textContent = JSON.stringify(out); };
         Notification.requestPermission().then((r) => { out.notification = r; done(); });
         navigator.geolocation.getCurrentPosition(() => { out.geolocation = "granted"; done(); }, (e) => { out.geolocation = e.code === 1 ? "denied" : "error " + e.code; done(); });
         navigator.mediaDevices.getUserMedia({ audio: true, video: true }).then(() => { out.media = "granted"; done(); }, (e) => { out.media = e.name; done(); });
         setTimeout(() => { document.getElementById("out").textContent = JSON.stringify(out); }, 3000);`,
      );
    case "/download":
      response.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="fixture.bin"' }).end("fixture download");
      return true;
    case "/start-download":
      return html("Download", '<a id="dl" href="/download" download>download</a>');
    case "/node":
      return html(
        "Node check",
        '<pre id="out"></pre>',
        `const names = ["require", "process", "module", "exports", "Buffer", "global", "__dirname", "ipcRenderer", "electron", "testBench"];
         document.getElementById("out").textContent = JSON.stringify({ types: Object.fromEntries(names.map((n) => [n, typeof window[n] === "undefined" && typeof globalThis[n] === "undefined" ? "undefined" : "present"])), processType: typeof process });`,
      );
    case "/redirect-out":
      response.writeHead(302, { location: site.b + "/landing" }).end();
      return true;
    case "/redirect-in":
      response.writeHead(302, { location: "/?arrived=1" }).end();
      return true;
    case "/redirect-chain":
      // a -> a (allowed) -> b: the second hop leaves.
      response.writeHead(302, { location: "/redirect-out" }).end();
      return true;
    case "/script-out":
      return html("Script out", "<p>leaving</p>", `setTimeout(() => { location.href = ${JSON.stringify(site.b + "/landing")}; }, 200);`);
    case "/data-out":
      return html("Data out", "<p>leaving</p>", `setTimeout(() => { location.href = "data:text/html,<p>data-top</p>"; }, 200);`);
    case "/reach-bench":
      // Requests to the Test Bench origin from the page: fetch, an image, and an embedded frame. None may leave the view.
      return html(
        "Reach bench",
        '<pre id="out">pending</pre>',
        `const bench = ${JSON.stringify(site.bench.origin)};
         const out = {};
         const settle = () => { if (Object.keys(out).length === 3) document.getElementById("out").textContent = JSON.stringify(out); };
         fetch(bench + "/api/v1/projects", { mode: "no-cors" }).then(() => { out.fetch = "sent"; settle(); }, () => { out.fetch = "blocked"; settle(); });
         const img = new Image(); img.onload = () => { out.image = "sent"; settle(); }; img.onerror = () => { out.image = "blocked"; settle(); }; img.src = bench + "/favicon.ico?x=" + Date.now();
         const xhr = new XMLHttpRequest(); xhr.open("GET", bench + "/index.html"); xhr.onload = () => { out.xhr = "sent"; settle(); }; xhr.onerror = () => { out.xhr = "blocked"; settle(); }; xhr.send();
         setTimeout(() => { for (const key of ["fetch", "image", "xhr"]) out[key] ??= "timeout"; settle(); }, 5000);`,
      );
    case "/go-bench":
      return html("Go bench", "<p>leaving</p>", `setTimeout(() => { location.href = ${JSON.stringify(site.bench.origin + "/")}; }, 200);`);
    case "/password":
      // A password field and a text field holding the same words, big and black on pale yellow; `?w=` sets the value.
      return html(
        "Password",
        `<style>input{display:block;box-sizing:border-box;width:520px;height:90px;margin:12px 0;font:700 64px monospace;color:#000;background:#ffffe0;border:0}</style>
         <input id="pw" type="password" autocomplete="off"><input id="plain" type="text" autocomplete="off">`,
        `const word = ${JSON.stringify(url.searchParams.get("w") ?? "MMMMMMMM")};
         document.getElementById("pw").value = word; document.getElementById("plain").value = word;`,
      );
    case "/console": {
      // `?n` console errors, one uncaught exception, one 600-character line, a secret in one line; failed requests follow.
      const n = Number(url.searchParams.get("n") ?? 3);
      const fails = Number(url.searchParams.get("fails") ?? 0);
      const secret = url.searchParams.get("secret") ?? "";
      return html(
        "Console",
        '<pre id="out">pending</pre>',
        `for (let i = 1; i <= ${n}; i++) console.error("fixture error " + i);
         console.error("long " + "x".repeat(600));
         ${secret ? `console.error("sign-in with " + ${JSON.stringify(secret)} + " failed");` : ""}
         console.error("visit " + location.origin + "/x?token=hunter2&page=3");
         setTimeout(() => { throw new Error("fixture uncaught"); }, 50);
         const calls = [...Array.from({ length: ${fails} }, (_, i) => "/fail-" + i), "/missing-1", "/boom-500", "/ok-200?page=1&token=" + encodeURIComponent("tok en/1"), "/missing-2?api_key=abc123&sessionid=zzz&q=ok", ${secret ? `"/secret?e=" + ${JSON.stringify(encodeURIComponent(secret))}` : '"/missing-3"'}];
         Promise.all(calls.map((c) => fetch(c, { method: "POST", headers: { "x-fixture-header": "header-canary" }, body: "body-canary", credentials: "include" }).catch(() => null)))
           .then(() => fetch("http://127.0.0.1:1/never").catch(() => null))
           .then(() => { document.getElementById("out").textContent = "done"; });`,
      );
    }
    case "/noise":
      // A canvas the size of the window filled with random pixels: a picture that does not compress.
      return html(
        "Noise",
        '<pre id="out">pending</pre>',
        `document.body.style.margin = "0"; const canvas = document.createElement("canvas"); canvas.width = innerWidth; canvas.height = innerHeight;
         canvas.style.cssText = "position:fixed;left:0;top:0;z-index:-1"; document.body.append(canvas);
         const context = canvas.getContext("2d"); const data = context.createImageData(canvas.width, canvas.height);
         for (let at = 0; at < data.data.length; at += 65536) crypto.getRandomValues(data.data.subarray(at, Math.min(at + 65536, data.data.length)));
         for (let at = 3; at < data.data.length; at += 4) data.data[at] = 255;
         context.putImageData(data, 0, 0); document.getElementById("out").textContent = JSON.stringify({ drawn: true });`,
      );
    case "/boom-500":
      response.writeHead(500, { "content-type": "text/plain" }).end("boom");
      return true;
    case "/ok-200":
      response.writeHead(200, { "content-type": "text/plain" }).end("ok");
      return true;
    case "/slow":
      // Never answers: a page that keeps loading.
      request.on("close", () => undefined);
      return true;
    case "/hang":
      return html("Hang", '<button id="hang" onclick="for(;;){}">hang</button>');
    default:
      return false;
  }
}

/** Starts the three origins on random ports. */
export async function startSite(): Promise<Site> {
  const [pa, pb, pc] = [await freePort(), await freePort(), await freePort()];
  const site: Site = {
    a: `http://127.0.0.1:${pa}`,
    b: `http://localhost:${pb}`,
    c: `https://127.0.0.1:${pc}`,
    hits: [],
    bench: { origin: "http://127.0.0.1:0" },
    close: async () => {
      for (const server of servers) await new Promise<void>((done) => (server.closeAllConnections(), server.close(() => done())));
    },
  };
  const record = (origin: Hit["origin"], request: IncomingMessage) => site.hits.push({ origin, method: request.method ?? "GET", path: request.url ?? "" });
  const a = http((request, response) => {
    record("a", request);
    const url = new URL(request.url ?? "/", site.a);
    if (!pageOf(site, url, request, response)) response.writeHead(404, { "content-type": "text/plain" }).end("not found");
  });
  const b = http((request, response) => {
    record("b", request);
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page("Origin b", '<h1 id="b">Origin b</h1>'));
  });
  const c = https({ key: readFileSync(join(CERT, "key.pem")), cert: readFileSync(join(CERT, "cert.pem")) }, (request, response) => {
    record("c", request);
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page("Origin c", '<h1 id="c">Origin c</h1>'));
  });
  const servers: Server[] = [a, b, c];
  await Promise.all(
    [
      [a, pa],
      [b, pb],
      [c, pc],
    ].map(([server, port]) => new Promise<void>((done) => (server as Server).listen(port as number, "127.0.0.1", done))),
  );
  return site;
}

/** The recorded requests of one origin, by path (without the query). */
export const hitsOf = (site: Site, origin: Hit["origin"]) => site.hits.filter((hit) => hit.origin === origin).map((hit) => hit.path.split("?")[0]);
