import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { agentEnvironment } from './cli-env.mjs';

const win = process.platform === 'win32';
const onceOptions = [{ id: 'allow', label: '允许这一次' }, { id: 'deny', label: '拒绝' }];

// Prompts and permission decisions travel solely over stdin. Prefer the native
// binaries behind npm's Windows shims so terminating the controller stops the CLI.
function transport(executable, args, cwd, handle, onClose) {
  let command = executable;
  if (win && /\.(cmd|bat)$/i.test(executable)) {
    const root = path.join(path.dirname(executable), 'node_modules');
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const native = path.basename(executable).toLowerCase().startsWith('claude')
      ? path.join(root, '@anthropic-ai/claude-code/bin/claude.exe')
      : path.join(root, '@openai/codex/node_modules/@openai', 'codex-win32-' + process.arch,
          'vendor', arch + '-pc-windows-msvc/bin/codex.exe');
    if (existsSync(native)) command = native;
    else {
      if (/["%!\r\n^&|<>]/.test(executable)) throw new Error('CLI 安装路径无法安全启动。');
      // All args are static, space-free flags from this module.
      args = ['/d', '/v:off', '/s', '/c', '""' + executable + '" ' + args.join(' ') + '"'];
      command = path.join(process.env.SystemRoot, 'System32/cmd.exe');
    }
  }
  const env = agentEnvironment(args.includes('--input-format') || executable.toLowerCase().includes('claude') ? 'claude' : 'codex');
  const child = spawn(command, args, {cwd, env, windowsHide: true, detached: !win,
    windowsVerbatimArguments: win && path.basename(command).toLowerCase() === 'cmd.exe',
    stdio: ['pipe', 'pipe', 'pipe']});
  let error, buffer = '';
  function close(reason = new Error('会话已关闭。')) {
    if (error) return;
    error = reason;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      if (win) {
        const killer = spawn(path.join(process.env.SystemRoot, 'System32/taskkill.exe'),
          ['/pid', String(child.pid), '/t', '/f'], {stdio:'ignore', windowsHide:true});
        killer.on('error', () => child.kill());
      } else {
        try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill(); }
      }
    }
    onClose(error);
  }
  function send(message) {
    if (error) throw error;
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    try {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line && !error) Promise.resolve(handle(JSON.parse(line))).catch(close);
      }
      if (buffer.length > 16 * 1024 * 1024) throw new Error('CLI 消息过大。');
    } catch (err) { close(err); }
  });
  child.stderr.resume();
  child.stdin.on('error', close);
  child.on('error', close);
  child.once('close', code => close(new Error('CLI 已退出（' + code + '）。请检查本机登录及配置。')));
  return {send, close};
}

// A turn stays pending until the provider ends it. Abort/cancel and process exit
// settle that same promise, including if the CLI exits while awaiting approval.
function turns() {
  let active, timeout;
  return {
    begin(write, onTimeout) {
      if (active) return Promise.reject(new Error('上一轮还在进行。'));
      return new Promise((resolve, reject) => {
        active = {resolve,reject};
        timeout = setTimeout(onTimeout, 60 * 60_000);
        Promise.resolve().then(write).catch(err => this.end(err));
      });
    },
    end(error) {
      clearTimeout(timeout);
      const turn = active;
      active = undefined;
      if (error) turn?.reject(error);
      else turn?.resolve();
    },
    get active() { return !!active; },
  };
}

