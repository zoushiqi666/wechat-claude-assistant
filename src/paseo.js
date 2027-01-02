// 本机 Paseo 的直连层。CLI 只负责定位桌面版的本地管道和打开窗口；
// SDK 复用同一连接，在这里传结构化参数，不经过命令行转义。
const crypto = require('node:crypto');
const token = () => crypto.randomBytes(20).toString('hex');
const quiet = () => {};
const limit = (p, ms, what) => {
  let timer;
  return Promise.race([p, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(what + '超时')), ms);
  })]).finally(() => clearTimeout(timer));
};
const ready = c => c?.getConnectionState().status === 'connected';
const makeClient = endpoint => require('./paseo-sdk.cjs').createLeanHostClient(endpoint, {
  clientType: 'cli', clientId: 'wechat-' + crypto.randomUUID(), connectTimeoutMs: 2500, reconnect: { enabled: false },
});
function catalog(entries) {
  return entries.filter(p => p.enabled !== false && p.status === 'ready' && p.provider).map(p => {
    const list = (p.models || []).filter(m => !!m.id);
    const shown = (p.shownModels || []).map(id => list.find(m => m.id === id)).filter(Boolean);
    const models = (shown.length ? shown : list).map(m => ({
      id: m.id, name: m.label || m.id, default: !!m.isDefault,
      thinking: (m.thinkingOptions || []).map(t => ({ id: t.id, name: t.label || t.id, default: !!t.isDefault })),
    }));
    return { id: p.provider, name: p.label || p.provider, models, modes: (p.modes || []).map(m => m.id) };
  });
}
function checkPick(providers, pick) {
  if (!pick) return null;
  const p = providers.find(p => p.id === pick.provider), m = p?.models.find(m => m.id === pick.model);
  if (!m) throw new Error('Paseo 中没有这个可用模型，请刷新模型列表或选择跟随助手');
  if (pick.thinking && !m.thinking.some(t => t.id === pick.thinking)) throw new Error('该模型没有这个思考强度');
  return { provider: p.id, model: m.id, thinking: pick.thinking || '' };
}
// 会话模式在各服务商那里叫什么。没有对应的退回每次都问；Codex 没有 default，用它自己的默认审批 auto
const MODES = { bypass: ['bypassPermissions', 'full-access'], auto: ['auto-review', 'auto'], edits: ['acceptEdits'], ask: [] };
const STEERS = ['claude', 'codex']; // 能中途插话的服务商，别的收到插话会打断手头的活
const modeFor = (modes, mode) => [...MODES[mode], 'default', 'auto'].find(id => modes.includes(id));
function routeFor(providers, pick, ai, custom, mode = 'ask') {
  const choice = checkPick(providers, pick);
  const provider = choice?.provider || (ai.engine === 'workbuddy' ? 'codebuddy-code' : 'claude');
  const p = providers.find(p => p.id === provider);
  if (!p) throw new Error(`Paseo 已连接，缺少 ${provider === 'claude' ? 'Claude Code' : provider}。请在 Paseo 的服务商设置中安装、启用并登录，或在助手中选择已就绪的模型。`);
  const api = !choice && custom;
  const model = choice ? choice.model : api ? ai.model :
    (ai.model ? p.models.find(m => m.id === ai.model || (provider === 'claude' && m.id.startsWith('claude-' + ai.model + '-')))?.id || ai.model
      : (p.models.find(m => m.default) || p.models[0])?.id);
  const m = p.models.find(m => m.id === model);
  const thinking = choice ? choice.thinking : api || m?.thinking.some(t => t.id === ai.effort) ? ai.effort : '';
  const modeId = modeFor(p.modes, api && mode === 'auto' ? 'ask' : mode); // 自动判断要用 Claude 自己的模型，自定义模型没有
  return { provider, model, thinking: thinking || '', modeId, api: !!api, name: api ? custom.name : p.name };
}
class PaseoLink {
  constructor({ locate, create = makeClient }) {
    this.locate = locate;
    this.create = create;
    this.busy = new Set();
    this.retryAt = 0;
  }
  async client(force = false) {
    if (ready(this.current)) return this.current;
    if (this.join) return this.join;
    if (!force && Date.now() < this.retryAt) return null;
    return this.join = this.connect().finally(() => { this.join = null; });
  }
  async connect() {
    await this.close();
    let c;
    try {
      const ep = await limit(Promise.resolve().then(() => this.locate()), 3500, '定位 Paseo');
      if (!ep || !/^\\\\\.\\pipe\\paseo-[\w.-]+$/i.test(ep)) throw new Error('本机服务未就绪');
      c = this.create(ep);
      await limit(c.connect(), 3200, '连接 Paseo');
      if (!ready(c)) throw new Error('连接已断开');
      this.current = c;
      return c;
    } catch {
      if (c) await c.close().catch(quiet);
      this.retryAt = Date.now() + 5000;
      return null;
    }
  }
  async close() {
    const c = this.current;
    this.current = this.cached = this.fetching = null;
    if (c) await c.close().catch(quiet);
  }
  async providers(c, force = false) {
    if (this.fetching) return this.fetching;
    if (!force && this.cached?.time > Date.now() - 30000) return this.cached.providers;
    const req = limit(c.getProvidersSnapshot(), 8000, '读取 Paseo 模型').then(result => {
      const providers = catalog(result.entries);
      if (this.current === c) this.cached = { time: Date.now(), providers };
      return providers;
    }).finally(() => { if (this.fetching === req) this.fetching = null; });
    return this.fetching = req;
  }
  async inspect(c, link) {
    const a = (await limit(c.fetchAgent(link.id), 8000, '读取会话'))?.agent;
    if (!a || a.archivedAt) return null;
    if (a.id !== link.id || a.labels?.wechat !== link.label) throw new Error('Paseo 会话标识不匹配，请发“新对话”');
    if (a.provider !== link.provider) throw new Error('该会话已在 Paseo 中更换服务商，请发“新对话”重新绑定');
    return a;
  }
  // 先创建无提示词的空会话并持久化 id，再发送一次。超时和断线均不重放。
  async prepare(c, spec) {
    const { route, cwd, title, port, style, admin } = spec;
    const link = spec.existing;
    if (link && link.port === port && link.cwd === cwd && link.provider === route.provider && link.admin === admin && link.api === route.api) {
      const a = await this.inspect(c, link);
      if (a) {
        if (this.busy.has(a.id) || a.activeTurn || a.pendingPermissions?.length || ['running','initializing','waiting'].includes(a.status))
          throw new Error('这条 Paseo 会话正在执行或等待审批，请先处理原任务，再发消息。');
        const patch = {};
        if (link.mode !== route.modeId) patch.modeId = route.modeId;
        if (!route.api && (link.model !== route.model || link.thinking !== route.thinking)) {
          patch.thinkingOptionId = route.thinking || null;
          if (link.model !== route.model) patch.modelId = route.model || null;
        }
        if (Object.keys(patch).length) await c.applyAgentConfig(a.id, patch, { expectedProvider: route.provider });
        Object.assign(link, { model: route.model, thinking: route.thinking, mode: route.modeId });
        link.workspaceId = a.workspaceId || link.workspaceId;
        return link;
      }
    }
    const label = 'wx-' + token(), mcp = token(), gate = route.api ? token() : null;
    const base = 'http://127.0.0.1:' + port;
    const config = {
      provider: route.provider, cwd, title, model: route.model, modeId: route.modeId,
      ...(route.thinking && !route.api && { thinkingOptionId: route.thinking }),
      systemPrompt: style, mcpServers: { wechat: { type: 'http', url: base + '/wx-' + mcp } },
      toolPolicy: { preapproved: spec.tools.map(tool => ({ kind: 'mcp', server: 'wechat', tool })), unmatched: admin ? 'ask' : 'deny' },
    };
    const env = gate && {
      ANTHROPIC_BASE_URL: base + '/api-' + gate, ANTHROPIC_AUTH_TOKEN: 'local',
      ANTHROPIC_MODEL: route.model, ANTHROPIC_DEFAULT_OPUS_MODEL: route.model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: route.model, ANTHROPIC_DEFAULT_HAIKU_MODEL: route.model,
      ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', NO_PROXY: '127.0.0.1,localhost',
    };
    const release = spec.register?.(mcp);
    let a;
    try {
      a = await limit(c.createAgent({ config, ...(env && { env }), ...(spec.workspaceId && { workspaceId: spec.workspaceId }), labels: { wechat: label }, idempotencyKey: label }), 50000, '创建 Paseo 对话');
    } finally { release?.(); }
    if (!a?.id || a.labels?.wechat !== label || a.provider !== route.provider) throw new Error('Paseo 未返回匹配的会话编号');
    return { id: a.id, workspaceId: a.workspaceId, label, mcp, gate, cwd, port, admin, api: route.api, provider: route.provider, model: route.model, thinking: route.thinking, mode: route.modeId };
  }
  async turn(c, link, prompt, { control, permission, accepted, steered = quiet, messageId = crypto.randomUUID() }) {
    if (this.busy.has(link.id)) throw new Error('会话正在执行，请稍后再发');
    this.busy.add(link.id);
    control.cancel = () => { control.stopped = true; return c.cancelAgent(link.id).catch(quiet); };
    try {
      if (control.stopped) return null;
      const first = limit(c.sendAgentMessage(link.id, prompt, {
        messageId, activeTurnBehavior: 'queue',
      }), 30000, '发送到 Paseo');
      let added = 0, adding = first.catch(quiet); // 插了几句，最近一句什么时候插完
      const texts = []; // 它刚好做完时才插进去的，会再开一轮，前一轮说的也要给主人看
      if (STEERS.includes(link.provider)) control.add = text => { // 中途插话，它做完手头那一步就看到。返回插进去没有
        if (control.stopped || control.done) return false;
        const id = crypto.randomUUID();
        added++;
        return adding = adding.then(() => { steered(id); return limit(c.sendAgentMessage(link.id, text, { messageId: id, activeTurnBehavior: 'steer' }), 30000, '插话'); }).then(() => true, () => false);
      };
      accepted(await first);
      while (!control.stopped) {
        const before = added, result = await c.waitForFinish(link.id, 30000);
        if (control.stopped) return null;
        if (result.status === 'timeout') continue;
        if (result.status === 'permission') {
          const ask = result.final?.pendingPermissions?.[0] || (await c.fetchAgent(link.id))?.agent?.pendingPermissions?.[0];
          if (!ask?.id) throw new Error('Paseo 等待审批，请在电脑上查看');
          const response = await permission(ask);
          if (control.stopped) return null;
          if (response) await c.respondToPermissionAndWait(link.id, ask.id, response, 15000);
          continue;
        }
        if (added !== before) { await adding; if (result.lastMessage) texts.push(result.lastMessage); continue; } // 等的时候插过话，再看一眼是不是真做完了
        if (result.status !== 'idle') throw new Error(result.error || 'Paseo 返回了执行错误');
        control.done = true;
        const u = result.final?.lastUsage;
        return { text: [...new Set([...texts, result.lastMessage])].filter(Boolean).join('\n\n') || '（任务已完成，没有文字回复）', model: link.api ? link.model : result.final?.model || link.model,
          thinking: link.api ? link.thinking : result.final?.effectiveThinkingOptionId || link.thinking,
          usage: { input_tokens: u?.inputTokens || 0, output_tokens: u?.outputTokens || 0, cache_read_input_tokens: u?.cachedInputTokens || 0 } };
      }
      return null;
    } finally { this.busy.delete(link.id); }
  }
}
// Windows 版 CLI 的 agent open 仅寻找 LOCALAPPDATA 下的默认目录。
// 对自选安装路径使用 CLI 同一条内部链接，直接交给已定位的桌面程序。
function openDesktop(exe, serverId, agentId, launch = require('node:child_process').spawn) {
  if (!exe || !serverId || !agentId) throw new Error('Paseo 缺少主机或会话编号');
  const url = `paseo://h/${encodeURIComponent(serverId)}/agent/${encodeURIComponent(agentId)}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    k === 'PASEO_HOME' || !/^(ELECTRON_|PASEO|KPBOT|CLAUDE|ANTHROPIC)/i.test(k)));
  return new Promise((resolve, reject) => {
    const child = launch(exe, [url], { detached: true, stdio: 'ignore', env, windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
module.exports = { PaseoLink, STEERS, catalog, checkPick, modeFor, routeFor, openDesktop };
