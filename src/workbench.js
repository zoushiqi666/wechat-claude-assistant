// Paseo 工作区、事件、结果恢复和模型路由。状态以主机和账号隔离。
const crypto = require('node:crypto'), path = require('node:path');
const { checkPick } = require('./paseo.js');
const uid = () => crypto.randomUUID();
const digest = s => crypto.createHash('sha256').update(s).digest('hex');
const directory = s => path.win32.normalize(s || '.').replace(/[\\/]$/, '').toLowerCase();
const server = c => c.getLastServerInfoMessage()?.serverId;
const running = a => !!(a?.activeTurn || a?.nextTurnPending || a?.pendingPermissions?.length || ['initializing', 'running', 'waiting'].includes(a?.status));
const agents = r => (r?.entries || []).map(row => row.agent || row);
const spaceKey = (acc, key, cwd) => digest(JSON.stringify([acc, key, directory(cwd)]));

class WorkspacePool {
  constructor(db, save) {
    this.spaces = db.spaces ||= {};
    this.save = save;
    this.locks = new Map();
  }
  // 不凭目录相同便接入用户项目。只认本聊天的绑定和 3.6 自己导入的任务标记。
  seed(acc, chat, link) {
    if (!link?.label || !link.id || !link.cwd || !acc) return;
    const key = spaceKey(acc, chat, link.cwd);
    if (!this.spaces[key]) {
      this.spaces[key] = { legacy: { id: link.id, label: link.label } };
      this.save();
    }
  }
  async find(c, key, cwd) {
    const saved = this.spaces[key];
    if (!saved || saved.host && saved.host !== server(c)) return;
    let id = saved.id;
    if (!id && saved.legacy) {
      const a = (await c.fetchAgent(saved.legacy.id))?.agent;
      if (a?.labels?.wechat === saved.legacy.label && directory(a.cwd) === directory(cwd)) id = a.workspaceId;
    }
    if (!id) return;
    const w = await c.fetchWorkspace(id);
    if (!w || w.archivedAt) return;
    if (w.archivingAt) throw new Error('原工作区正在归档，请稍后再试');
    if (w.id === id && directory(w.workspaceDirectory || w.projectRootPath) === directory(cwd)) return id;
  }
  async use(c, acc, chat, cwd, create) {
    if (!acc || !chat || !server(c)) throw new Error('微信账号或 Paseo 主机尚未就绪');
    const key = spaceKey(acc, chat, cwd);
    const prev = this.locks.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      const id = await this.find(c, key, cwd);
      const a = await create(id);
      if (a.workspaceId && (!id || a.workspaceId === id)) {
        this.spaces[key] = { id: a.workspaceId, host: server(c) };
        this.save();
      }
      return a;
    });
    this.locks.set(key, next);
    try { return await next; }
    finally { if (this.locks.get(key) === next) this.locks.delete(key); }
  }
}

