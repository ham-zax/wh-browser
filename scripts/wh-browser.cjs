#!/usr/bin/env node
// Public launcher: bin/wh-browser. The daemon keeps managed runtimes alive between calls.
// Usage: wh-browser <fast|devtools|daily> tools        (tool names + arg names)
//        wh-browser <fast|devtools|daily> schema <tool> (full input schema)
//        wh-browser <fast|devtools|daily> <tool> ['<json>'|-] (- = read JSON from stdin)
//        wh-browser <fast|devtools|all> stop           (stop daemon(s); daily has none)
//        wh-browser status                             (running daemons)
//        wh-browser profile list|add|remove ...        (manage CloakBrowser profiles)
//        wh-browser proxy set <profile> <url|off>      (set or clear profile proxy)
//        wh-browser open|login [--windows] [--backend chrome|patchright|cloakbrowser|bloodbrowser] [--swap] [profile] [url]
//        wh-browser read [--full] [--links] [--browser] [profile] <url>  (page text; picks the fastest way that works)
//        wh-browser view [--profile NAME] [tab]        (live window for a Blood Browser tab)
//        wh-browser swap [--linux|--windows] <profile> <patchright|cloakbrowser> [url]
//        wh-browser handoff <profile> <windows|linux> [--backend patchright|cloakbrowser] [--from-backend ...] [--url URL] [--close-source] [--swap]
const { spawn, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(path.dirname(fs.realpathSync(__filename)), "..");
const P = process.env.WH_PROVIDERS || path.join(ROOT, "providers");
const STATE_HOME = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
const CONFIG_DIR = path.join(os.homedir(), ".config", "mcp-dev-bridge");
const BROWSER_FAST_CONFIG = path.join(CONFIG_DIR, "browser-fast.json");
const CLOAK_PROFILES_DIR = path.join(STATE_HOME, "mcp-dev-bridge", "cloakbrowser", "profiles");
const PATCHRIGHT_PROFILES_DIR = path.join(STATE_HOME, "mcp-dev-bridge", "patchright", "profiles");
const LOCAL_SERVERS_FILE = path.join(CONFIG_DIR, "local-servers.json");
const OWNER_GUI_ENV_FILE = process.env.MCP_OWNER_ENV_FILE || path.join(CONFIG_DIR, "owner", "gui.env");
const BROWSE_BIN = process.env.WH_BROWSE_BIN || path.join(os.homedir(), ".local", "bin", "browse");

const IDLE_MS = Number(process.env.WH_BROWSER_IDLE_MS || 30 * 60 * 1000);
const CALL_TIMEOUT_MS = 15 * 60 * 1000;
const PROFILE_RE = /^[A-Za-z0-9._-]+$/;

function safeRead(file) {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}

function isWslHost() {
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  return /microsoft|wsl/i.test(safeRead("/proc/sys/kernel/osrelease"));
}

function parseEnvFile(file) {
  const out = {};
  const text = safeRead(file);
  if (!text) return out;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

function localServerEnv(serverName) {
  const text = safeRead(LOCAL_SERVERS_FILE);
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    const env = parsed?.mcpServers?.[serverName]?.env;
    return env && typeof env === "object" && !Array.isArray(env) ? env : {};
  } catch {
    return {};
  }
}

function buildDaemonEnv(tier) {
  const serverName = tier === "fast" ? "browser-fast" : "browser-devtools";
  const wsl = isWslHost();
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const defaults = wsl
    ? {
        XDG_RUNTIME_DIR: `/run/user/${uid}`,
        WAYLAND_DISPLAY: "wayland-0",
        DISPLAY: ":0",
        PULSE_SERVER: "unix:/mnt/wslg/PulseServer",
        GALLIUM_DRIVER: "d3d12",
      }
    : {
        XDG_RUNTIME_DIR: `/run/user/${uid}`,
        DISPLAY: ":99",
      };
  const ownerGuiEnv = wsl ? parseEnvFile(OWNER_GUI_ENV_FILE) : {};
  const configuredEnv = localServerEnv(serverName);
  // Precedence: explicit caller process.env > local-servers.json > owner gui.env > host defaults.
  // The daemon child runs the real provider directly (never recursively proxying back to itself).
  return { ...defaults, ...ownerGuiEnv, ...configuredEnv, ...process.env, MCP_BROWSER_FAST_DIRECT: "1" };
}

const RUNTIME_DIR = process.env.XDG_RUNTIME_DIR || `/run/user/${typeof process.getuid === "function" ? process.getuid() : 1000}`;
const RUN = path.join(RUNTIME_DIR, "wh-browser");
const servers = {
  fast: { dir: "browser-fast" },
  devtools: { dir: "browser" },
};
const sock = (tier) => path.join(RUN, `${tier}.sock`);
const startLock = (tier) => path.join(RUN, `${tier}.start.lock`);

const { identity, matches, mismatch, probe: probeSocket } = require("../lib/daemon-identity.cjs");

// ---------- daemon: owns one MCP server child, serves newline-JSON requests on a socket
async function daemon(tier) {
  if (await probeSocket(sock(tier))) {
    if (process.send) process.send("ready");
    process.exit(0);
  }
  const srv = servers[tier];
  const child = spawn(process.execPath, [`${P}/${srv.dir}/server.mjs`], {
    env: buildDaemonEnv(tier), stdio: ["pipe", "pipe", "ignore"]
  });
  const pending = new Map(); let buf = ""; let id = 0;
  child.stdout.on("data", (d) => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith("{")) continue;
      try { const m = JSON.parse(line); if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch {}
    }
  });
  const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
  const req = (method, params) => new Promise((res) => {
    const n = ++id; pending.set(n, res); send({ jsonrpc: "2.0", id: n, method, params });
  });
  let idle, killTimer, activeCalls = 0;
  const clients = new Set();
  const stoppingClients = new Set();
  // Keep the socket bound while the provider closes managed browsers. Otherwise
  // another CLI can start a replacement against a profile still being closed.
  const shutdown = () => {
    if (killTimer) return;
    clearTimeout(idle);
    killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.kill("SIGTERM");
  };
  const touch = () => {
    clearTimeout(idle);
    if (server.listening && !killTimer && !activeCalls) idle = setTimeout(shutdown, IDLE_MS);
  };
  child.once("exit", (code, signal) => {
    clearTimeout(idle);
    clearTimeout(killTimer);
    server.close();
    const clean = killTimer && code === 0;
    process.exitCode = clean ? 0 : 1;
    const reply = clean ? {} : { error: { message: `${tier} provider exited during shutdown (${signal || code})` } };
    for (const c of clients) {
      if (stoppingClients.has(c)) c.end(JSON.stringify(reply) + "\n");
      else c.destroy();
    }
  });
  process.on("SIGTERM", shutdown);

  const ready = req("initialize", { protocolVersion: "2025-06-18", capabilities: {},
    clientInfo: { name: "wh-browser", version: "2" } })
    .then(() => send({ jsonrpc: "2.0", method: "notifications/initialized" }));

  const server = net.createServer((c) => {
    clients.add(c);
    c.once("close", () => { clients.delete(c); stoppingClients.delete(c); });
    let data = "";
    c.on("error", () => {});
    c.on("data", async (d) => {
      data += d;
      let idx;
      while ((idx = data.indexOf("\n")) >= 0) {
        const line = data.slice(0, idx);
        data = data.slice(idx + 1);
        if (!line.trim()) continue;
        touch();
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (err) {
          if (!c.destroyed) c.end(JSON.stringify({ error: { code: -32700, message: err.message } }) + "\n");
          return;
        }
        const { method, params } = parsed;
        if (method === "ping") {
          c.end(JSON.stringify({ ok: true, ...identity }) + "\n");
          return;
        }
        if (!matches(parsed)) {
          c.end(JSON.stringify({ error: { message: mismatch } }) + "\n");
          return;
        }
        if (method === "shutdown") {
          stoppingClients.add(c);
          return shutdown();
        }
        if (killTimer) return c.end(JSON.stringify({ error: { message: "WH Browser is stopping" } }) + "\n");
        // One request per socket. Only the daemon knows the child's JSON-RPC id.
        c.removeAllListeners("data");
        activeCalls++;
        touch();
        const requestId = ++id;
        let finished = false;
        const finish = () => {
          if (finished) return false;
          finished = true;
          pending.delete(requestId);
          activeCalls--;
          touch();
          return true;
        };
        c.once("close", () => {
          const sent = pending.has(requestId);
          if (finish() && sent && server.listening && !killTimer) {
            send({ jsonrpc: "2.0", method: "notifications/cancelled",
              params: { requestId, reason: "client disconnected" } });
          }
        });
        await ready;
        if (finished || c.destroyed || killTimer) return;
        pending.set(requestId, reply => {
          if (finish() && !c.destroyed) c.end(JSON.stringify(reply) + "\n");
        });
        send({ jsonrpc: "2.0", id: requestId, method, params });
        return;
      }
    });
  });
  try { fs.unlinkSync(sock(tier)); } catch {}
  server.listen(sock(tier), () => { touch(); if (process.send) process.send("ready"); });
}

