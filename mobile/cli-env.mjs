import { execFileSync } from 'node:child_process';
import path from 'node:path';

let checked = false, systemProxy;
// Some Windows CLIs only consult process environment variables. Follow the user's
// enabled loopback HTTP proxy. Respect an explicitly configured shell proxy and
// leave PAC, authenticated and per-protocol proxy setups to the operating system.
function windowsLoopbackProxy() {
  if (checked || process.platform !== 'win32') return systemProxy;
  checked = true;
  try {
    const reg = path.join(process.env.SystemRoot, 'System32/reg.exe');
    const read = value => execFileSync(reg, ['query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v',value],
      {encoding:'utf8',windowsHide:true,timeout:2000,stdio:['ignore','pipe','ignore']});
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(read('ProxyEnable'))) return;
    const port = /ProxyServer\s+REG_SZ\s+(?:127\.0\.0\.1|localhost):(\d+)\s*$/i.exec(read('ProxyServer'))?.[1];
    if (port && Number(port) > 0 && Number(port) < 65536) systemProxy = 'http://127.0.0.1:' + port;
  } catch { /* No supported OS proxy. The CLI retains its own network settings. */ }
  return systemProxy;
}

export function agentEnvironment(agentId) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^TRIANON_|^CODEX_(?:APP_TOOLS_PIPE_PATH|THREAD_ID|SESSION_ID|TOOL_CALL_ID|TASK_WORKSPACE_VERIFYING_IDENTITY|INTERNAL_ORIGINATOR_OVERRIDE)$/i.test(key)));
  if (['antigravity','codex'].includes(agentId) &&
      !Object.keys(env).some(key => /^(HTTPS?|ALL)_PROXY$/i.test(key))) {
    const proxy = windowsLoopbackProxy();
    if (proxy) {
      env.HTTPS_PROXY = env.HTTP_PROXY = proxy;
      env.NO_PROXY = [env.NO_PROXY || env.no_proxy, 'localhost','127.0.0.1','::1'].filter(Boolean).join(',');
    }
  }
  return env;
}