// 仅处理明确标为临时、本实例新建的空闲工作区。拒绝强制归档。
async function archiveTemporary(c, job, fixed) {
  if (!job.temp || job.host !== server(c) || !job.space || fixed.some(s => s.id === job.space)) return '保留';
  const a = (await c.fetchAgent(job.id))?.agent;
  if (!a || a.labels?.['wechat-temp'] !== job.temp || a.workspaceId !== job.space || running(a)) return '保留';
  const w = await c.fetchWorkspace(job.space);
  if (!w) return '已归档';
  if (!job.owned || w.id !== job.space || w.title || w.pinnedAt || w.archivingAt || w.worktreeSlug ||
      !['directory','local_checkout'].includes(w.workspaceKind) || directory(w.workspaceDirectory || w.projectRootPath) !== directory(job.cwd) ||
      w.scripts?.some(s => s.status === 'running')) return '保留';
  const list = await c.fetchAgents({ filter: { workspaceId: job.space, includeArchived: true }, includeBackground: true });
  if (list.pageInfo?.hasMore || agents(list).some(o => o.id !== job.id)) return '保留';
  const t = await c.listTerminals(undefined, undefined, { workspaceId: job.space });
  if (!Array.isArray(t?.terminals) || t.terminals.length) return '保留';
  const result = await c.archiveWorkspace(job.space);
  return result?.archivedAt && !result.warnings?.length && !result.error ? '已归档' : '保留';
}
const categories = { chat:'闲聊', code:'编程', deep:'复杂分析' };
function classify(text, last) {
  const str = text.trim();
  if (last && /^(?:继续|接着|再来|然后呢|按这个|好的?|对|嗯|可以|上面|刚才|改成|那就|重试|再改|第[一二三四五\d])/.test(str) && str.length < 48) return last;
  if (/(?:编程|代码|修复.*(?:报错|程序)|重构|开发.{0,12}(?:网页|软件|应用|程序|游戏)|写.{0,12}(?:脚本|函数|程序)|堆栈|编译|单元测试|调试|排错|数据库查询|\x60{3}|\b(?:bug|debug|python|sql|typescript|javascript|npm|git|react|node\.js|api|rust|java|html|css|golang)\b)/i.test(str)) return 'code';
  if (str.length >= 600 || /深入|分析|推理|对比|比较|权衡|详细规划|调研|研究|论证|总结|长文|复盘|策略|预算|方案|推导|证明|报告|评估/.test(str)) return 'deep';
  return 'chat';
}
function autoPick(providers, kind) {
  const candidates = providers.flatMap(p => p.models.map(m => ({ p, m })));
  const score = ({p, m}) => {
    const name = m.id + ' ' + m.name;
    if (kind === 'code') return (p.id === 'codex' ? 100 : /codex|coder/i.test(name) ? 75 : p.id === 'cpr' ? 55 : 0) + (m.default ? 5 : 0);
    if (kind === 'deep') return (m.thinking.some(t => t.id === 'high') ? 55 : 0) + (/opus|astra|pro\b/i.test(name) ? 35 : 0) + (m.default ? 5 : 0);
    return (/flash|haiku|mini|lite|nano|instant/i.test(name) ? 100 : /sonnet|sol\b/i.test(name) ? 40 : 0) + (m.default ? 5 : 0);
  };
  const best = candidates.sort((a,b) => score(b) - score(a))[0];
  if (!best) return null;
  const { p,m } = best;
  const order = { chat:['low','minimal','disabled'], code:['medium','high'], deep:['high','xhigh','max'] }[kind];
  return { provider:p.id, model:m.id, thinking:order.find(k => m.thinking.some(t => t.id === k)) || '' };
}
function choose(providers, rules, text, last) {
  const kind = classify(text, last);
  const selected = rules[kind];
  const pick = selected === 'local' ? null : selected ? checkPick(providers, selected) : autoPick(providers, kind);
  return { kind, pick };
}
function validateRules(providers, input) {
  if (typeof input?.enabled !== 'boolean') throw new Error('智能路由设置有误');
  const rules = { enabled:input.enabled };
  for (const k of Object.keys(categories)) {
    const v = input[k];
    rules[k] = v === 'local' ? v : checkPick(providers,v);
  }
  return rules;
}

// 首次快照只作为基线；一次连接只挂一份目录订阅。
class AgentFeed {
  constructor(onEvent) {
    this.onEvent = onEvent;
    this.items = new Map();
    this.live = false;
  }
  close() {
    const old = this.subscription;
    this.c = this.subscription = null;
    this.live = false;
    this.off?.(); this.off = null;
    this.offStatus?.(); this.offStatus = null;
    this.items.clear();
    if (old) Promise.resolve(old.release()).catch(() => {});
  }
  async attach(c) {
    if (this.c === c) return this.ready;
    this.close();
    this.c = c;
    const sub = this.subscription = c.observeAgents({ scope:'active', timeout:8000 });
    const failed = () => { if (this.c === c) this.close(); };
    this.off = sub.subscribe({
      snapshot: snapshot => {
        if (this.c !== c) return;
        this.items.clear();
        for (const a of agents(snapshot)) this.put(a, true);
      },
      update: msg => {
        if (this.c !== c) return;
        const e = msg.payload || msg;
        if (e.kind === 'remove') this.items.delete(e.agentId);
        else if (e.agent) this.put(e.agent);
      },
      error: failed,
    });
    this.offStatus = c.subscribeConnectionStatus?.(s => {
      if (['disconnected','disposed'].includes(s.status)) failed();
    });
    return this.ready = sub.ready.then(() => { if (this.c === c) this.live = true; }).catch(e => { failed(); throw e; });
  }
  put(a, baseline = false) {
    if (!a?.id || a.internal || a.labels?.['paseo.parent-agent-id']) return;
    if (a.archivedAt) { this.items.delete(a.id); return; }
    const prev = this.items.get(a.id);
    this.items.set(a.id, a);
    if (baseline) return;
    const reason = a.pendingPermissions?.length ? 'permission' : a.status === 'error' ? 'error' : !running(a) && (running(prev) || a.attentionReason === 'finished') ? 'finished' : 'update';
    this.onEvent(a, reason, prev);
  }
}

