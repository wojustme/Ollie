// Offline Chromium regression. Uses a fresh profile, loopback fixtures, and CDP;
// no user browser, credentials, model service, npm dependency or real device.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCanvas } from "./check-prototype-canvas.mjs";
import { prototypeFixture } from "../src/prototypes/fixture.ts";

const browser = process.env.OLLIE_TEST_BROWSER ?? [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
].find(existsSync);
if (!browser) throw new Error("Set OLLIE_TEST_BROWSER to an installed Chromium/Chrome executable.");
const policy = JSON.parse(readFileSync(new URL("../src/prototypes/policy.json", import.meta.url), "utf8"));
const runner = readFileSync(new URL("../public/prototype-frame.html", import.meta.url));
const leaks = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await wait(30);
  }
  throw new Error(`Timed out: ${label}`);
}

const harness = `
window.previewMessages=[];
window.hostSecret='must-stay-in-host';
window.mountPrototype=(html)=>{
  document.querySelector('iframe')?.remove();
  window.previewMessages=[];
  const frame=document.createElement('iframe');
  frame.sandbox='allow-scripts';
  frame.title='Mock interactive prototype';
  frame.style='width:1100px;height:780px;border:0;background:white';
  frame.referrerPolicy='no-referrer';
  const channel=new MessageChannel();
  window.prototypePort=channel.port1;
  let seq=0;
  const pending=new Map();
  channel.port1.onmessage=e=>{
    if(e.data?.type==='pixels'){
      const resolve=pending.get(e.data.request);
      pending.delete(e.data.request);
      resolve?.(e.data);
    }
  };
  window.capturePrototype=()=>new Promise((resolve,reject)=>{
    const req=++seq;
    const timer=setTimeout(()=>{pending.delete(req);reject(new Error('capture timeout'));},5000);
    pending.set(req,data=>{clearTimeout(timer);resolve(data);});
    channel.port1.postMessage({type:'capture',request:req});
  });
  let sent=false;
  const init=()=>{
    if(sent)return;
    sent=true;
    frame.contentWindow.postMessage({type:'ollie-prototype-init',session:'fixture-session',html},'*',[channel.port2]);
  };
  window.onmessage=e=>{
    if(e.source!==frame.contentWindow)return;
    if(e.data?.type==='ollie-prototype-ready')init();
    if(e.data?.session==='fixture-session')window.previewMessages.push(e.data);
  };
  frame.onload=init;
  frame.src='/prototype-frame.html';
  document.body.append(frame);
};`;
let origin;
const server = createServer((req, res) => {
  if (req.url?.startsWith("/leak")) {
    leaks.push(req.url);
    res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" }).end("leaked");
  } else if (req.url === "/prototype-frame.html") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": policy.csp,
      "Permissions-Policy": policy.permissionsPolicy, "Referrer-Policy": "no-referrer",
      "X-DNS-Prefetch-Control": "off", "Cache-Control": "no-store",
    }).end(runner);
  } else if (req.url === "/harness.js") {
    res.writeHead(200, { "Content-Type": "text/javascript" }).end(harness);
  } else if (req.url === "/") {
    // In particular: NO unsafe-inline on the privileged parent script policy.
    res.writeHead(200, {
      "Content-Type": "text/html",
      "Content-Security-Policy": `default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; frame-src ${origin}/prototype-frame.html;`,
    }).end('<!doctype html><html><head><title>Ollie prototype regression</title><script src="/harness.js" defer></script></head><body style="margin:0;background:#f6f5f0"></body></html>');
  } else res.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
origin = `http://127.0.0.1:${server.address().port}`;
const profile = mkdtempSync(join(tmpdir(), "ollie-prototype-browser-"));
const child = spawn(browser, [
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
  "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--disable-component-update", "--disable-sync", "--disable-extensions",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  "--window-size=1160,900", "about:blank",
], { stdio: "ignore" });
let client;

