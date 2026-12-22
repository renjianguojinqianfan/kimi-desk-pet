import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NODE_VER_LABEL = process.argv[2] || process.versions.node.split('.')[0];
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const systemRoot = process.env.SystemRoot || 'C:\\Windows';
const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), 'deskpet-ci-home-'));
const bridgeJsonPath = path.join(stateHome, 'desk-pet', 'bridge.json');

const cleanPath = [
  path.join(systemRoot, 'System32'),
  systemRoot,
  path.join(systemRoot, 'System32', 'Wbem'),
  path.dirname(process.execPath),
].join(';');

const childEnv = { ...process.env, PATH: cleanPath, KIMI_CODE_HOME: stateHome };
delete childEnv.ELECTRON_MIRROR;
if (NODE_VER_LABEL !== '22') childEnv.npm_config_ignore_scripts = 'true';
else delete childEnv.npm_config_ignore_scripts;

function log(...args) {
  console.log(`[verify ${NODE_VER_LABEL}]`, ...args);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

function runHook(payload, extraEnv = {}) {
  const cmd = path.join(systemRoot, 'System32', 'cmd.exe');
  const r = spawnSync(cmd, ['/c', 'node ./mcp/hooks/notify.mjs'], {
    input: JSON.stringify(payload),
    cwd: PLUGIN_ROOT,
    env: { ...childEnv, ...extraEnv },
    encoding: 'utf8',
    timeout: 40000,
  });
  if (r.error) throw r.error;
  assert(r.status === 0, `hook exit=${r.status} stderr=${r.stderr}`);
  return r;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitBridgeGone(ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!fs.existsSync(bridgeJsonPath)) return true;
    await sleep(300);
  }
  return !fs.existsSync(bridgeJsonPath);
}

async function waitBridgeAlive(ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fs.existsSync(bridgeJsonPath)) {
      try {
        const st = JSON.parse(fs.readFileSync(bridgeJsonPath, 'utf8'));
        const res = await fetch(`http://127.0.0.1:${st.port}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) return true;
      } catch { /* retry */ }
    }
    await sleep(400);
  }
  return false;
}

async function main() {
  const whereSh = spawnSync(path.join(systemRoot, 'System32', 'where.exe'), ['sh'], {
    env: { PATH: cleanPath },
    encoding: 'utf8',
  });
  log(`sh lookup status under restricted PATH: ${whereSh.status}`);
  assert(whereSh.status !== 0, 'sh should NOT be resolvable under restricted PATH for this test');

  log(`npm_config_ignore_scripts=${childEnv.npm_config_ignore_scripts ?? '(unset)'}, KIMI_CODE_HOME=${stateHome}`);

  const mcp = spawn('node', ['./mcp/server.mjs'], {
    cwd: PLUGIN_ROOT,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderrTail = '';
  mcp.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString('utf8')).slice(-2000); });
  mcp.on('exit', (code) => log('MCP server exited with code', code));

  let buf = '';
  const pending = new Map();
  let nextId = 1;
  mcp.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch { /* ignore non-JSON */ }
    }
  });

  function call(method, params, timeoutMs = 180000) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`timeout ${method}: ${JSON.stringify(params).slice(0, 120)} stderr=${stderrTail}`));
        }
      }, timeoutMs);
      pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  try {
    log('1. MCP initialize via PATH node (no sh)...');
    const init = await call('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'ci-verify', version: '1.0' },
    }, 30000);
    assert(init.result && init.result.serverInfo, 'initialize failed');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const tools = await call('tools/list', {}, 30000);
    const toolNames = tools.result.tools.map((t) => t.name);
    log('2. tools count:', toolNames.length);
    assert(toolNames.includes('pet_status') && toolNames.includes('pet_say'), 'expected pet tools missing');

    log('3. pet_status triggers auto-deps + Electron install + launch...');
    const st1 = await call('tools/call', { name: 'pet_status', arguments: {} });
    assert(!st1.result?.isError, 'pet_status error: ' + JSON.stringify(st1.result));
    const body1 = JSON.parse(st1.result.content[0].text);
    log('   pet_status:', JSON.stringify(body1));
    assert(body1.running === true, 'pet not running after pet_status');

    log('4. Hook PostToolUse -> status working...');
    runHook({ hook_event_name: 'PostToolUse', tool_name: 'Edit' });
    const st2 = await call('tools/call', { name: 'pet_status', arguments: {} });
    const body2 = JSON.parse(st2.result.content[0].text);
    log('   task after hook:', body2.task);
    assert(body2.task === 'working', `expected task working, got ${body2.task}`);

    log('5. Mangled KIMI_CODE_HOME (MSYS style) should not write stray dirs...');
    runHook({ hook_event_name: 'PostToolUse', tool_name: 'Grep' }, { KIMI_CODE_HOME: 'UsersDELL.kimi-code' });
    assert(!fs.existsSync(path.join(PLUGIN_ROOT, 'UsersDELL.kimi-code')), 'stray UsersDELL.kimi-code dir created in plugin root');

    log('6. pet_quit then SessionStart hook auto-restart...');
    await call('tools/call', { name: 'pet_quit', arguments: {} });
    assert(await waitBridgeGone(), 'bridge.json not cleaned after quit');
    runHook({ hook_event_name: 'SessionStart' });
    assert(await waitBridgeAlive(), 'pet did not auto-start on SessionStart hook');
    const st3Res = JSON.parse(fs.readFileSync(bridgeJsonPath, 'utf8'));
    const sres = await fetch(`http://127.0.0.1:${st3Res.port}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${st3Res.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    const sjson = await sres.json();
    log('   status after SessionStart auto-restart:', JSON.stringify(sjson.result));

    log('7. Final cleanup pet_quit...');
    await sleep(500);
    try {
      const stNow = JSON.parse(fs.readFileSync(bridgeJsonPath, 'utf8'));
      await fetch(`http://127.0.0.1:${stNow.port}/quit`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${stNow.token}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
    } catch { /* best effort */ }

    log('ALL CHECKS PASSED');
    mcp.stdin.end();
    setTimeout(() => { try { mcp.kill(); } catch {} process.exit(0); }, 1500);
  } catch (err) {
    console.error('VERIFICATION FAILED:', err);
    try { mcp.kill(); } catch {}
    process.exit(1);
  }
}

main();