export async function startCodex({executable,cwd,onText,onEvent,onApproval}, connect = transport) {
  const requests = new Map(), seen = new Set(), changes = new Map();
  const turn = turns();
  let seq = 0, threadId, turnId, interrupt = false, cancelTimer, accountModel;
  const io = connect(executable, ['app-server','--listen','stdio://'], cwd, receive, err => {
    clearTimeout(cancelTimer);
    turn.end(err);
    for (const pending of requests.values()) { clearTimeout(pending.timer); pending.reject(err); }
    requests.clear();
  });
  function rpc(method,params) {
    const id = ++seq;
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => io.close(new Error('Codex 未响应 ' + method)), 50_000);
      requests.set(id,{resolve,reject,timer});
      try { io.send({id,method,params}); } catch(err) { requests.delete(id); clearTimeout(timer); reject(err); }
    });
  }
  async function receive(msg) {
    const {id,method,params:p = {}} = msg;
    if (id != null && !method) {
      const req = requests.get(id);
      if (req) {
        requests.delete(id); clearTimeout(req.timer);
        if (msg.error) req.reject(new Error(msg.error.message || 'Codex 请求失败。'));
        else req.resolve(msg.result);
      }
    } else if (id != null) {
      const kinds = {
        'item/commandExecution/requestApproval': '运行命令',
        'item/fileChange/requestApproval': '修改文件',
        'item/permissions/requestApproval': '申请权限',
      };
      if (!Object.hasOwn(kinds,method)) {
        io.send({id,error:{code:-32601,message:'Unsupported interactive request: ' + method}});
        onEvent('当前客户端无法处理 ' + method);
        return;
      }
      const details = [p.command, p.cwd, p.grantRoot, p.reason,
        method.includes('/fileChange/') ? changes.get(p.itemId) : '',
        p.permissions && JSON.stringify(p.permissions,null,2)].filter(Boolean).join('\n');
      const ok = turn.active && !interrupt && await onApproval({id:String(id),
        description:kinds[method] + '\n' + details, options:onceOptions}) === 'allow';
      io.send({id,result:method.includes('/permissions/') ? {permissions:ok && !interrupt ? p.permissions : {},scope:'turn'}
        : {decision:ok && !interrupt ? 'accept' : 'decline'}});
    } else if ((!p.threadId || p.threadId === threadId) && turn.active) {
      if (method === 'item/agentMessage/delta') {
        seen.add(p.itemId); onText(p.delta);
      } else if (method === 'item/completed' && p.item?.type === 'agentMessage') {
        if (!seen.has(p.item.id) && p.item.text) onText(p.item.text);
      } else if (method === 'item/started' && p.item?.type === 'fileChange') {
        const files = (p.item.changes || []).map(change => change.path).join('\n');
        changes.set(p.item.id,files); onEvent('修改文件' + (files ? '\n' + files : ''));
      } else if (method === 'item/started' && p.item?.type === 'commandExecution') {
        onEvent('运行命令 · ' + p.item.command);
      } else if (method === 'error' && p.willRetry && p.error?.message) {
        onEvent(p.error.message);
      } else if (method === 'turn/completed') {
        clearTimeout(cancelTimer); turnId = null;
        turn.end(p.turn.status === 'completed' || p.turn.status === 'interrupted' ? null :
          new Error(p.turn.error?.message || 'Codex 执行失败。'));
      }
    }
  }
  try {
    await rpc('initialize',{clientInfo:{name:'trianon_mobile',title:'Trianon',version:'1.0.0'},
      capabilities:{experimentalApi:false}});
    io.send({method:'initialized',params:{}});
    const result = await rpc('thread/start',{cwd, sandbox:'workspace-write', approvalPolicy:'on-request', approvalsReviewer:'user'});
    threadId = result.thread.id;
    // Desktop and standalone CLI accounts can have different model catalogs
    // even when both read the same config. Keep custom providers intact.
    if (result.modelProvider === 'openai' && result.model) {
      const {account} = await rpc('account/read',{refreshToken:false});
      if (account?.type === 'chatgpt') {
        const catalog = await rpc('model/list',{limit:100});
        if (!catalog.nextCursor && !catalog.data.some(m => m.model === result.model)) {
          accountModel = catalog.data.find(m => m.isDefault)?.model;
        }
      }
    }
  } catch(err) { io.close(err); throw err; }
  return {
    prompt(text) {
      if (turn.active) throw new Error('上一轮还在进行。');
      seen.clear(); changes.clear(); interrupt = false;
      return turn.begin(async () => {
        if (accountModel) onEvent('使用当前 ChatGPT 账号的默认模型 · ' + accountModel);
        const response = await rpc('turn/start',{threadId,model:accountModel,input:[{type:'text',text}]});
        if (turn.active) {
          turnId = response.turn.id;
          if (interrupt) await rpc('turn/interrupt',{threadId,turnId});
        }
      }, () => io.close(new Error('Codex 本轮执行超时。')));
    },
    async cancel() {
      if (!turn.active || interrupt) return;
      interrupt = true;
      cancelTimer = setTimeout(() => io.close(new Error('已终止 Codex 进程。')), 10_000);
      if (turnId) await rpc('turn/interrupt',{threadId,turnId});
    }, close:io.close,
  };
}

export async function startClaude({executable,cwd,onText,onEvent,onApproval}, connect = transport) {
  const turn = turns();
  let streamed = false, interrupt = false, cancelTimer;
  const io = connect(executable, ['-p','--verbose','--input-format','stream-json',
    '--output-format','stream-json','--include-partial-messages','--permission-mode','default',
    '--permission-prompt-tool','stdio'], cwd, receive, err => { clearTimeout(cancelTimer); turn.end(err); });
  async function receive(msg) {
    if (msg.type === 'control_request') {
      const r = msg.request;
      if (r?.subtype !== 'can_use_tool') {
        io.send({type:'control_response',response:{subtype:'error',request_id:msg.request_id,error:'Unsupported control request'}});
        return;
      }
      const ok = turn.active && !interrupt && await onApproval({id:msg.request_id,
        description:r.tool_name + '\n' + JSON.stringify(r.input,null,2), options:onceOptions}) === 'allow';
      io.send({type:'control_response',response:{subtype:'success',request_id:msg.request_id,
        response:ok && !interrupt ? {behavior:'allow',updatedInput:r.input}
          : {behavior:'deny',message:'用户拒绝了这次操作。'}}});
    } else if (turn.active && msg.type === 'stream_event') {
      const e = msg.event;
      if (e.type === 'message_start') streamed = false;
      else if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
        streamed = true; onText(e.delta.text);
      }
    } else if (turn.active && msg.type === 'assistant') {
      for (const block of msg.message?.content || []) {
        if (block.type === 'text' && !streamed) onText(block.text);
        if (block.type === 'tool_use') onEvent('使用工具 · ' + block.name);
      }
    } else if (msg.type === 'result') {
      clearTimeout(cancelTimer);
      turn.end(msg.is_error || msg.subtype !== 'success' ?
        new Error(msg.result || msg.errors?.join('\n') || 'Claude Code 执行失败。') : null);
    }
  }
  return {
    prompt(text) {
      if (turn.active) throw new Error('上一轮还在进行。');
      streamed = false; interrupt = false;
      return turn.begin(() => io.send({type:'user',message:{role:'user',content:text},parent_tool_use_id:null}),
        () => io.close(new Error('Claude Code 本轮执行超时。')));
    },
    cancel() {
      if (!turn.active || interrupt) return;
      interrupt = true;
      io.send({type:'control_request',request_id:randomUUID(),request:{subtype:'interrupt'}});
      cancelTimer = setTimeout(() => io.close(new Error('已终止 Claude Code 进程。')), 10_000);
    }, close:io.close,
  };
}