class Cdp {
  pending = new Map();
  contexts = new Map();
  sequence = 0;
  constructor(socket) {
    this.socket = socket;
    socket.addEventListener("message", e => {
      const message = JSON.parse(e.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) pending?.reject(new Error(JSON.stringify(message.error)));
        else pending?.resolve(message.result);
      } else if (message.method === "Runtime.executionContextCreated") {
        const context = message.params.context;
        this.contexts.set(`${message.sessionId ?? ""}:${context.id}`, { ...context, sessionId: message.sessionId });
      } else if (message.method === "Runtime.executionContextsCleared") {
        for (const [key, context] of this.contexts) {
          if (context.sessionId === message.sessionId) this.contexts.delete(key);
        }
      } else if (message.method === "Target.attachedToTarget") {
        void this.send("Runtime.enable", {}, message.params.sessionId);
      } else if (message.method === "Target.detachedFromTarget") {
        for (const [key, context] of this.contexts) {
          if (context.sessionId === message.params.sessionId) this.contexts.delete(key);
        }
      }
    });
  }
  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  async evaluate(expression, context) {
    const result = await this.send("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: true, ...(context ? { contextId: context.id } : {}),
    }, context?.sessionId);
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }
  async frame() {
    return until(async () => {
      const tree = await this.send("Page.getFrameTree");
      const id = tree.frameTree.childFrames?.[0]?.frame.id;
      // Chromium isolates opaque sandbox frames in a separate target, which
      // need not appear in the parent's Page.getFrameTree.
      return [...this.contexts.values()].filter(c => c.auxData?.isDefault &&
        (c.auxData?.frameId === id || c.sessionId)).at(-1);
    }, "sandbox execution context").catch(async error => {
      throw new Error(`${error.message}\n${JSON.stringify(await this.send("Page.getFrameTree"))}\n${JSON.stringify([...this.contexts.values()])}`);
    });
  }
}

