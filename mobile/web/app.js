"use strict";

const byId = id => document.getElementById(id);
const make = (tag, className, value) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
};
const storeKey = "trianon.mobile.pair";
const providerOrigins = new Map([
  ["antigravity", ["https://antigravity.google.com"]],
  ["claude", ["https://claude.ai","https://www.claude.ai"]],
  ["codex", ["https://chatgpt.com","https://www.chatgpt.com"]],
  ["kimi", ["https://kimi.com","https://www.kimi.com","https://code.kimi.com","https://code-rc.kimi.com",
    "https://kimi.ai","https://www.kimi.ai","https://code.kimi.ai","https://code-rc.kimi.ai"]]
]);
const remoteProviders = {antigravity: "Antigravity", kimi: "Kimi Code", claude: "Claude Code"};
const statusLabels = {running: "正在回复", approval: "等待审批", idle: "已回信", cancelled: "已停止", error: "发生错误", archived: "已归档"};
const drafts = new Map();
const uncertainWrites = new Map();
const chosenModels = new Map();
let snapshot = {agents: [], sessions: [], workspace: ""};
let stateSignature = "";
let stateTag = "";
const unchangedState = Symbol("unchanged state");
let page = "inbox";
let sessionId = null;
let agentId = null;
let key = "";
let connection = "connecting";
let pollTimer;
let stateRequest = null;
let busy = false;
let actionError = "";
let threadSignature = "";
let renderSession = null;
let linkSignature = "";
let directorySignature = "";
let writingLink = false;

const canRemember = window.isSecureContext === true;
function rememberedKey() {
  try { return canRemember && localStorage.getItem(storeKey) || ""; } catch { return ""; }
}
try { key = sessionStorage.getItem(storeKey) || ""; } catch { /* Some private tabs deny storage. */ }
key ||= rememberedKey();
const fragment = new URLSearchParams(location.hash.slice(1));
if (fragment.has("key")) {
  key = fragment.get("key").trim();
  if (rememberedKey() && rememberedKey() !== key) localStorage.removeItem(storeKey);
  history.replaceState(null, "", location.pathname + location.search);
  saveKey(key);
}