// ---------- client
function call(tier, method, params) {
  return new Promise((resolve, reject) => {
    const c = net.connect(sock(tier)); let out = "";
    c.setTimeout(CALL_TIMEOUT_MS, () => { c.destroy(); reject(new Error("call timed out")); });
    c.on("connect", () => c.write(JSON.stringify({ method, params, ...identity }) + "\n"));
    c.on("data", (d) => (out += d));
    c.on("end", () => { try { resolve(JSON.parse(out)); } catch (e) { reject(e); } });
    c.on("error", reject);
  });
}
const alive = (tier) => probeSocket(sock(tier));
async function acquireStartLock(tier) {
  const lockDir = startLock(tier);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      return () => { try { fs.rmdirSync(lockDir); } catch {} };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockDir);
        if (Date.now() - stat.mtimeMs > 15000) {
          fs.rmdirSync(lockDir);
          continue;
        }
      } catch {}
      if (await alive(tier)) return null;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  return () => {};
}
async function ensure(tier) {
  if (await alive(tier)) return;
  fs.mkdirSync(RUN, { recursive: true, mode: 0o700 });
  const release = await acquireStartLock(tier);
  if (release === null) return;
  try {
    if (await alive(tier)) return;
    await new Promise((res, rej) => {
      const d = spawn(process.execPath, [__filename, "__daemon", tier],
        { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
      d.once("message", () => { d.disconnect(); d.unref(); res(); });
      d.once("exit", (code) => rej(new Error(`daemon for ${tier} exited (${code})`)));
    });
  } finally {
    release();
  }
}

// ---------- profile + proxy config helpers
function validProfileName(name) {
  if (!name || name.length > 64 || name === "." || name === ".." || !PROFILE_RE.test(name)) {
    throw new Error(`Invalid profile name: ${name}`);
  }
  return name;
}

function readBrowserFastConfig() {
  if (!fs.existsSync(BROWSER_FAST_CONFIG)) {
    return {
      version: 2,
      linux: { browser: "patchright", profile: "default" },
      patchright: { profiles: { default: { headless: false, humanize: true, humanPreset: "default", channel: "chrome" } } },
      cloakbrowser: { profiles: { "x-main": { headless: false, humanize: true } } },
    };
  }
  return JSON.parse(fs.readFileSync(BROWSER_FAST_CONFIG, "utf8"));
}

function writeBrowserFastConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const tmp = path.join(CONFIG_DIR, `.browser-fast.json.tmp.${process.pid}.${randomUUID()}`);
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, BROWSER_FAST_CONFIG);
}