try {
  const portFile = join(profile, "DevToolsActivePort");
  await until(() => existsSync(portFile), "fresh browser");
  const port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
  const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
  const socket = new WebSocket(pages.find(p => p.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener("open", resolve); socket.addEventListener("error", reject); });
  client = new Cdp(socket);
  await client.send("Page.enable");
  await client.send("Runtime.enable");
  await client.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await client.send("Page.navigate", { url: origin });
  await until(() => client.evaluate("typeof window.mountPrototype==='function'"), "harness");
  const mount = async html => {
    await client.evaluate(`window.mountPrototype(${JSON.stringify(html)})`);
    await until(() => client.evaluate("window.previewMessages.some(m=>m.kind==='rendered')"), "prototype rendered");
    return client.frame();
  };
  let frame = await mount(prototypeFixture());
  assert.equal(await client.evaluate("document.querySelector('h1').textContent", frame), "远程控制");
  assert.deepEqual(await client.evaluate(`(() => {
    let host=false,storage=false;
    try { host=!!parent.hostSecret; } catch {}
    try { storage=!!localStorage; } catch {}
    return {host,storage,ipc:typeof window.__TAURI_INTERNALS__,rtc:typeof RTCPeerConnection};
  })()`, frame), { host: false, storage: false, ipc: "undefined", rtc: "undefined" });
  await client.evaluate("document.getElementById('pair').click()", frame);
  assert.equal(await client.evaluate("document.getElementById('permissions').open", frame), true);
  await client.evaluate("document.getElementById('messages').checked=true;document.getElementById('confirm').click()", frame);
  assert.match(await client.evaluate("document.getElementById('device-status').textContent", frame), /已连接.*可发送/);
  await client.evaluate("document.querySelector('iframe').style.width='390px'");
  await until(() => client.evaluate("innerWidth===390", frame), "phone viewport resize");
  assert.equal(await client.evaluate("innerWidth", frame), 390);
  assert.equal(await client.evaluate("getComputedStyle(document.querySelector('.mobile-nav')).display", frame), "flex");
  await client.evaluate("document.querySelector('[data-scene=approval]').click();document.getElementById('approve').click()", frame);
  assert.match(await client.evaluate("document.getElementById('approval-note').textContent", frame), /没有执行任何命令/);
  console.log("PASS: actual inline JS, pairing dialog, state changes, phone layout and mock approval");

  frame = await mount(prototypeFixture());
  assert.match(await client.evaluate("document.getElementById('device-status').textContent", frame), /未配对/);
  const screenshot = process.argv.find(a => a.startsWith("--screenshot="))?.slice("--screenshot=".length);
  if (screenshot) {
    const capture = await client.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(screenshot, Buffer.from(capture.data, "base64"));
    console.log(`Screenshot: ${screenshot}`);
  }
  await client.evaluate(`(() => {
    const url=${JSON.stringify(origin + "/leak")};
    fetch(url+'?fetch').catch(()=>{});
    new Image().src=url+'?image';
    const script=document.createElement('script');script.src=url+'?script';document.body.append(script);
    const style=document.createElement('style');style.textContent='@import url("'+url+'?css");';document.head.append(style);
    const nested=document.createElement('iframe');nested.src=url+'?frame';document.body.append(nested);
    const socket=()=>new WebSocket(url.replace('http:','ws:')+'?websocket');try{socket()}catch{}
    try{new Worker(URL.createObjectURL(new Blob(["fetch('"+url+"?worker')"],{type:'text/javascript'})))}catch{}
    try{window.open(url+'?popup')}catch{}
    try{top.location.href=url+'?top'}catch{}
  })()`, frame);
  await wait(300);
  assert.deepEqual(leaks, []);
  assert.equal(await client.evaluate("location.href"), origin + "/");
  assert.ok(await client.evaluate("window.previewMessages.some(m=>m.kind==='blocked')"));
  console.log("PASS: no host/storage/IPC/WebRTC access; fetch, images, scripts, CSS, workers, frames and popups blocked");

  for (const navigation of [
    "location.href=URL",
    "const a=document.createElement('a');a.href=URL;a.textContent='go';document.body.append(a);a.click()",
    "const form=document.createElement('form');form.action=URL;document.body.append(form);form.submit()",
    "const meta=document.createElement('meta');meta.httpEquiv='refresh';meta.content='0;url='+URL;document.head.append(meta)",
  ]) {
    frame = await mount(prototypeFixture());
    await client.evaluate(`(() => {const URL=${JSON.stringify(origin + "/leak?navigation")};${navigation}})()`, frame);
    await wait(200);
    assert.deepEqual(leaks, [], `navigation escaped: ${navigation}`);
  }
  console.log("PASS: child self-navigation, links, forms and meta-refresh cannot leave the preview endpoint");

  const scrollAndCanvasHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:#ffffff}
    .spacer{height:920px;background:#ffffff}
    .bottom{height:780px;background:#1e40af;padding:40px;box-sizing:border-box}
    canvas{display:block;width:240px;height:120px}
  </style></head><body>
    <div class="spacer"></div>
    <div class="bottom"><canvas id="chart" width="240" height="120"></canvas></div>
    <script>
      const c=document.getElementById('chart');
      const ctx=c.getContext('2d');
      ctx.fillStyle='#dc2626';
      ctx.fillRect(0,0,240,120);
    </script>
  </body></html>`;
  frame = await mount(scrollAndCanvasHtml);
  if (frame.sessionId) {
    await client.send("Emulation.setDeviceMetricsOverride", { width: 1100, height: 780, deviceScaleFactor: 2, mobile: false }, frame.sessionId).catch(() => {});
  }
  const dpr = await client.evaluate("Math.min(2, Math.max(1, Math.round(window.devicePixelRatio || 1)))", frame);
  await client.evaluate("window.scrollTo(0, 920)", frame);
  await until(() => client.evaluate("window.scrollY >= 900", frame), "scrolled prototype");
  const snap = await client.evaluate(`(async()=>{
    const res = await window.capturePrototype();
    if (res.error || !res.pixels) throw new Error('snapshot failed');
    const bytes = new Uint8Array(res.pixels);
    let blue = 0, red = 0;
    for (let i = 0; i < bytes.length; i += 4) {
      const r = bytes[i], g = bytes[i + 1], b = bytes[i + 2];
      if (b > 140 && r < 60 && g < 100) blue++;
      if (r > 180 && g < 70 && b < 70) red++;
    }
    return { width: res.width, height: res.height, blue, red };
  })()`);
  assert.deepEqual([snap.width, snap.height], [1100 * dpr, 780 * dpr]);
  assert.ok(snap.blue > 100000 * dpr * dpr, `expected scrolled bottom blue pixels, got ${snap.blue}`);
  assert.ok(snap.red > 15000 * dpr * dpr, `expected rasterized canvas red pixels, got ${snap.red}`);
  console.log(`PASS: ${dpr}x PNG snapshot preserves scrolled viewport and live <canvas> content`);

  await checkCanvas(client, until);
  console.log("All prototype browser checks passed. No real model or service was contacted.");
} finally {
  client?.socket.close();
  child.kill("SIGTERM");
  await Promise.race([new Promise(resolve => child.once("exit", resolve)), wait(2000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
