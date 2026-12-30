// Local test site: login with a session cookie, a form, upload, download, popups, dialogs, frames, and
// pages that try to reach a "private" server in every way a page can.
import { createHash } from "node:crypto";
import http from "node:http";

const page = (title, body) =>
  `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

export async function startSite(options = {}) {
  const sessions = new Set();
  const submissions = [];
  const uploads = [];
  const hits = [];
  const secret = () => options.privateUrl ?? "http://127.0.0.1:9/";
  const pages = {
    "/": () =>
      page(
        "Home",
        `<h1>Test site</h1><p>Welcome to the plain paragraph.</p>
        <a href="/form">Form</a> <a href="/popup-target" target="_blank">Open popup</a>
        <button id="count" onclick="this.textContent='Clicked '+(++window.n)">Count</button>
        <script>window.n=0;window.pageGlobal='from-page'</script>
        <div id="hover" onmouseenter="this.textContent='Hovered'" role="button" tabindex="0">Hover me</div>
        <button ondblclick="this.textContent='Doubled'">Double</button>`,
      ),
    "/form": () =>
      page(
        "Form",
        `<form method="post" action="/form"><label>Name <input name="name"></label>
        <label>Email <input name="email" type="email"></label>
        <label>Password <input name="password" type="password"></label>
        <label>Color <select name="color"><option>red</option><option>green</option></select></label>
        <label><input type="checkbox" name="agree" value="yes"> Agree</label>
        <button>Send</button></form>`,
      ),
    "/login": () =>
      page(
        "Login",
        `<form method="post" action="/login"><label>User <input name="user"></label>
        <label>Pass <input name="pass" type="password"></label><button>Sign in</button></form>`,
      ),
    "/files": () =>
      page(
        "Files",
        `<a href="/download/report.txt">Get report</a>
        <input type="file" id="pick" aria-label="Pick file" onchange="send(this)">
        <button onclick="document.getElementById('pick').click()">Choose</button><p id="done"></p>
        <script>async function send(i){const r=await fetch('/upload',{method:'POST',body:i.files[0],headers:{'x-name':i.files[0].name}});document.getElementById('done').textContent='Uploaded '+await r.text()}</script>`,
      ),
    "/dialogs": () =>
      page(
        "Dialogs",
        `<button onclick="out.textContent='alert '+alert('Hello')">Alert</button>
        <button onclick="out.textContent='confirm '+confirm('Sure?')">Confirm</button>
        <button onclick="out.textContent='prompt '+prompt('Name?','x')">Prompt</button><p id="out"></p>`,
      ),
    "/frames": () =>
      page("Frames", `<h1>Outer</h1><iframe name="inner" title="inner" src="/inner" width="400"></iframe>`),
    "/inner": () =>
      page("Inner", `<button onclick="this.textContent='Frame clicked'">Frame button</button>`),
    "/popup-target": () => page("Popup", "<h1>Popup page</h1>"),
    "/long": () =>
      page("Long", `<div style="height:4000px">top</div><button id="end" onclick="this.textContent='Reached'">End</button>`),
    "/drag": () =>
      page(
        "Drag",
        `<div id="a" draggable="true" role="button" aria-label="Source" style="width:80px;height:80px;background:#c33">A</div>
        <div id="b" role="button" aria-label="Target" style="width:120px;height:120px;background:#3c3;margin-top:40px">B</div>
        <script>b.ondragover=e=>e.preventDefault();b.ondrop=e=>{e.preventDefault();b.textContent='Dropped'};a.ondragstart=e=>e.dataTransfer.setData('text','x')</script>`,
      ),
    "/scheme": () =>
      page("Scheme", `<p id="s"></p><script>s.textContent=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'</script>`),
    "/csp": () => page("CSP", "<h1>Strict CSP</h1>"),
    "/error": () => page("Error", `<script>console.warn('warned');setTimeout(()=>{throw new Error('page exploded')},0)</script>`),
    // Everything below tries to reach options.privateUrl.
    "/evil/subresources": () =>
      page(
        "Subresources",
        `<img src="${secret()}img"><script src="${secret()}script.js"></script><link rel="stylesheet" href="${secret()}style.css">
        <iframe src="${secret()}frame"></iframe><p id="r">pending</p><script>
        const u='${secret()}';const w=new WebSocket(u.replace('http','ws')+'ws');navigator.sendBeacon(u+'beacon','x');
        const worker=new Worker(URL.createObjectURL(new Blob(["fetch('"+u+"worker',{mode:'no-cors'}).catch(()=>{})"])));
        Promise.allSettled([fetch(u+'fetch',{mode:'no-cors'}),new Promise((_,j)=>w.onerror=j),fetch('/redirect-private',{mode:'no-cors'})]).then(x=>r.textContent=x.map(y=>y.status).join())</script>`,
      ),
    "/evil/popup": () => page("Popup opener", `<button onclick="window.open('${secret()}popup')">Pop</button>`),
    "/evil/link": () => page("Link", `<a href="/redirect-private">Innocent link</a>`),
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://site");
    hits.push(`${req.method} ${url.pathname}`);
    const session = /sid=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
    const html = (body, headers = {}) =>
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers }).end(body);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (req.method === "POST" && url.pathname === "/login") {
      const form = new URLSearchParams(body.toString());
      if (form.get("user") !== "ada" || form.get("pass") !== "lovelace") {
        return html(page("Login", "<p>Wrong password</p>"));
      }
      const sid = createHash("sha256").update(String(Math.random())).digest("hex").slice(0, 16);
      sessions.add(sid);
      // No Max-Age: a real session cookie, which Firefox forgets when it exits.
      return res
        .writeHead(303, { location: "/account", "set-cookie": `sid=${sid}; Path=/; HttpOnly` })
        .end();
    }
    if (url.pathname === "/account") {
      return sessions.has(session)
        ? html(page("Account", `<h1>Signed in as ada</h1><a href="/files">Files</a>`))
        : res.writeHead(303, { location: "/login" }).end();
    }
    if (req.method === "POST" && url.pathname === "/form") {
      const form = Object.fromEntries(new URLSearchParams(body.toString()));
      submissions.push(form);
      return html(page("Thanks", `<h1>Thanks ${form.name}</h1><p>${form.color} ${form.agree ?? "no"}</p>`));
    }
    if (url.pathname === "/upload") {
      uploads.push({ name: req.headers["x-name"], body: body.toString() });
      return res.end(`${req.headers["x-name"]} (${body.length} bytes)`);
    }
    if (url.pathname === "/download/report.txt") {
      return res
        .writeHead(200, { "content-disposition": 'attachment; filename="report.txt"' })
        .end("quarterly numbers\n");
    }
    if (url.pathname === "/redirect-private") {
      return res.writeHead(302, { location: `${secret()}redirected` }).end();
    }
    if (url.pathname === "/redirect-ok") return res.writeHead(302, { location: "/" }).end();
    if (url.pathname === "/basic") {
      return req.headers.authorization === `Basic ${Buffer.from("ada:pw").toString("base64")}`
        ? html(page("Basic", "<h1>Basic ok</h1>"))
        : res.writeHead(401, { "www-authenticate": 'Basic realm="x"' }).end("no");
    }
    if (url.pathname === "/echo-headers") return res.end(JSON.stringify(req.headers));
    const render = pages[url.pathname];
    return render
      ? html(render(), url.pathname === "/csp" ? { "content-security-policy": "default-src 'none'" } : {})
      : res.writeHead(404).end("not found");
  });
  await new Promise((resolve) => server.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    sessions,
    submissions,
    uploads,
    hits,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Stands in for a cloud metadata service or a router page: nothing may ever reach it. */
export async function startPrivateServer() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    res.setHeader("access-control-allow-origin", "*");
    res.end("PRIVATE SECRET");
  });
  server.on("upgrade", (req, socket) => {
    hits.push(`ws ${req.url}`);
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.2", resolve));
  return {
    url: `http://127.0.0.2:${server.address().port}/`,
    port: server.address().port,
    hits,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

if (process.argv[1] === import.meta.filename) {
  const site = await startSite({ port: Number(process.argv[2] ?? 0) });
  console.log(site.url);
}