function redactProxy(proxy) {
  if (!proxy) return null;
  if (typeof proxy === "string") {
    try {
      const u = new URL(proxy);
      if (u.username || u.password) { u.username = "***"; u.password = "***"; }
      return u.toString();
    } catch { return "<configured>"; }
  }
  if (typeof proxy === "object") {
    return {
      server: proxy.server,
      ...(proxy.bypass ? { bypass: proxy.bypass } : {}),
      ...(proxy.username ? { auth: true } : {}),
    };
  }
  return "<configured>";
}

async function profileLiveStatus(name, profilesDir = CLOAK_PROFILES_DIR) {
  const dir = path.join(profilesDir, name);
  const portFile = path.join(dir, "DevToolsActivePort");
  if (!fs.existsSync(portFile)) return "stopped";
  const [rawPort] = safeRead(portFile).trim().split(/\r?\n/);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "stale";
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(300) });
    if (!res.ok) return "stale";
    let owner = null;
    try {
      const m = JSON.parse(safeRead(path.join(dir, ".wh-browser-session.json")));
      if (m?.port === port && m?.backend) owner = m.backend;
    } catch {}
    return owner ? `running:${owner}:${port}` : `running:${port}`;
  } catch {
    return "stopped";
  }
}

async function handleProfileCommand(args) {
  const [sub, name, ...rest] = args;
  if (sub === "list") {
    const cfg = readBrowserFastConfig();
    if (cfg.version !== 2) {
      console.log(JSON.stringify({ version: cfg.version, linux: cfg.linux }, null, 2));
      return;
    }
    const sharedNames = new Set([
      ...Object.keys(cfg.cloakbrowser?.profiles || {}),
      ...Object.keys(cfg.patchright?.profiles || {})
    ]);
    for (const dir of [CLOAK_PROFILES_DIR, PATCHRIGHT_PROFILES_DIR]) {
      try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory() && PROFILE_RE.test(entry.name)) sharedNames.add(entry.name);
        }
      } catch {}
    }
    const profiles = await Promise.all(Object.entries(cfg.cloakbrowser?.profiles || {}).map(async ([key, p]) => ({
      name: key,
      default: cfg.linux?.browser === "cloakbrowser" && cfg.linux?.profile === key,
      headless: p.headless ?? false,
      humanize: p.humanize ?? true,
      proxy: redactProxy(p.proxy),
      geoip: p.geoip ?? false,
      status: await profileLiveStatus(key, CLOAK_PROFILES_DIR),
    })));
    const patchright_profiles = await Promise.all([...sharedNames].sort().map(async (key) => {
      const p = cfg.patchright?.profiles?.[key] || {};
      const inShared = fs.existsSync(path.join(CLOAK_PROFILES_DIR, key));
      const status = inShared
        ? await profileLiveStatus(key, CLOAK_PROFILES_DIR)
        : await profileLiveStatus(key, PATCHRIGHT_PROFILES_DIR);
      return {
        name: key,
        default: cfg.linux?.browser === "patchright" && (cfg.linux?.profile || "default") === key,
        headless: p.headless ?? false,
        humanize: p.humanize ?? true,
        humanPreset: p.humanPreset ?? "default",
        channel: p.executablePath ? undefined : (p.channel ?? "chrome"),
        proxy: redactProxy(p.proxy),
        status,
      };
    }));
    console.log(JSON.stringify({
      default_browser: cfg.linux?.browser,
      default_profile: cfg.linux?.profile,
      profiles,
      ...(patchright_profiles.length ? { patchright_profiles } : {}),
    }, null, 2));
    return;
  }
  if (sub === "add") {
    validProfileName(name);
    const cfg = readBrowserFastConfig();
    if (cfg.version !== 2) throw new Error(`Expected V2 config at ${BROWSER_FAST_CONFIG}`);
    let backend = cfg.linux?.browser === "patchright" ? "patchright" : "cloakbrowser";
    const entry = { headless: false, humanize: true };
    let setDefault = false;
    for (let i = 0; i < rest.length; i += 1) {
      const flag = rest[i];
      if (flag === "--backend" || flag === "-b") {
        backend = rest[++i];
        if (!["patchright", "cloakbrowser"].includes(backend)) throw new Error("--backend must be patchright or cloakbrowser");
      } else if (flag === "--headless") entry.headless = true;
      else if (flag === "--no-humanize") entry.humanize = false;
      else if (flag === "--human-preset") {
        entry.humanPreset = rest[++i];
        if (!["default", "careful"].includes(entry.humanPreset)) throw new Error("--human-preset must be default or careful");
      } else if (flag === "--geoip") entry.geoip = true;
      else if (flag === "--default") setDefault = true;
      else if (flag === "--proxy") { entry.proxy = rest[++i]; if (!entry.proxy) throw new Error("--proxy requires a URL"); }
      else throw new Error(`Unknown flag: ${flag}`);
    }
    if (backend === "patchright") {
      if (entry.geoip) throw new Error("--geoip is supported on cloakbrowser profiles only");
      entry.humanPreset ??= "default";
      entry.channel = "chrome";
      cfg.patchright ??= { profiles: {} };
      cfg.patchright.profiles ??= {};
      if (cfg.patchright.profiles[name]) throw new Error(`Profile already exists: ${name}`);
      cfg.patchright.profiles[name] = entry;
    } else {
      cfg.cloakbrowser ??= { profiles: {} };
      cfg.cloakbrowser.profiles ??= {};
      if (cfg.cloakbrowser.profiles[name]) throw new Error(`Profile already exists: ${name}`);
      cfg.cloakbrowser.profiles[name] = entry;
    }
    if (setDefault) cfg.linux = { browser: backend, profile: name };
    writeBrowserFastConfig(cfg);
    console.log(JSON.stringify({ added: name, backend, default: setDefault, profile: { ...entry, proxy: redactProxy(entry.proxy) } }, null, 2));
    return;
  }
  if (sub === "remove") {
    validProfileName(name);
    let backend;
    for (let i = 0; i < rest.length; i += 1) {
      const flag = rest[i];
      if (flag === "--backend" || flag === "-b") {
        backend = rest[++i];
        if (!["patchright", "cloakbrowser"].includes(backend)) throw new Error("--backend must be patchright or cloakbrowser");
      } else throw new Error(`Unknown flag: ${flag}`);
    }
    const cfg = readBrowserFastConfig();
    if (cfg.version !== 2) throw new Error(`Expected V2 config at ${BROWSER_FAST_CONFIG}`);
    if (!backend) {
      const inPr = Boolean(cfg.patchright?.profiles?.[name]);
      const inCb = Boolean(cfg.cloakbrowser?.profiles?.[name]);
      if (inPr && inCb) throw new Error(`Profile ${name} exists in both patchright and cloakbrowser; pass --backend`);
      backend = inPr ? "patchright" : "cloakbrowser";
    }
    const bucket = cfg[backend]?.profiles;
    if (!bucket?.[name]) throw new Error(`Profile not found: ${name}`);
    if (cfg.linux?.browser === backend && cfg.linux?.profile === name) throw new Error(`Cannot remove active default profile ${name}`);
    delete bucket[name];
    writeBrowserFastConfig(cfg);
    console.log(JSON.stringify({ removed: name, backend }, null, 2));
    return;
  }
  throw new Error("usage: wh-browser profile <list|add <name> [--backend patchright|cloakbrowser] [--headless] [--no-humanize] [--human-preset default|careful] [--proxy URL] [--geoip] [--default]|remove <name> [--backend patchright|cloakbrowser]>");
}

