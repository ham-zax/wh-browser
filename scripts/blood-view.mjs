#!/usr/bin/env node
// Live window for a headless Blood Browser tab.
// Usage: wh-browser view [tab-id] [--profile NAME] [--no-window]
// Streams the page into a local Chrome app window and sends clicks and keys back.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const profileAt = args.indexOf('--profile');
const profile = profileAt < 0 ? 'default' : args.splice(profileAt, 2)[1];
const showWindow = !args.includes('--no-window');
const wanted = args.find(arg => !arg.startsWith('--'));
const state = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
const portFile = path.join(state, 'mcp-dev-bridge', 'bloodbrowser', 'profiles', profile, 'DevToolsActivePort');
let port;
let tabs;
try {
  port = readFileSync(portFile, 'utf8').split('\n')[0];
  tabs = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter(item => item.type === 'page');
} catch {
  throw new Error('Blood Browser is not running; first run: wh-browser open --backend bloodbrowser <url>');
}
const tab = wanted ? tabs.find(item => item.id === wanted) : tabs[0];
if (!tab) throw new Error('Blood Browser tab not found');

const cdp = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${tab.id}`);
const viewers = new Set();
let lastFrame;
let nextId = 0;
const send = (method, params = {}) => cdp.send(JSON.stringify({ id: ++nextId, method, params }));
const publish = data => { for (const viewer of viewers) viewer.write(`data: ${JSON.stringify(data)}\n\n`); };
cdp.addEventListener('message', event => {
  const { method, params } = JSON.parse(event.data);
  if (method === 'Page.screencastFrame') {
    send('Page.screencastFrameAck', { sessionId: params.sessionId });
    lastFrame = { frame: params.data };
    publish(lastFrame);
  }
});
await new Promise((resolve, reject) => { cdp.onopen = resolve; cdp.onerror = () => reject(new Error('could not connect to Blood Browser')); });
cdp.addEventListener('close', () => { publish({ closed: true }); setTimeout(() => process.exit(0), 300); });
send('Page.enable');
send('Page.startScreencast', { format: 'jpeg', quality: 85 });

// The window may only send input and basic navigation.
const ALLOWED = new Set(['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Page.navigate', 'Page.reload']);
const HTML = `<!doctype html><meta charset=utf-8><title>Blood Browser</title><style>
body{margin:0;height:100vh;display:flex;flex-direction:column;background:#222;font:14px system-ui;color:#eee}
form{display:flex;gap:6px;padding:6px}input{flex:1;padding:5px 9px;border:0;border-radius:6px}
#v{flex:1;min-height:0;object-fit:contain;object-position:top;outline:0}</style>
<form id=f><button type=button id=r title=Reload>&#8635;</button><input id=u aria-label=Address placeholder="Address"></form><img id=v tabindex=0 draggable=false alt="Live page">
<script>
const v=document.querySelector('#v'),u=document.querySelector('#u');
let queue=Promise.resolve();
const s=(method,params={})=>queue=queue.then(()=>fetch('input',{method:'POST',body:JSON.stringify({method,params})})).catch(()=>{});
new EventSource('frames').onmessage=e=>{const d=JSON.parse(e.data);if(d.closed)document.title='Blood Browser (closed)';else v.src='data:image/jpeg;base64,'+d.frame};
const mod=e=>(e.altKey?1:0)|(e.ctrlKey?2:0)|(e.metaKey?4:0)|(e.shiftKey?8:0);
const at=e=>{const r=v.getBoundingClientRect(),k=Math.min(r.width/v.naturalWidth,r.height/v.naturalHeight);return{x:(e.clientX-r.left-(r.width-v.naturalWidth*k)/2)/k,y:(e.clientY-r.top)/k,modifiers:mod(e)}};
const B=['left','middle','right'];
v.onmousedown=e=>{e.preventDefault();v.focus();s('Input.dispatchMouseEvent',{type:'mousePressed',button:B[e.button],clickCount:e.detail||1,...at(e)})};
v.onmouseup=e=>s('Input.dispatchMouseEvent',{type:'mouseReleased',button:B[e.button],clickCount:e.detail||1,...at(e)});
let moved=0;v.onmousemove=e=>{if(Date.now()-moved>40){moved=Date.now();s('Input.dispatchMouseEvent',{type:'mouseMoved',button:e.buttons&1?'left':'none',...at(e)})}};
v.addEventListener('wheel',e=>{e.preventDefault();s('Input.dispatchMouseEvent',{type:'mouseWheel',deltaX:e.deltaX,deltaY:e.deltaY,...at(e)})},{passive:false});
v.oncontextmenu=e=>e.preventDefault();
const key=type=>e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='v')return;e.preventDefault();
const text=type==='keyDown'&&!e.ctrlKey&&!e.metaKey?(e.key==='Enter'?'\\r':e.key.length===1?e.key:undefined):undefined;
s('Input.dispatchKeyEvent',{type,key:e.key,code:e.code,windowsVirtualKeyCode:e.keyCode,modifiers:mod(e),text})};
v.onkeydown=key('keyDown');v.onkeyup=key('keyUp');
document.onpaste=e=>{if(document.activeElement===u)return;e.preventDefault();s('Input.insertText',{text:e.clipboardData.getData('text')})};
document.querySelector('#r').onclick=()=>s('Page.reload');
document.querySelector('#f').onsubmit=e=>{e.preventDefault();s('Page.navigate',{url:/^https?:/.test(u.value)?u.value:'https://'+u.value});v.focus()};
</script>`;

// The random path keeps other local pages from sending input.
const root = `/${randomUUID()}/`;
let idle;
const server = http.createServer(async (req, res) => {
  if (req.headers.host !== `127.0.0.1:${server.address().port}`) return res.writeHead(403).end();
  if (req.url === root) return res.writeHead(200, { 'content-type': 'text/html', 'referrer-policy': 'no-referrer' }).end(HTML);
  if (req.url === `${root}frames`) {
    clearTimeout(idle);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    viewers.add(res);
    if (lastFrame) res.write(`data: ${JSON.stringify(lastFrame)}\n\n`);
    req.on('close', () => {
      viewers.delete(res);
      if (!viewers.size) idle = setTimeout(() => process.exit(0), 10000);
    });
    return;
  }
  if (req.url === `${root}input` && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { method, params } = JSON.parse(body);
    if (!ALLOWED.has(method)) return res.writeHead(400).end();
    send(method, params);
    return res.writeHead(204).end();
  }
  res.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}${root}`;

// Fast stops after 30 idle minutes, so keep it running while the window is open.
const cli = path.join(import.meta.dirname, 'wh-browser.cjs');
setInterval(() => {
  if (viewers.size) execFile(process.execPath, [cli, 'fast', 'observe', JSON.stringify({ scope: 'tabs', browser_target: 'linux', browser_backend: 'bloodbrowser', browser_profile: profile })], () => {});
}, 5 * 60 * 1000);

if (showWindow) {
  const chrome = [
    '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
    '/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome'
  ].find(existsSync);
  if (!chrome) throw new Error(`No Chrome found; open ${url} yourself`);
  spawn(chrome, [`--app=${url}`, '--window-size=1300,900'], { detached: true, stdio: 'ignore', cwd: chrome.startsWith('/mnt/c') ? '/mnt/c' : undefined }).unref();
}
console.log(url);
