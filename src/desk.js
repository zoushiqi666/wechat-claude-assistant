const { WorkspacePool, AgentFeed, archiveTemporary, uid, digest, agents, server, running, validateRules, choose, matchReply } = require('./workbench.js');
const { checkPick } = require('./paseo.js');
const title = a => (a.title || '未命名任务').replace(/\s+/g, ' ').slice(0, 64);
const publicAgent = a => a?.id && !a.archivedAt && !a.internal && !a.background && !a.labels?.['paseo.parent-agent-id'];
const prefix = (id, kind) => `【Paseo · ${kind}】${id}\n`;
const DAY = 86400000;

class TaskDesk {
  constructor({ db, save, account, active, event, deliver, online, encode, decode }) {
    Object.assign(this, { db, save, account, active, event, deliver, online, encode, decode });
    db.jobs ||= {}; db.pending ||= {}; db.settings ||= {}; db.routes ||= {};
    this.spaces = new WorkspacePool(db, save);
    this.locks = new Map();
    this.sent = new Set();
    this.feed = new AgentFeed((a, reason, prev) => this.update(a, reason, prev));
  }
  settings() {
    const id = digest(this.account() || '');
    return this.db.settings[id] ||= { enabled:false };
  }
  configure(providers, rules) {
    if (!this.account()) throw new Error('先连接微信');
    const next = rules.enabled ? validateRules(providers, rules) : { ...this.settings(), enabled:false };
    this.db.settings[digest(this.account())] = next;
    this.save();
    return next;
  }
  route(key, text, providers, preview = false) {
    const id = digest(JSON.stringify([this.account(),key]));
    const last = this.db.routes[id];
    const result = choose(providers, this.settings(), text, last && Date.now() - last.time < 30*60000 ? last.kind : null);
    if (!preview) {
      this.db.routes[id] = { kind:result.kind, time:Date.now(), pick:result.pick };
      this.save();
    }
    return result;
  }
  last(key, reset = false) {
    const id = digest(JSON.stringify([this.account(),key])), v = this.db.routes[id];
    if (reset) { delete this.db.routes[id]; this.save(); }
    return v;
  }
  mine(c, item) { return item && !!this.account() && item.acc === this.account() && item.host === server(c); }
  job(c, id) {
    const j = this.db.jobs[id];
    return this.mine(c,j) ? j : null;
  }
  ensure(c, a) {
    if (!this.account() || !server(c)) throw new Error('账号或主机未连接');
    if (this.db.jobs[a.id] && !this.job(c,a.id)) throw new Error('该任务已绑定其他账号');
    return this.db.jobs[a.id] ||= { id:a.id, acc:this.account(), host:server(c), title:title(a), queue:[], time:Date.now() };
  }
  outstanding(id) { return Object.values(this.db.pending).some(r => r.id === id); }
  track(c, a, text, meta = {}) {
    const r = { ...meta, id:a.id, host:server(c), acc:this.account(), message:uid(), time:Date.now(), hash:digest(text) };
    this.db.pending[r.message] = r;
    this.save();
    return r;
  }
  accepted(r) {
    r.accepted = true; this.save();
  }
  resolved(r) {
    if (!r || !this.db.pending[r.message]) return;
    delete this.db.pending[r.message];
    this.sent.add(r.id+':settled');
    const j = this.db.jobs[r.id];
    if (j && !this.outstanding(r.id)) { j.done = true; j.time = Date.now(); }
    this.save();
  }
  async watch(c) {
    if (!c?.observeAgents) return;
    await this.feed.attach(c);
  }
  // 操作串行化，避免用户连按、重连、任务结束事件同时推进队列。
  lock(id, run) {
    const pending = (this.locks.get(id) || Promise.resolve()).catch(() => {}).then(run);
    this.locks.set(id, pending);
    return pending.finally(() => { if (this.locks.get(id) === pending) this.locks.delete(id); });
  }
  update(a, reason, prev) {
    if (!this.online() || !publicAgent(a)) return;
    if (reason==='update' && running(a)) this.sent.delete(a.id+':settled');
    const c = this.feed.c;
    if (!c || this.active(a.id)) return;
    const job = this.job(c,a.id);
    if (reason === 'permission' || reason!=='update' && !this.sent.has(a.id+':settled') && !this.outstanding(a.id) && !job?.paused) {
      const marker = [a.id,reason,a.pendingPermissions?.[0]?.id || a.attentionTimestamp || a.lastActivityAt || a.updatedAt].join(':');
      if (reason !== 'update' && !this.sent.has(marker)) {
        this.sent.add(marker);
        if (this.sent.size > 500) this.sent.delete(this.sent.values().next().value);
        Promise.resolve(this.event(c,a,reason,prev,this.outstanding(a.id))).catch(() => this.sent.delete(marker));
      }
    }
    if (job || this.outstanding(a.id)) this.wake(c,a.id);
  }
  wake(c,id) {
    if (this.locks.has(id) || this.active(id)) return;
    this.lock(id, () => this.reconcile(c,id)).catch(() => {}); // 心跳重新核对，不重新派发
  }
  async pulse(c) {
    if (!this.online() || !c) return;
    await this.watch(c).catch(() => {});
    const ids = new Set();
    for (const j of Object.values(this.db.jobs)) {
      if (!this.mine(c,j)) continue;
      if (!j.paused && (j.queue.length || j.temp && !j.cleaned)) ids.add(j.id);
      else if (j.done && !j.queue.length && Date.now()-j.time>7*DAY && !this.outstanding(j.id)) { delete this.db.jobs[j.id]; this.save(); }
    }
    for (const r of Object.values(this.db.pending)) if (this.mine(c,r)) ids.add(r.id);
    for (const id of ids) this.wake(c,id);
  }
  async reconcile(c,id) {
    if (!this.online() || this.active(id)) return;
    const job = this.job(c,id);
    const records = Object.values(this.db.pending).filter(r => this.mine(c,r) && r.id === id);
    if ((!records.length && !job) || job?.paused) return;
    const a = (await c.fetchAgent(id))?.agent;
    if (!this.online() || this.active(id) || job && !this.mine(c,job)) return;
    if (a?.pendingPermissions?.length) {
      this.update(a,'permission');
      return;
    }
    if (running(a)) return;
    for (const r of records) {
      if (!this.mine(c,r) || !this.db.pending[r.message]) continue;
      if (!a || a.archivedAt || r.label && r.label !== a.labels?.wechat || job?.temp && a.labels?.['wechat-temp'] !== job.temp) {
        this.resolved(r); continue;
      }
      const timeline = await c.fetchAgentTimeline(id,{ direction:'tail', limit:120, timeout:8000 });
      const answer = matchReply(timeline.entries || [],r);
      if (!this.mine(c,r) || !this.online() || this.active(id)) return;
      if ((answer == null && Date.now()-r.time<90000) || (answer === '' && Date.now()-r.time<5000)) return;
      const failure = a.status === 'error';
      // 查不到同一条消息时只通知核对，不读取别的轮次，也不重放原指令。
      if (!answer && !failure && job) job.paused = true;
      const result = failure ? '执行出错，请在原任务查看详情。' : answer || '暂未核对到本条消息的回复，请在 Paseo 查看原任务。原消息没有重发。';
      if (!await this.deliver(r,prefix(title(a),failure?'出错':r.direct?'断线补发':'任务完成') + result, answer)) return;
      this.resolved(r);
    }
    if (!job || job.paused || !this.mine(c,job) || this.outstanding(id)) return;
    if (!publicAgent(a)) { delete this.db.jobs[id]; this.save(); return; }
    if (job.queue.length) return this.dispatch(c,a,job,this.decode(job.queue[0]),true);
    if (job.temp && job.done && !job.cleaned) {
      job.cleaned = await archiveTemporary(c,job,Object.values(this.db.spaces));
      this.save();
    }
  }
  async dispatch(c,a,job,text,queued = false) {
    if (!this.mine(c,job)) throw new Error('账号已切换');
    if (queued) job.queue.shift();
    job.done = false; job.time = Date.now();
    const r = this.track(c,a,text);
    const receipt = await c.sendAgentMessage(a.id,text,{ messageId:r.message, activeTurnBehavior:'queue' });
    this.accepted(r);
    return receipt;
  }
  // 临时任务用独立空间。留有同名目录的项目不等于本助手拥有这个工作区。
  async create(c,{ provider, model, modeId, thinking, cwd, name, text, key, temporary }) {
    const tag = uid(), acc = this.account(), field = temporary ? 'wechat-temp':'wechat-task';
    const make = workspaceId => c.createAgent({
      config:{ provider, model, modeId, thinkingOptionId:thinking || undefined, cwd, title:name },
      labels:{ [field]:tag }, idempotencyKey:tag, ...(workspaceId && { workspaceId }),
    });
    const before = temporary && await c.fetchWorkspaces({ includeBackground:true, filter:{cwd} });
    const a = temporary ? await make() : await this.spaces.use(c,acc,key,cwd,make);
    if (!a?.id || a.labels?.[field] !== tag || acc !== this.account()) throw new Error('任务归属未确认，未发送要求');
    const j = this.ensure(c,a);
    if (temporary) Object.assign(j,{ temp:tag, cwd, space:a.workspaceId, owned:!before.pageInfo?.hasMore && !before.entries.some(w => w.id === a.workspaceId) });
    await this.lock(a.id, () => this.dispatch(c,a,j,text));
    return a;
  }
  async list(c) {
    let cursor, list = [];
    do {
      const page = await c.fetchAgents({ scope:'active', page:{ limit:100, ...(cursor && { cursor }) } });
      list.push(...agents(page).filter(publicAgent));
      cursor = page.pageInfo?.hasMore && page.pageInfo.nextCursor;
    } while (cursor && list.length<1000);
    return list.filter(a => !this.db.jobs[a.id] || this.job(c,a.id)).map(a => {
      const j = this.job(c,a.id);
      return { id:a.id, title:title(a), provider:a.provider, model:a.model, queue:j?.queue.length || 0,
        state:j?.paused?'已暂停':a.pendingPermissions?.length?'待审批':a.status==='error'?'出错':running(a)?'运行中':this.outstanding(a.id)?'核对中':'空闲',
        temp:!!j?.temp, time:Date.parse(a.lastActivityAt || a.updatedAt) || 0 };
    }).sort((a,b) => (a.state==='空闲')-(b.state==='空闲') || b.time-a.time);
  }
  async action(c,id,action,value,providers) {
    return this.lock(id,async () => {
      const a = (await c.fetchAgent(id))?.agent;
      if (!publicAgent(a) || a.id!==id) throw new Error('任务已变化，请刷新列表');
      const j = this.ensure(c,a);
      if (action==='queue') {
        if (!value?.trim() || value.length>8000 || j.queue.length>=20) throw new Error('每条要求 1–8000 字，每个任务最多排 20 条');
        j.queue.push(this.encode(value.trim())); this.save();
        if (!running(a) && !j.paused && !this.active(id) && !this.outstanding(id))
          await this.dispatch(c,a,j,this.decode(j.queue[0]),true);
        return '已加入队列：' + title(a);
      }
      if (action==='model') {
        if (running(a) || this.active(id) || this.outstanding(id)) throw new Error('请等当前轮结束或先暂停');
        const pick = checkPick(providers,value);
        if (!pick || pick.provider!==a.provider) throw new Error('仅支持同一服务商内切换');
        await c.applyAgentConfig(id,{ modelId:pick.model, thinkingOptionId:pick.thinking||null },{ expectedProvider:a.provider });
        return '模型已切换：'+pick.model;
      }
      if (action==='pause' || action==='cancel') {
        const interrupt = running(a);
        if (interrupt) await c.cancelAgent(id);
        for (const r of Object.values(this.db.pending)) if (this.mine(c,r) && r.id===id) this.resolved(r);
        j.paused = action==='pause';
        j.interrupted = j.paused && (interrupt || !!j.interrupted);
        if (!j.paused) { j.queue=[]; j.done=true; }
        this.save();
        return j.paused?'已中断当前轮并暂停队列。继续时沿用原会话。':'已取消当前轮并清空助手队列。';
      }
      if (action==='resume') {
        if (!j.paused || running(a) || this.active(id)) throw new Error('仅能继续已经暂停且停止运行的任务');
        j.paused=false;
        const interrupted = j.interrupted;
        j.interrupted = false; this.save();
        if (!interrupted) {
          if (j.queue.length) await this.dispatch(c,a,j,this.decode(j.queue[0]),true);
          return '已恢复队列。';
        }
        await this.dispatch(c,a,j,'继续刚才暂停的工作，先核对已经完成的步骤，不重复执行已完成的操作。');
        return '已在原会话继续，后续按顺序执行排队要求。';
      }
      throw new Error('未知任务操作');
    });
  }
}
module.exports = { TaskDesk };