function requireV2CloakConfig() {
  const cfg = readBrowserFastConfig();
  if (cfg.version !== 2 || !cfg.cloakbrowser?.profiles) {
    throw new Error(`Expected V2 CloakBrowser config at ${BROWSER_FAST_CONFIG}`);
  }
  return cfg;
}

function ensureCloakProfileInConfig(name) {
  const cfg = readBrowserFastConfig();
  if (cfg.version !== 2) return cfg;
  cfg.cloakbrowser ??= { profiles: {} };
  cfg.cloakbrowser.profiles ??= {};
  if (!cfg.cloakbrowser.profiles[name]) {
    const pr = cfg.patchright?.profiles?.[name] || {};
    cfg.cloakbrowser.profiles[name] = {
      headless: pr.headless ?? false,
      humanize: pr.humanize ?? true,
      ...(pr.humanPreset ? { humanPreset: pr.humanPreset } : {}),
      ...(pr.proxy ? { proxy: pr.proxy } : {}),
      ...(pr.locale ? { locale: pr.locale } : {}),
      ...(pr.timezone ? { timezone: pr.timezone } : {}),
    };
    writeBrowserFastConfig(cfg);
  }
  return cfg;
}

function handleProxyCommand(args) {
  const [sub, name, value, ...rest] = args;
  if (sub !== "set" || !name || !value) {
    throw new Error("usage: wh-browser proxy set <profile> <proxy-url|off> [--geoip|--no-geoip]");
  }
  validProfileName(name);
  const cfg = requireV2CloakConfig();
  const entry = cfg.cloakbrowser.profiles[name];
  if (!entry) throw new Error(`Profile not found: ${name}`);
  if (value === "off" || value === "none" || value === "clear") {
    delete entry.proxy;
    delete entry.geoip;
  } else {
    entry.proxy = value;
  }
  for (const flag of rest) {
    if (flag === "--geoip") entry.geoip = true;
    else if (flag === "--no-geoip") delete entry.geoip;
    else throw new Error(`Unknown flag: ${flag}`);
  }
  writeBrowserFastConfig(cfg);
  console.log(JSON.stringify({
    profile: name,
    proxy: redactProxy(entry.proxy),
    geoip: entry.geoip ?? false,
    note: "Active profile restarts automatically on the next browser-fast call.",
  }, null, 2));
}

async function handleOpenCommand(args) {
  let profile;
  let url;
  let backend;
  let target = "linux";
  let swap = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--backend" || arg === "-b") {
      backend = args[++i];
      if (!["chrome", "patchright", "cloakbrowser", "bloodbrowser"].includes(backend)) {
        throw new Error("--backend must be chrome, patchright, cloakbrowser, or bloodbrowser");
      }
    } else if (arg === "--target" || arg === "-t") {
      target = args[++i];
      if (!["linux", "windows"].includes(target)) {
        throw new Error("--target must be linux or windows");
      }
    } else if (arg === "--windows" || arg === "-w") {
      target = "windows";
    } else if (arg === "--swap") {
      swap = true;
    } else if (!url && /^https?:\/\//i.test(arg)) url = arg;
    else if (!profile) profile = validProfileName(arg);
    else if (!url) url = arg;
    else throw new Error("usage: wh-browser open [--windows|--target linux|windows] [--backend chrome|patchright|cloakbrowser|bloodbrowser] [--swap] [profile] [url]");
  }
  backend ||= defaultBackend();
  if (swap) {
    if (!["patchright", "cloakbrowser"].includes(backend)) {
      throw new Error("--swap is supported for patchright and cloakbrowser shared profiles");
    }
    const effectiveProfile = profile || (backend === "cloakbrowser" ? "x-main" : "default");
    if (target === "windows") {
      const { ensureWindowsChrome } = await import(`${P}/browser/windows-chrome-runtime.mjs`);
      const { resolveWindowsProfileOptions } = await import(`${P}/browser-fast/browser-backend-config.mjs`);
      const options = await resolveWindowsProfileOptions(backend, effectiveProfile);
      const opts = backend === "cloakbrowser" ? { cloakOptions: options } : { patchrightOptions: options };
      await ensureWindowsChrome({ backend, profile: effectiveProfile, swap: true, ...opts });
    } else {
      if (backend === "cloakbrowser") ensureCloakProfileInConfig(effectiveProfile);
      const { resolveLinuxBrowserBackend } = await import(`${P}/browser-fast/browser-backend-config.mjs`);
      await resolveLinuxBrowserBackend({ browser: backend, profile: effectiveProfile });
      const { closeLinuxProfile } = await import(`${P}/browser-fast/cloakbrowser-runtime.mjs`);
      await closeLinuxProfile(effectiveProfile);
    }
    profile = effectiveProfile;
  }
  const page = await openPage({ target, backend, profile, url });
  // Agents get the page in the same reply. A person at a terminal sees the window instead.
  const snapshot = process.stdout.isTTY ? {} : clip(page.snapshot, "snapshot", page.active_tab);
  console.log(JSON.stringify({
    target,
    backend: page.browser_backend,
    profile: page.browser_profile,
    ...(swap ? { swapped: true } : {}),
    active_tab: page.active_tab,
    url: page.origin,
    tabs: page.tabs?.length ?? 0,
    ...(page.partial ? { partial: page.partial } : {}),
    ...snapshot,
  }, null, 2));
}