// 一条回执只对应一条用户消息；不能把另一个回合的最后一句发送给原聊天。
function matchReply(entries, record) {
  const matches = entries.map(e => e.item || e);
  let at = matches.findIndex(m => m.type === 'user_message' && record.message && (m.clientMessageId === record.message || m.messageId === record.message));
  if (at < 0 && record.hash) {
    const candidate = entries.flatMap((e, i) => {
      const m = matches[i], time = Date.parse(e.timestamp);
      return m.type === 'user_message' && !m.clientMessageId && time >= record.time - 1000 &&
        time <= record.time + 120000 && digest(m.text || '') === record.hash ? [i] : [];
    });
    if (candidate.length === 1) at = candidate[0];
  }
  if (at < 0) return null;
  let answer;
  const turns = new Set([entries[at].turnId]); // 中途插的话还算这一件事，它可能另开了一轮
  for (let i=at+1;i<matches.length;i++) {
    if (matches[i].type === 'user_message') {
      if (!record.steers?.some(id => id === matches[i].clientMessageId || id === matches[i].messageId)) break;
      turns.add(entries[i].turnId);
      continue;
    }
    if (entries[at].turnId && entries[i].turnId && !turns.has(entries[i].turnId)) continue;
    if (matches[i].type === 'assistant_message' && matches[i].text) answer = matches[i].text;
  }
  return answer || '';
}
// 像素只从本机浏览器明确选择的共享源取得。微信指令不会自行开启采集。
class ShareSession {
  constructor(now = Date.now) { this.now = now; }
  start(account, surface) {
    if (!account || !['window','monitor','browser'].includes(surface)) throw new Error('先在本机选择要共享的屏幕或窗口');
    const token = uid(), expires = this.now() + 15*60000;
    this.live = { token, account, surface, expires, seen:this.now(), next:0 };
    return { token, expires };
  }
  valid(acc) {
    const s = this.live;
    if (!s || s.account !== acc || s.expires <= this.now() || this.now()-s.seen>20000) return null;
    return s;
  }
  request(acc, windowOnly) {
    const s = this.valid(acc);
    if (!s) throw new Error('先在电脑助手的「任务台 → 屏幕共享」选择屏幕或窗口，再从文件传输助手发“看看电脑”。');
    if (windowOnly && s.surface==='monitor') throw new Error('当前共享的是整屏。请在电脑上改选要查看的窗口。');
    if (this.now()<s.next) throw new Error('刚刚已请求截图，请稍后再试。');
    s.request = uid(); s.next=this.now()+5000; s.deadline=this.now()+15000;
  }
  command(acc,{ token, action, request, jpg }) {
    const s = this.valid(acc);
    if (!s || !token || token !== s.token) throw new Error('共享已结束，请在本机重新选择');
    if (action==='end') { this.live = null; return {}; }
    s.seen = this.now();
    if (s.deadline < this.now()) delete s.request;
    if (action==='check') return { request:s.request || '' };
    if (action!=='frame' || !s.request || request!==s.request) throw new Error('截图请求已失效');
    delete s.request;
    if (typeof jpg!=='string' || jpg.length > 5000000 || !jpg.startsWith('data:image/jpeg;base64,')) throw new Error('截图大小或格式不正确');
    const buffer=Buffer.from(jpg.slice(23),'base64');
    if (buffer[0]!==255 || buffer[1]!==216 || buffer.at(-2)!==255 || buffer.at(-1)!==217) throw new Error('截图内容不完整');
    return {buffer};
  }
}
module.exports = { WorkspacePool, archiveTemporary, AgentFeed, categories, classify, autoPick, choose, validateRules, matchReply, uid, digest, agents, server, running, directory, ShareSession };