function saveKey(value) {
  try {
    if (value) sessionStorage.setItem(storeKey, value);
    else sessionStorage.removeItem(storeKey);
  } catch { /* The current page can still connect without persistent storage. */ }
}
function currentSession() { return snapshot.sessions.find(s => s.id === sessionId); }
function currentAgent() {
  const session = currentSession();
  return snapshot.agents.find(a => a.id === (session?.agentId || agentId));
}
function isChat(agent) { return agent?.installed && agent.mode === "chat"; }
function draftId() { return sessionId || ("new:" + (agentId || "")); }
function safeProviderUrl(id,value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    return providerOrigins.get(id)?.includes(url.origin) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
function readableTime(value) {
  let stamp = value;
  if (typeof value === "number" && value < 1e12) stamp *= 1000;
  const d = new Date(stamp);
  if (!stamp || !Number.isFinite(d.getTime())) return "";
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit"})
    : d.toLocaleDateString("zh-CN", {month: "short", day: "numeric"});
}
function placeholder(title, detail) {
  const wrap = make("div", "placeholder");
  const bow = make("img");
  bow.src = "./assets/bow.webp"; bow.alt = "";
  wrap.append(bow, make("strong", "", title), make("p", "", detail));
  return wrap;
}
function setPage(next, record = true) {
  if (!key || !stateSignature || connection === "pair") next = "inbox";
  page = next;
  for (const id of ["inbox","chat","agents"]) byId(id).hidden = id !== next;
  for (const button of document.querySelectorAll("nav button")) {
    if (button.dataset.page === next) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  byId("shell").dataset.page = next;
  if (record) {
    const entry = {page,sessionId,agentId};
    const previous = history.state;
    if (!previous?.page) history.replaceState(entry,"");
    else if (previous.page !== page || (page === "chat" && (previous.sessionId !== sessionId || previous.agentId !== agentId))) history.pushState(entry,"");
  }
  byId("pages").scrollTop = 0;
  if (next === "chat") {
    renderChat();
    requestAnimationFrame(() => { byId("thread").scrollTop = byId("thread").scrollHeight; });
  }
}
function setContext(id, preferredAgent) {
  drafts.set(draftId(), byId("message").value);
  sessionId = id;
  agentId = preferredAgent || snapshot.agents.find(isChat)?.id || null;
  byId("message").value = drafts.get(draftId()) || "";
  threadSignature = ""; actionError = "";
  setPage("chat");
}
function startLetter() {
  const agent = isChat(currentAgent()) ? currentAgent() : snapshot.agents.find(isChat);
  if (agent) setContext(null, agent.id);
  else setPage("agents");
}
function setConnection(value, message = "") {
  connection = value;
  const button = byId("connection");
  button.dataset.state = value;
  button.querySelector("span").textContent = {online: "已连接", offline: "重新连接", connecting: "连接中", pair: "待配对"}[value];
  byId("pairing").hidden = value !== "pair";
  byId("pair-help").textContent = value === "pair" && message
    ? message : "打开电脑生成的配对链接，或在这里粘贴配对密钥。";
  byId("home-content").hidden = value === "pair" || !stateSignature;
  byId("notice").hidden = value !== "offline";
  if (value === "offline") byId("notice").textContent = message || "暂时连不上电脑，正在重试。";
  for (const tab of document.querySelectorAll("nav button")) {
    tab.disabled = (value === "pair" || !stateSignature) && tab.dataset.page !== "inbox";
  }
  if (value === "pair") setPage("inbox");
  updateComposer(); updateLinkControls();
}
async function api(path, body, requestId) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), body === undefined ? 10000 : 20000);
  try {
    const headers = {Authorization: "Bearer " + key};
    if (body === undefined && stateTag) headers["If-None-Match"] = stateTag;
    if (requestId) headers["Idempotency-Key"] = requestId;
    const options = {headers, cache: "no-store", credentials: "omit", redirect: "error", signal: controller.signal};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      options.method = "POST"; options.body = JSON.stringify(body);
    }
    const result = await fetch(path, options);
    if (result.status === 304 && body === undefined && stateSignature) return unchangedState;
    const payload = await result.json().catch(() => ({}));
    if (!result.ok) {
      const error = new Error(typeof payload.error === "string" ? payload.error : "请求失败（" + result.status + "）");
      error.status = result.status; throw error;
    }
    return body === undefined ? {data: payload, tag: result.headers.get("ETag") || ""} : payload;
  } finally { clearTimeout(timeout); }
}
function forgetAuth() {
  if (byId("device-settings").open) byId("device-settings").close();
  try { localStorage.removeItem(storeKey); } catch { /* Storage is optional. */ }
  key = ""; saveKey("");
  snapshot = {agents: [], sessions: [], workspace: ""};
  stateSignature = ""; stateTag = ""; sessionId = null; agentId = null; threadSignature = "";
  drafts.clear(); uncertainWrites.clear(); byId("message").value = ""; actionError = "";
  chosenModels.clear();
  byId("remote-form").reset(); setLinkForm(false); byId("remote-result").textContent = "";
  renderViews();
  setConnection("pair", "配对密钥无效或已更换，请使用电脑当前显示的配对链接。");
}
function refresh() {
  if (stateRequest) return stateRequest;
  if (!key) { setConnection("pair"); return Promise.resolve(); }
  const requestKey = key;
  stateRequest = (async () => {
    try {
      const reply = await api("/api/state");
      if (key !== requestKey) return;
      if (reply === unchangedState) { setConnection("online"); return; }
      const data = reply.data;
      if (!Array.isArray(data.agents) || !Array.isArray(data.sessions)) throw new Error("服务返回的数据格式有误。");
      stateTag = reply.tag;
      const signature = JSON.stringify(data);
      if (signature !== stateSignature) {
        stateSignature = signature; snapshot = data;
        if (sessionId && !data.sessions.some(s => s.id === sessionId)) {
          sessionId = null;
          byId("message").value = drafts.get(draftId()) || "";
        }
        if (!agentId) agentId = data.agents.find(isChat)?.id || null;
        renderViews();
      }
      setConnection("online");
    } catch (error) {
      if (key !== requestKey) return;
      if ([401,403].includes(error.status)) forgetAuth();
      else setConnection("offline", "暂时连不上电脑，正在重试。也可以点右上角重新连接。");
    }
  })().finally(() => { stateRequest = null; });
  return stateRequest;
}
async function pulse() {
  clearTimeout(pollTimer);
  if (!document.hidden) await refresh();
  clearTimeout(pollTimer);
  if (key && !document.hidden) pollTimer = setTimeout(pulse, connection === "offline" ? 4500 : 1600);
}
function renderInbox() {
  const list = byId("session-list");
  const sessions = snapshot.sessions.slice().sort((a,b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  byId("letter-count").textContent = sessions.length + " 封";
  const rows = sessions.map(session => {
    const agent = snapshot.agents.find(a => a.id === session.agentId);
    const name = agent?.name || session.agentId || "助手";
    const row = make("button","session-row");
    row.type = "button";
    const info = make("span","session-text");
    const last = session.messages?.at(-1)?.text;
    info.append(make("strong","",session.title || name),make("small","",last || name));
    const side = make("span","session-side");
    side.append(make("time","",readableTime(session.updatedAt)),make("em","",statusLabels[session.status] || session.status || ""));
    row.append(make("span","agent-mark",name.charAt(0)),info,side);
    row.addEventListener("click",() => setContext(session.id,session.agentId));
    return row;
  });
  list.replaceChildren(...(rows.length ? rows : [placeholder("还没有往来信件","写下第一条消息，它就会出现在这里。")]));
  byId("workspace-line").hidden = !snapshot.workspace;
  byId("workspace").textContent = snapshot.workspace || "";
}
function renderAgents() {
  const recent = new Map();
  for (const s of snapshot.sessions) {
    const last = recent.get(s.agentId);
    if (!last || new Date(s.updatedAt) > new Date(last.updatedAt)) recent.set(s.agentId,s);
  }
  const signature = JSON.stringify([snapshot.agents, Array.from(recent.values(), s =>
    [s.agentId,s.id,s.status,s.status === "error" ? s.messages : undefined])]);
  if (signature === directorySignature) return;
  directorySignature = signature;
  const cards = snapshot.agents.map(agent => {
    const card = make("article","agent-card");
    const content = make("div");
    content.append(make("h2","",agent.name),make("p","",agent.detail || (agent.installed ? "可用" : "未安装")));
    if (!agent.installed && agent.mode === "chat") content.append(make("small","meta","电脑未检测到此助手"));
    const latest = recent.get(agent.id);
    if (latest) {
      const result = make("button","last-attempt");
      result.type = "button";
      let outcome = statusLabels[latest.status] || latest.status || "查看信件";
      if (latest.status === "error") {
        const msg = (latest.messages || []).filter(m => m.role === "error").at(-1)?.text;
        if (msg) outcome += " · " + msg;
      }
      result.append(make("small","","最近一次会话 ↗"),make("span","",outcome));
      result.title = "打开最近一次会话";
      result.addEventListener("click",() => setContext(latest.id,agent.id));
      content.append(result);
    }
    const actions = make("div","agent-actions");
    if (isChat(agent)) {
      const select = make("button","link-action","写给这位助手 →");
      select.type = "button";
      select.addEventListener("click",() => setContext(null,agent.id));
      actions.append(select);
    }
    const url = safeProviderUrl(agent.id,agent.url);
    if (agent.remoteHint) content.append(make("p","",agent.remoteHint));
    if (url) {
      const link = make("a","link-action", agent.mode === "link" ? "打开官方入口 ↗" : "官方远控面板 ↗");
      link.href = url; link.rel = "noopener noreferrer"; link.target = "_blank";
      actions.append(link);
    }
    content.append(actions);
    card.append(make("span","agent-mark",(agent.name || "?").charAt(0)),content);
    return card;
  });
  byId("agent-list").replaceChildren(...(cards.length ? cards : [placeholder("还没有可用助手","请在电脑上检查助手的安装与连接。")]));
}
function renderChat() {
  const s = currentSession(), agent = currentAgent();
  const agentName = agent?.name || s?.agentId || "选择助手";
  const models = !sessionId && agent?.id === "opencode" && Array.isArray(agent.models) ? agent.models.filter(v => typeof v === "string" && v) : [];
  byId("model-choice").hidden = !models.length;
  const model = byId("model");
  if (model.dataset.options !== JSON.stringify(models)) {
    model.dataset.options = JSON.stringify(models);
    model.replaceChildren(new Option("使用命令行默认模型",""),...models.map(id => new Option(id,id)));
  }
  model.value = models.includes(chosenModels.get(agent?.id)) ? chosenModels.get(agent.id) : "";
  byId("pick-agent").textContent = agentName + "  ▾";
  byId("chat-heading").textContent = s?.title || "新的信笺";
  const signature = JSON.stringify([s || null,agentName]);
  if (signature !== threadSignature) {
    const thread = byId("thread");
    const stick = renderSession !== sessionId || thread.scrollHeight - thread.scrollTop - thread.clientHeight < 90;
    renderSession = sessionId; threadSignature = signature;
    const messages = (s?.messages || []).map(m => {
      const message = make("article","message");
      message.dataset.role = m.role;
      const role = {user: "我",assistant: agentName,event: "进展",error: "出错了",system: "系统",tool: "工具"}[m.role] || "记录";
      message.append(make("small","",role),make("p","",m.text ?? ""));
      return message;
    });
    byId("messages").replaceChildren(...(messages.length ? messages : [placeholder("新的信笺",isChat(agent) ? "写下想交给 " + agentName + " 的事。" : "请到助手名录选择可用的助手。")]));
    const approval = byId("approval");
    approval.hidden = !s?.approval;
    approval.replaceChildren();
    if (s?.approval) {
      const request = s.approval;
      const note = make("div","approval-note");
      const actions = make("div","approval-actions");
      for (const option of request.options || []) {
        const button = make("button","",option.label);
        button.type = "button";
        button.addEventListener("click",() => mutate(s.id,"approve",{approvalId: request.id, optionId: option.id}));
        actions.append(button);
      }
      note.append(make("h2","","待你审批"),make("p","",request.description || "助手需要你的确认。"),actions);
      approval.append(note);
    }
    if (stick && page === "chat") requestAnimationFrame(() => { thread.scrollTop = thread.scrollHeight; });
  }
  updateComposer();
}
function setLinkForm(open) {
  byId("remote-form").hidden = !open;
  byId("remote-toggle").setAttribute("aria-expanded",String(open));
  byId("remote-toggle").textContent = open ? "收起" : "＋ 添加";
}
function updateLinkControls() {
  const disabled = writingLink || connection !== "online";
  byId("remote-save").disabled = disabled;
  byId("remote-toggle").disabled = writingLink || (connection !== "online" && byId("remote-form").hidden);
  for (const button of byId("remote-list").querySelectorAll("button")) button.disabled = disabled;
}
function renderLinks() {
  const links = Array.isArray(snapshot.remoteLinks) ? snapshot.remoteLinks : [];
  const signature = JSON.stringify(links);
  if (signature === linkSignature) return;
  linkSignature = signature;
  const rows = [];
  for (const saved of links) {
    const url = safeProviderUrl(saved.agentId,saved.url);
    if (!Object.hasOwn(remoteProviders,saved.agentId) || !url) continue;
    const row = make("div","remote-row");
    const link = make("a","saved-link");
    link.href = url; link.target = "_blank"; link.rel = "noopener noreferrer";
    link.append(make("strong","",saved.title + " ↗"),make("small","",remoteProviders[saved.agentId]));
    const remove = make("button","","移除"); remove.type = "button";
    remove.setAttribute("aria-label","移除远控链接：" + saved.title);
    remove.addEventListener("click",() => writeLink(saved.id,{}));
    row.append(link,remove); rows.push(row);
  }
  byId("remote-prompt").hidden = rows.length > 0;
  byId("remote-list").replaceChildren(...rows); updateLinkControls();
}
async function writeLink(id,body) {
  if (connection !== "online" || writingLink) return;
  writingLink = true; updateLinkControls();
  const result = byId("remote-result"); result.textContent = "";
  try {
    await api(id ? "/api/remote-links/" + encodeURIComponent(id) + "/remove" : "/api/remote-links",body);
    if (!id) { byId("remote-form").reset(); setLinkForm(false); }
    if (stateRequest) await stateRequest;
    await refresh();
    if (key) result.textContent = id ? "已移除这个链接。" : "链接已保存。";
  } catch (error) {
    if ([401,403].includes(error.status)) forgetAuth();
    else {
      result.textContent = error.status ? error.message : "未能确认结果。请检查连接和已保存的链接，再决定是否重试。";
      await refresh();
    }
  } finally { writingLink = false; updateLinkControls(); }
}
function renderViews() {
  const scroll = byId("pages").scrollTop;
  renderInbox(); renderAgents(); renderLinks(); renderChat();
  if (page !== "chat") byId("pages").scrollTop = scroll;
}
function updateComposer() {
  const s = currentSession();
  const running = ["running","approval"].includes(s?.status) || Boolean(s?.approval);
  const readOnly = ["archived","error"].includes(s?.status);
  const unavailable = !isChat(currentAgent());
  const locked = busy || connection !== "online";
  const message = byId("message");
  byId("send").disabled = locked || running || unavailable || readOnly || !message.value.trim();
  message.readOnly = readOnly;
  byId("cancel").hidden = !running;
  byId("cancel").disabled = locked;
  for (const button of byId("approval").querySelectorAll("button")) button.disabled = locked;
  byId("compose-state").textContent = busy ? "正在提交…" : connection === "offline" ? "等待电脑重新连接" :
    readOnly ? "此信已封存，点右上角 ＋ 写新信" : s?.approval ? "请先处理审批" : running ? "助手正在处理…" : unavailable ? "请选择可用助手" : "";
  byId("chat-action-error").textContent = actionError;
  byId("chat-action-error").hidden = !actionError;
}
async function mutate(id, action, body) {
  if (busy || connection !== "online") return;
  const draft = draftId();
  const messageWrite = action === "messages";
  const writeSignature = JSON.stringify([id || body.agentId,action,body]);
  const requestId = messageWrite ? (uncertainWrites.get(writeSignature) || Array.from(crypto.getRandomValues(new Uint8Array(16)),b => b.toString(16).padStart(2,"0")).join("")) : null;
  if (messageWrite) uncertainWrites.set(writeSignature,requestId);
  busy = true; actionError = ""; updateComposer();
  try {
    const route = id ? "/api/sessions/" + encodeURIComponent(id) + "/" + action : "/api/sessions";
    const result = await api(route,body,requestId);
    if (!id && !result.id) throw new Error("未收到新会话编号，请查看信匣。");
    if (messageWrite) {
      uncertainWrites.delete(writeSignature);
      if (draftId() === draft && byId("message").value.trim() === body.text) byId("message").value = "";
      if (drafts.get(draft)?.trim() === body.text) drafts.delete(draft);
    }
    // A poll started before this write may be returning the previous snapshot.
    if (stateRequest) await stateRequest;
    if (!id && draftId() === draft && page === "chat") {
      sessionId = result.id;
      threadSignature = "";
      history.replaceState({page,sessionId,agentId},"");
    }
    await refresh();
  } catch (error) {
    if (error.status && error.status < 500) uncertainWrites.delete(writeSignature);
    if ([401,403].includes(error.status)) forgetAuth();
    else {
      actionError = error.status ? error.message : "未能确认提交结果，请先查看信件，再决定是否重试。";
      await refresh();
    }
  } finally { busy = false; updateComposer(); }
}

byId("brand").addEventListener("click",() => setPage("inbox"));
byId("remote-toggle").addEventListener("click",() => {
  const open = byId("remote-form").hidden;
  setLinkForm(open); byId("remote-result").textContent = "";
  if (open) byId("remote-agent").focus({preventScroll: true});
});
byId("remote-form").addEventListener("submit",event => {
  event.preventDefault();
  const provider = byId("remote-agent").value;
  const title = byId("remote-title").value.trim();
  const raw = byId("remote-url").value.trim();
  const url = safeProviderUrl(provider,raw);
  if (!title) { byId("remote-result").textContent = "请填写会话名称。"; return; }
  if (!Object.hasOwn(remoteProviders,provider) || !url || /\s/.test(raw)) {
    byId("remote-result").textContent = "请粘贴所选助手提供的 HTTPS 官方远控链接。"; return;
  }
  void writeLink(null,{agentId:provider,title,url});
});
byId("connection").addEventListener("click",() => {
  if (!key) { setPage("inbox"); byId("pair-key").focus(); }
  else {
    byId("remember-label").hidden = !canRemember;
    byId("remember-device").checked = Boolean(rememberedKey());
    byId("device-note").textContent = canRemember ? "仅在自己的手机上启用。下次打开信匣可以直接继续。" : "当前配对仅保留到这个标签页关闭。";
    byId("device-settings").showModal();
    void pulse();
  }
});
byId("remember-device").addEventListener("change", event => {
  try {
    if (canRemember && key && event.target.checked) localStorage.setItem(storeKey,key);
    else localStorage.removeItem(storeKey);
    byId("device-note").textContent = event.target.checked ? "已记住。下次可直接打开信匣。" : "关闭标签页后需要重新配对。";
  } catch { event.target.checked = false; byId("device-note").textContent = "浏览器禁止本地存储，请保留配对二维码。"; }
});
byId("forget-device").addEventListener("click",() => {
  forgetAuth();
  location.replace(location.pathname);
});
byId("postdate").textContent = new Intl.DateTimeFormat("en-GB",{day:"2-digit", month:"short", year:"numeric"}).format(new Date()).toUpperCase();
for (const tab of document.querySelectorAll("nav button")) tab.addEventListener("click",() => setPage(tab.dataset.page));
byId("new-letter").addEventListener("click",startLetter);
byId("chat-new").addEventListener("click",() => setPage("agents"));
byId("pick-agent").addEventListener("click",() => setPage("agents"));
byId("cancel").addEventListener("click",() => { if (sessionId) void mutate(sessionId,"cancel",{}); });
byId("message").addEventListener("input",() => { drafts.set(draftId(),byId("message").value); updateComposer(); });
byId("composer").addEventListener("submit",event => {
  event.preventDefault();
  if (byId("send").disabled) return;
  const text = byId("message").value.trim();
  const body = sessionId ? {text} : {agentId,text};
  if (!sessionId && agentId === "opencode" && !byId("model-choice").hidden && byId("model").value) body.model = byId("model").value;
  void mutate(sessionId,"messages",body);
});
byId("model").addEventListener("change",() => chosenModels.set(agentId,byId("model").value));
byId("message").addEventListener("keydown",event => {
  if (!event.isComposing && event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault(); byId("composer").requestSubmit();
  }
});
byId("pair-form").addEventListener("submit",async event => {
  event.preventDefault();
  const input = byId("pair-key");
  let value = input.value.trim();
  if (/^https?:\/\//i.test(value) || value.startsWith("#")) {
    try { value = new URLSearchParams(new URL(value,location.href).hash.slice(1)).get("key") || ""; }
    catch { value = ""; }
  }
  if (!value || /\s/.test(value)) {
    byId("pair-help").textContent = "请粘贴完整的配对链接，或单独粘贴密钥。"; return;
  }
  if (stateRequest) await stateRequest;
  stateTag = ""; key = value; saveKey(key); input.value = "";
  setConnection("connecting"); void pulse();
});
document.addEventListener("visibilitychange",() => {
  if (document.hidden) clearTimeout(pollTimer); else void pulse();
});
function fitKeyboard() {
  const viewport = window.visualViewport;
  const editing = ["TEXTAREA","INPUT"].includes(document.activeElement?.tagName);
  const shrunk = editing && viewport && viewport.scale === 1 && window.innerHeight - viewport.height > 100;
  const shell = byId("shell");
  shell.toggleAttribute("data-keyboard",Boolean(shrunk));
  if (shrunk) shell.style.setProperty("--keyboard-height",Math.round(viewport.height) + "px");
  else shell.style.removeProperty("--keyboard-height");
}
window.visualViewport?.addEventListener("resize",fitKeyboard);
document.addEventListener("focusin",fitKeyboard);
document.addEventListener("focusout",() => requestAnimationFrame(fitKeyboard));
window.addEventListener("online",() => { void pulse(); });
window.addEventListener("popstate",event => {
  const entry = event.state;
  if (!entry || !["chat","inbox","agents"].includes(entry.page)) return;
  drafts.set(draftId(),byId("message").value);
  if (entry.page === "chat") {
    sessionId = entry.sessionId || null;
    agentId = entry.agentId || snapshot.agents.find(isChat)?.id || null;
    byId("message").value = drafts.get(draftId()) || "";
    threadSignature = ""; actionError = "";
  }
  setPage(entry.page,false);
});
setPage("inbox"); setConnection(key ? "connecting" : "pair"); void pulse();