function defaultBackend() {
  const browser = readBrowserFastConfig()?.linux?.browser;
  return ["chrome", "patchright", "cloakbrowser"].includes(browser) ? browser : "patchright";
}

async function fastTool(name, args) {
  const reply = await call("fast", "tools/call", { name, arguments: args });
  if (reply.error || reply.result?.isError) {
    throw new Error(reply.error?.message || reply.result?.content?.map((c) => c.text).join("\n") || `${name} failed`);
  }
  return reply.result.structuredContent || JSON.parse(reply.result.content[0].text);
}

// Claims a tab, navigates it and returns its state with an interactive snapshot.
async function openPage({ target, backend, profile, url, finalState = "interactive" }) {
  await ensure("fast");
  const state = await fastTool("observe", {
    ...(url ? { scope: "none" } : {}), browser_target: target, browser_backend: backend, ...(profile ? { browser_profile: profile } : {}),
  });
  if (!url) return state;
  const run = await fastTool("execute", {
    browser_target: target,
    browser_backend: state.browser_backend || backend,
    ...(state.browser_profile ? { browser_profile: state.browser_profile } : {}),
    tab: state.active_tab,
    actions: [{ op: "navigate", url }],
    final_state: finalState,
  });
  if (run.outcome !== "completed" || (finalState !== "none" && !run.final_state)) {
    const reason = run.steps?.[0]?.error || run.transition_error || run.context_error || run.final_state_error || run.outcome;
    throw Object.assign(new Error(`could not open ${url}: ${reason}`), { tab: state.active_tab });
  }
  return { ...(run.final_state || state), browser_backend: state.browser_backend || backend };
}

// Cuts long page content at a line break and says how to get the rest.
const MAX_REPLY_CHARS = 20000;
function clip(text, key, tab) {
  if (text.length <= MAX_REPLY_CHARS) return { [key]: text };
  const end = text.lastIndexOf("\n", MAX_REPLY_CHARS);
  return {
    [key]: text.slice(0, end > 0 ? end : MAX_REPLY_CHARS),
    truncated: `showing ${end > 0 ? end : MAX_REPLY_CHARS} of ${text.length} characters; ` + (key === "snapshot"
      ? `run: wh-browser fast observe '{"tab":"${tab}","area":"page"}'`
      : "add --full for all of it"),
  };
}

const pageText = (links) => `(() => {
  const main = document.querySelector("main, [role=main]");
  const root = main && main.innerText.trim().length > 200 ? main : document.body;
  let text = root?.innerText ?? "";
  if (${links}) {
    const seen = new Set();
    for (const a of root?.querySelectorAll("a[href]") ?? []) {
      const name = a.innerText.trim().replace(/\\s+/g, " ");
      if (name) seen.add("- [" + name + "](" + a.href + ")");
    }
    text += "\\n\\nLinks:\\n" + [...seen].join("\\n");
  }
  return { url: location.href, title: document.title, text: text.replace(/\\n\\s*\\n\\s*\\n/g, "\\n\\n").trim() };
})()`;

