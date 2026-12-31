// Exercise the actual React composer and canvas against Vite's in-memory backend.
import assert from "node:assert/strict";
import { createServer } from "vite";

export async function checkCanvas(client, until) {
  const vite = await createServer({
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, open: false },
    logLevel: "error",
  });
  const evaluate = expression => client.evaluate(expression);
  const check = (expression, label) => until(() => evaluate(expression), label, 18000);
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  async function send(text) {
    await evaluate("document.querySelector('.composer-textarea').focus()");
    await client.send("Input.insertText", { text });
    await check("!!document.querySelector('.compose-send-single:not(:disabled)')", "ready to send");
    await click(".compose-send-single");
  }
  try {
    await vite.listen();
    const address = vite.httpServer.address();
    await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });
    await client.send("Page.navigate", { url: `http://127.0.0.1:${address.port}/` });
    await check("!!document.querySelector('.composer-textarea')", "preview bootstrap");
    // The mock provider only mutates memory. Never use the native IPC transport.
    await evaluate(`(async()=>{
      if ('__TAURI_INTERNALS__' in window) throw new Error("Expected browser preview");
      const { storeActions, getState } = await import("/src/ipc/store.ts");
      const mock = await import("/src/ipc/llmPreview.ts");
      const provider = mock.getLlmConfig().providers[0];
      const ticket = await mock.testLlmConnection(provider, "mock", provider.models[0].id);
      const config = await mock.saveLlmProvider(provider, "mock", ticket);
      storeActions.setLlmConfig(config);
      storeActions.startDraftThread("proj_ollie");
      storeActions.updateDraftThread({activeAgentId:"ollie",activeModelId:config.primary,executionMode:"plan"});
      window.lastTurn = () => getState().turnsByThread[getState().activeThreadId]?.at(-1);
    })()`);
    await check("!!document.querySelector('.composer-plus-trigger')", "built-in mock model");
    assert.equal(await evaluate(`Array.from(document.querySelectorAll('.composer-toolbar button')).some(b => /交互原型|Interactive prototype/i.test((b.textContent || '') + ' ' + (b.title || '') + ' ' + (b.getAttribute('aria-label') || '')))`), false, "composer toolbar must not render a prototype button");
    await send("生成远程控制交互原型");
    const select = ".proto-actions .prototype-devices:nth-of-type(1) button:nth-child(2)";
    await check(`!!document.querySelector("${select}:not(:disabled)")`, "canvas open");
    await check("!!document.querySelector('.header-proto-btn.is-active')", "header prototype toggle active");
    await click(".header-proto-btn");
    await check("!document.querySelector('.proto-panel') && !!document.querySelector('.header-proto-btn:not(.is-active)')", "canvas closed via header toggle");
    await click(".header-proto-btn");
    await check(`!!document.querySelector("${select}:not(:disabled)") && !!document.querySelector('.header-proto-btn.is-active')`, "canvas reopened via header toggle");
    const frame = await client.frame();
    await until(() => client.evaluate("!!document.querySelector('#pair')", frame), "demo loaded");
    await click(".proto-actions .prototype-devices:nth-of-type(2) button:nth-child(2)");
    await check("document.querySelector('.proto-actions .prototype-devices:nth-of-type(2) button:nth-child(2)')?.getAttribute('aria-pressed')==='true' && window.localStorage.getItem('ollie:protoCanvasDevice')==='tablet'", "tablet viewport active and persisted");
    await until(() => client.evaluate("innerWidth===768", frame), "tablet frame viewport");
    await click(".proto-actions .prototype-devices:nth-of-type(2) button:nth-child(1)");
    await check("document.querySelector('.proto-actions .prototype-devices:nth-of-type(2) button:nth-child(1)')?.getAttribute('aria-pressed')==='true' && document.querySelector('.proto-panel iframe')?.offsetWidth===1100", "desktop viewport restored");
    await until(() => client.evaluate("innerWidth===1100", frame), "desktop frame viewport");
    await click(select);
    await until(() => client.evaluate("document.documentElement.hasAttribute('data-ollie-picking')", frame), "pick mode");
    await evaluate("new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))");
    await client.evaluate("new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))", frame);
    const point = await client.evaluate(`(()=>{
      const r=document.querySelector('#pair').getBoundingClientRect();
      return {x:r.left+r.width/2,y:r.top+r.height/2};
    })()`, frame);
    const outer = await evaluate(`(()=>{
      const f=document.querySelector('.proto-panel iframe'), r=f.getBoundingClientRect();
      return {x:r.left,y:r.top,scale:r.width/f.offsetWidth};
    })()`);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await client.send("Input.dispatchMouseEvent", {
        type, x: outer.x + point.x * outer.scale, y: outer.y + point.y * outer.scale,
        button: "left", clickCount: 1,
      });
    }
    await check("document.querySelector('.proto-reference')?.title==='button#pair'", "scaled pointer selection");
    assert.equal(await client.evaluate("document.querySelector('dialog').open", frame), false);
    assert.equal(await evaluate("lastTurn().seq"), 1);
    await send("这里改成深色");
    await check("document.querySelector('.proto-title select')?.value==='2'", "V2");
    assert.match(await evaluate("lastTurn().prompt"), /"version":1,"device":"desktop","selector":"button#pair"/);
    await check("!!document.querySelector('.proto-sent') && !document.querySelector('.proto-reference')", "selection consumed");
    await click(".proto-actions > button:last-child");
    await check("document.querySelectorAll('.proto-views iframe').length===2", "compare");
    await evaluate(`window.copiedHtml=null;Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async t=>{window.copiedHtml=t;}}});`);
    await evaluate(`document.querySelector('.proto-actions button[title*="源码"], .proto-actions button[title*="Source"]').click()`);
    await check("!!document.querySelector('.proto-diff') && document.querySelectorAll('.proto-diff-line.is-add').length>0 && !!document.querySelector('.proto-diff-stats')", "compare HTML diff");
    await click(".proto-source-bar button:last-of-type");
    await check("typeof window.copiedHtml==='string' && window.copiedHtml.includes('<html')", "copy source HTML");
    await evaluate(`document.querySelector('.proto-actions button[title*="源码"], .proto-actions button[title*="Source"]').click()`);
    await click(".proto-actions > button:last-child");
    await evaluate(`(()=>{
      const el=document.querySelector('.proto-title select');
      el.value="1"; el.dispatchEvent(new Event("change",{bubbles:true}));
    })()`);
    await check("!!document.querySelector('.proto-bottom button:first-of-type:not(:disabled)')", "restore");
    await click(".proto-bottom button:first-of-type");
    await click(".proto-hint .btn-primary");
    await check("document.querySelector('.proto-title select')?.value==='3'", "restored version");
    await check("!!document.querySelector('.proto-panel iframe') && !document.querySelector('.proto-panel .prototype-loading')", "restore ready");
    await evaluate(`document.querySelector('button[aria-label="重命名原型"], button[aria-label="Rename prototype"]').click()`);
    await check("!!document.querySelector('.proto-rename-input')", "rename input open");
    await evaluate(`(()=>{
      const input=document.querySelector('.proto-rename-input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'远程控制面板');
      input.dispatchEvent(new Event('input',{bubbles:true}));
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
    })()`);
    await check("document.querySelector('.proto-title strong')?.textContent==='远程控制面板'", "renamed title");
    await evaluate(`window.saved={};HTMLAnchorElement.prototype.click=function(){window.saved[this.download]=this.href}`);
    for (const [index, extension] of [[1,"html"],[2,"png"]]) {
      await click(`.proto-bottom button:nth-of-type(${index})`);
      await check(`!!saved['远程控制面板-v3.${extension}']`, extension + " export");
    }
    assert.deepEqual(await evaluate(`(async()=>{
      const image = new Image(); image.src=saved['远程控制面板-v3.png']; await image.decode();
      return [image.naturalWidth,image.naturalHeight];
    })()`), [1100,720]);
    const html = await evaluate("fetch(saved['远程控制面板-v3.html']).then(r=>r.text())");
    assert.ok(html.includes('sandbox="allow-scripts"') && !html.includes('id="pair"'));
    await click(".proto-bottom button:last-child");
    await check("document.querySelector('.composer-textarea').innerText.includes('read_prototype')", "implementation draft");
    await check("!!document.querySelector('.proto-hint .btn-primary')", "plan-mode upgrade hint");
    assert.equal(await evaluate("lastTurn().seq"), 2);
    await evaluate(`document.querySelector('button[aria-label="删除原型"], button[aria-label="Delete prototype"]').click()`);
    await check("!!document.querySelector('.proto-hint.is-danger .btn-danger')", "delete confirm visible");
    await click(".proto-hint.is-danger .btn-danger");
    await check("!document.querySelector('.proto-panel') && !document.querySelector('.header-proto-btn')", "prototype deleted");
    console.log("PASS: split canvas, header toggle, tablet viewport, scoped pick, follow-up, compare & HTML diff, copy source, restore, rename, slugified HTML/PNG export, implementation draft & delete");
  } finally {
    await vite.close();
  }
}