async function readTab(tab, links) {
  const inspect = async (kind, extra) => (await fastTool("inspect", { tab, kind, ...extra })).result;
  let page;
  // Pages keep adding text just after load, and script-built ones can start empty.
  // Read until the text stops changing, and give a nearly empty page longer.
  let waited = 0;
  for (const wait of [0, 250, 250, 500, 1000, 1000]) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    waited += wait;
    const previous = page?.text;
    page = (await inspect("eval", { expression: pageText(links) })).result;
    if (page.text && page.text === previous && (page.text.length >= 100 || waited >= 1000)) break;
  }
  const { requests = [] } = await inspect("network", { filter: page.url.split(/[?#]/)[0] });
  page.status = requests.findLast((item) => item.resourceType === "Document" && item.url === page.url.split("#")[0])?.status;
  page.authGate = (await inspect("health")).authGate;
  return page;
}

const BLOCKED_STATUS = [401, 403, 429, 503];

// Why another browser might do better with this page, or null when it read fine.
function unreadableReason({ authGate, status, text }) {
  if (authGate === "HUMAN_CHECK_REQUIRED") return "the site asked for a human check";
  if (authGate === "LOGIN_REQUIRED") return "the page needs a login";
  if (BLOCKED_STATUS.includes(status)) return `the site answered HTTP ${status}`;
  if (!text) return "the page was empty";
  if (text.length < 1000 && /(enable|requires?|turn on) javascript|browser (is )?(not supported|unsupported)|unsupported browser|access denied|unusual traffic|are you a robot/i.test(text)) {
    return "the site refused this browser";
  }
  return null;
}

const BLOCKED_TITLE = /^(just a moment|verify you are human|attention required)/i;
const MAX_PAGE_CHARS = 32 * 1024 * 1024;
const LOGIN_PATH = /^\/(?:auth\/)?(?:login|sign-in|signin)(?:\/|$)/i;

// Reads a public page with one Blood Browser command, without opening a tab.
async function readDirectly(binary, url, { scripts, links }) {
  const limit = scripts ? 8000 : 5000;
  const child = spawn(binary, [
    "markdown", "--json", "--main-only", "--prefer-markdown", "--no-images", ...(links ? [] : ["--no-links"]),
    "--block", "image,font,media", "--timeout-ms", String(limit), ...(scripts ? [] : ["--no-js"]), url,
    // Heavy pages can overrun Blood Browser's own limit, so end it from here as well.
  ], { stdio: ["ignore", "pipe", "pipe"], timeout: limit + 500, killSignal: "SIGKILL" });
  let out = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    if (out.length <= MAX_PAGE_CHARS) out += chunk;
    else child.kill("SIGKILL");
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  if (out.length > MAX_PAGE_CHARS) throw new Error("the page was too large");
  if (child.killed) throw new Error("the page took too long");
  if (code !== 0) throw new Error(errors.trim().split("\n")[0] || `blood-browser exited with ${code}`);
  const page = JSON.parse(out);
  page.url ||= url;
  const authGate = BLOCKED_TITLE.test(page.title) ? "HUMAN_CHECK_REQUIRED"
    : LOGIN_PATH.test(new URL(page.url).pathname) ? "LOGIN_REQUIRED" : null;
  return { url: page.url, title: page.title, status: page.status, text: (page.content ?? "").trim(), authGate };
}

// Less text than this may be an empty shell that page scripts or a full browser would fill.
const MIN_TEXT = { withoutScripts: 1000, withScripts: 100 };

async function readWithoutBrowser(url, options) {
  const { findBloodBrowser } = await import(`${P}/browser-fast/find-blood-browser.mjs`);
  const binary = findBloodBrowser();
  for (const scripts of [false, true]) {
    // A failed load or a block would only repeat with scripts, so both go to the real browser.
    const page = await readDirectly(binary, url, { ...options, scripts });
    // A missing page stays missing in every browser.
    if ([404, 410].includes(page.status)) return page;
    const reason = unreadableReason(page);
    if (!reason && page.text.length >= (scripts ? MIN_TEXT.withScripts : MIN_TEXT.withoutScripts)) return page;
    if (scripts || page.authGate || BLOCKED_STATUS.includes(page.status)) throw new Error(reason || "the page was almost empty");
  }
}

async function closeReadTab(tab) {
  const run = (action) => fastTool("execute", { tab, actions: [action], final_state: "none" }).catch(() => ({}));
  // The last tab of a browser cannot close, so leave it blank for the next caller.
  if ((await run({ op: "tab_close", tab })).outcome !== "completed") await run({ op: "navigate", url: "about:blank" });
}

async function handleReadCommand(args) {
  const flags = new Set(args.filter((arg) => arg.startsWith("--")));
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const url = positional.pop();
  const [profile, ...extra] = positional;
  const known = ["--full", "--links", "--browser"];
  if (!/^https?:\/\//i.test(url || "") || extra.length || [...flags].some((flag) => !known.includes(flag))) {
    throw new Error("usage: wh-browser read [--full] [--links] [--browser] [profile] <http(s) url>");
  }
  if (profile) validProfileName(profile);
  const print = (details, page) => console.log(JSON.stringify({
    ...details, url: page.url, title: page.title,
    ...(page.status >= 400 ? { status: page.status } : {}),
    ...(flags.has("--full") ? { text: page.text } : clip(page.text, "text")),
  }, null, 2));

  let fallback = {};
  // A named profile is there for its sign-ins, which only a real browser has.
  if (!profile && !flags.has("--browser")) {
    try {
      return print({ backend: "bloodbrowser" }, await readWithoutBrowser(url, { links: flags.has("--links") }));
    } catch (error) {
      fallback = { fallback_reason: `Blood Browser: ${error.message.split("\n")[0].slice(0, 300)}` };
    }
  }
  const backend = defaultBackend();
  let tab;
  try {
    const opened = await openPage({ target: "linux", backend, profile, url, finalState: "none" });
    tab = opened.active_tab;
    const page = await readTab(tab, flags.has("--links"));
    const problem = unreadableReason(page);
    print({ backend, profile: opened.browser_profile, ...fallback, ...(problem ? { problem, active_tab: tab } : {}) }, page);
    if (!problem) await closeReadTab(tab);
  } catch (error) {
    if (tab ?? error.tab) await closeReadTab(tab ?? error.tab);
    if (fallback.fallback_reason) error.message += ` (${fallback.fallback_reason})`;
    throw error;
  }
}

// Starts the viewer in the background and returns once its window is open.
function handleViewCommand(args) {
  return new Promise((resolve, reject) => {
    const viewer = spawn(process.execPath, [path.join(__dirname, "blood-view.mjs"), ...args],
      { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let errors = "";
    viewer.stderr.on("data", (chunk) => { errors += chunk; });
    viewer.once("error", reject);
    viewer.once("exit", () => reject(new Error(errors.match(/Error: (.*)/)?.[1] || "the live window did not start")));
    viewer.stdout.once("data", (url) => { process.stdout.write(`live window: ${url}`); viewer.unref(); resolve(); process.exit(0); });
  });
}

async function handleSwapCommand(args) {
  let target;
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--windows" || arg === "-w") target = "windows";
    else if (arg === "--linux" || arg === "-l") target = "linux";
    else if (arg === "--target" || arg === "-t") {
      target = args[++i];
      if (!["linux", "windows"].includes(target)) throw new Error("--target must be linux or windows");
    } else positional.push(arg);
  }
  const [profile, backend, url, ...extra] = positional;
  if (!profile || !["patchright", "cloakbrowser"].includes(backend) || extra.length > 0) {
    throw new Error("usage: wh-browser swap [--linux|--windows] <profile> <patchright|cloakbrowser> [url]");
  }
  validProfileName(profile);
  if (!target) {
    const linuxRunning = (await profileLiveStatus(profile, CLOAK_PROFILES_DIR)).startsWith("running:");
    let winRunning = false;
    const wsl = isWslHost();
    if (wsl) {
      try {
        const winRuntime = await import(`${P}/browser/windows-chrome-runtime.mjs`);
        if (typeof winRuntime.readWindowsProfileEndpoint === "function") {
          winRunning = Boolean(await winRuntime.readWindowsProfileEndpoint({ profile }).catch(() => null));
        }
      } catch {}
    }
    if (linuxRunning && winRunning) {
      throw new Error(`Profile ${profile} is running on both Linux and Windows; specify --linux or --windows`);
    }
    if (linuxRunning) target = "linux";
    else if (winRunning) target = "windows";
    else target = wsl ? "windows" : "linux";
  }
  return handleOpenCommand([
    "--target", target,
    "--backend", backend,
    "--swap",
    profile,
    ...(url ? [url] : [])
  ]);
}

async function handleHandoffCommand(args) {
  let backend;
  let fromBackend;
  let url;
  let closeSource = false;
  let swap = false;
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--backend" || arg === "-b") {
      backend = args[++i];
      if (!["patchright", "cloakbrowser"].includes(backend)) throw new Error("--backend must be patchright or cloakbrowser");
    } else if (arg === "--from-backend") {
      fromBackend = args[++i];
      if (!["patchright", "cloakbrowser"].includes(fromBackend)) throw new Error("--from-backend must be patchright or cloakbrowser");
    } else if (arg === "--url") {
      url = args[++i];
      if (!url || !/^https?:\/\//i.test(url)) throw new Error("--url requires an http(s) URL");
    } else if (arg === "--close-source") {
      closeSource = true;
    } else if (arg === "--swap") {
      swap = true;
    } else positional.push(arg);
  }
  const [profile, to, ...extra] = positional;
  if (!profile || !["windows", "linux"].includes(to) || extra.length > 0) {
    throw new Error("usage: wh-browser handoff <profile> <windows|linux> [--backend patchright|cloakbrowser] [--from-backend patchright|cloakbrowser] [--url URL] [--close-source] [--swap]");
  }
  validProfileName(profile);
  const cfg = readBrowserFastConfig();
  const destBackend = backend || (["patchright", "cloakbrowser"].includes(cfg?.linux?.browser) ? cfg.linux.browser : "patchright");
  if (to === "linux") {
    if (destBackend === "cloakbrowser") ensureCloakProfileInConfig(profile);
    const { resolveLinuxBrowserBackend } = await import(`${P}/browser-fast/browser-backend-config.mjs`);
    await resolveLinuxBrowserBackend({ browser: destBackend, profile });
  }

  const { resolveWindowsProfileOptions } = await import(`${P}/browser-fast/browser-backend-config.mjs`);
  const { handoffProfile } = await import(`${P}/browser/session-handoff.mjs`);
  const destOptions = to === "windows" ? await resolveWindowsProfileOptions(destBackend, profile) : {};
  const result = await handoffProfile({
    profile,
    to,
    backend: destBackend,
    fromBackend,
    url,
    closeSource,
    swap,
    ...(destBackend === "cloakbrowser" ? { cloakOptions: destOptions } : { patchrightOptions: destOptions }),
    startLinuxDestination: async ({ profile: prof, backend: bk }) => {
      await ensure("fast");
      const obs = await call("fast", "tools/call", {
        name: "observe",
        arguments: { browser_target: "linux", browser_backend: bk, browser_profile: prof, scope: "compact" }
      });
      if (obs.error || obs.result?.isError) {
        const text = obs.error?.message || obs.result?.content?.map((c) => c.text).join("\n") || "observe failed";
        throw new Error(text);
      }
    }
  });
  console.log(JSON.stringify(result, null, 2));
}

// ---------- daily tier: the user's own everyday browser through browse (no daemon of ours)
// browse owns its relay and its own idle lifecycle, so this tier shells out to the
// browse CLI instead of spawning an MCP server. Every browse tool is available.
// Aliases: `user` and `main` mean the same tier.
function isExecutableBrowse(candidate) {
  try {
    const real = fs.realpathSync(candidate);
    if (real.endsWith('xdg-open')) return false;
    if (!fs.statSync(real).isFile()) return false;
    fs.accessSync(real, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function browseBin() {
  if (isExecutableBrowse(BROWSE_BIN)) return BROWSE_BIN;
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, "browse");
    // Debian ships /usr/bin/browse as a symlink to xdg-open; isExecutableBrowse skips it.
    if (isExecutableBrowse(cand)) return cand;
  }
  return null;
}

function dailyHint(cmd, parsedArgs, stdout, stderr, status) {
  const combined = `${stdout || ""}\n${stderr || ""}`;
  if (cmd === "snapshot" && /^\s*\(the page has nothing to show\)\s*$/m.test(stdout || "")) {
    return '[hint] snapshot auto-scopes to <main> in compact mode; on SPAs without semantic <main> markup, retry with {"within":"body"} or {"mode":"aria"}.';
  }
  if (cmd === "eval" && parsedArgs?.world !== "main" && /(?:^|[\s"':])ReferenceError\b/.test(combined)) {
    return '[hint] daily eval runs in an isolated world by default (DOM only, no page window.* globals like grecaptcha). Retry with "world":"main" in the JSON payload.';
  }
  if (cmd === "execute" && status !== 0 && /\bTypeError\b/.test(combined)) {
    return '[hint] daily execute takes an async function body with injected globals (page, browse, snapshot, ref, state) — do not wrap code in `async ({browse}) => ...`.';
  }
  return null;
}

function runBrowse(args, input, hintContext = null) {
  const bin = browseBin();
  if (!bin) {
    console.error("browse is not installed. Run: curl -fsSL https://opencode.ai/browse/install | bash");
    return 1;
  }
  const r = spawnSync(bin, args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  const status = r.status ?? 1;
  if (hintContext) {
    const hint = dailyHint(hintContext.cmd, hintContext.parsedArgs, r.stdout, r.stderr, status);
    if (hint) process.stderr.write(`${hint}\n`);
  }
  return status;
}

function runMainTier(cmd, arg) {
  if (!cmd || cmd === "tools") return runBrowse(["tools"]);
  if (cmd === "schema") return arg ? runBrowse([arg, "--help"]) : 2;
  // The relay stops itself after 30 minutes idle; never kill it, other agents share it.
  if (cmd === "stop") return 0;
  const raw = arg === "-" ? fs.readFileSync(0, "utf8") : arg || "{}";
  let parsedArgs;
  try { parsedArgs = JSON.parse(raw); } catch (e) {
    console.error(`invalid JSON arguments: ${e.message}`);
    return 2;
  }
  return runBrowse([cmd, "--json", raw], undefined, { cmd, parsedArgs });
}

async function main() {
  const [tier, cmd, arg, ...rest] = process.argv.slice(2);
  if (tier === "__daemon") return daemon(cmd);
  if (tier === "daily" || tier === "user" || tier === "main") process.exit(runMainTier(cmd, arg));
  if (tier === "status") {
    for (const t of Object.keys(servers)) {
      try {
        console.log(`${t}: ${(await alive(t)) ? "running" : "stopped"}`);
      } catch (error) {
        console.log(`${t}: ${error.message}`);
        process.exitCode = 1;
      }
    }
    const bin = browseBin();
    let dailyState = "not installed";
    if (bin) {
      const r = spawnSync(bin, ["status", "--json"], { encoding: "utf8", timeout: 5000 });
      if (r.error && r.error.code === "ETIMEDOUT") {
        dailyState = "installed (status timed out)";
      } else {
        try {
          const s = JSON.parse(r.stdout || "{}");
          const names = (s.extension?.browsers || []).map((b) => b.name).join(", ");
          dailyState = s.connected ? `connected (${names || "browser"})` : "installed, not connected";
        } catch { dailyState = "installed"; }
      }
    }
    console.log(`daily: ${dailyState}`);
    return;
  }
  if (tier === "profile") return handleProfileCommand([cmd, arg, ...rest].filter((x) => x !== undefined));
  if (tier === "proxy") return handleProxyCommand([cmd, arg, ...rest].filter((x) => x !== undefined));
  if (tier === "open" || tier === "login") return handleOpenCommand([cmd, arg, ...rest].filter((x) => x !== undefined));
  if (tier === "read") return handleReadCommand([cmd, arg, ...rest].filter((x) => x !== undefined));
  if (tier === "view") return handleViewCommand([cmd, arg, ...rest].filter((x) => x !== undefined));
  if (tier === "swap") return handleSwapCommand([cmd, arg, ...rest].filter((x) => x !== undefined));
  if (tier === "handoff") return handleHandoffCommand([cmd, arg, ...rest].filter((x) => x !== undefined));
  if (cmd === "stop") {
    for (const t of tier === "all" ? Object.keys(servers) : [tier]) {
      if (!(await alive(t))) continue;
      try {
        const reply = await call(t, "shutdown", {});
        if (reply.error) throw new Error(reply.error.message);
      } catch (error) {
        console.error(`${t} stop failed: ${error.message}`);
        process.exitCode = 1;
      }
    }
    return;
  }
  if (!servers[tier] || !cmd) {
    console.error("usage: wh-browser <fast|devtools|daily> <tools|schema <tool>|stop|<tool> [json|-]> | status | profile ... | proxy ... | open [profile] [url] | read [--full] [--links] [--browser] [profile] <url> | view [tab]");
    process.exit(2);
  }
  await ensure(tier);
  let out, code = 0;
  if (cmd === "tools" || cmd === "schema") {
    const r = await call(tier, "tools/list", {});
    if (r.error) { out = r.error.message || JSON.stringify(r.error); code = 1; }
    else {
      const tools = r.result.tools;
      out = cmd === "tools"
        ? tools.map((t) => `${t.name}(${Object.keys(t.inputSchema?.properties || {}).join(", ")})`).join("\n")
        : JSON.stringify(tools.find((t) => t.name === arg) || { error: `no tool ${arg}` }, null, 1);
    }
  } else {
    const raw = arg === "-" ? fs.readFileSync(0, "utf8") : arg;
    const r = await call(tier, "tools/call", { name: cmd, arguments: raw ? JSON.parse(raw) : {} });
    if (r.error) { out = JSON.stringify(r.error); code = 1; }
    else {
      if (r.result.isError) code = 1;
      out = r.result.content.map((c) => c.type === "text" ? c.text : `[${c.type} ${c.mimeType || ""} omitted]`).join("\n");
      if (!out && r.result.structuredContent) out = JSON.stringify(r.result.structuredContent);
    }
  }
  // Exit only once a pipe has taken the whole reply; it holds 64 KB at a time.
  process.stdout.write(out + "\n", () => process.exit(code));
}
main().catch((e) => { console.error(e.message); process.exit(1); });
