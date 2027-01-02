const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PaseoLink, catalog, checkPick, modeFor, routeFor, openDesktop } = require('../src/paseo.js');
const { convert } = require('../src/formats.js');

const pipe = '\\\\.\\pipe\\paseo-owner-fixture';
test('自定义安装目录：按真实主机和会话打开，参数编码且不传机器人变量', async () => {
  const file = 'D:\\Program Files\\Paseo\\Paseo.exe';
  await openDesktop(file, 'host/one', 'id #2', (exe, args, options) => {
    assert.equal(exe, file);
    assert.deepEqual(args, ['paseo://h/host%2Fone/agent/id%20%232']);
    assert(!Object.keys(options.env).some(k => /^(KPBOT|ELECTRON_|ANTHROPIC)/i.test(k)));
    const child = Object.assign(new EventEmitter(), { unref() {} });
    process.nextTick(() => child.emit('spawn'));
    return child;
  });
});
const entries = [
  { provider: 'claude', status: 'ready', label: 'Claude', enabled: true, env: { key: 'local-only' }, modes: [{ id: 'default' }],
    models: [{ id: 'claude-sonnet-5', isDefault: true, thinkingOptions: [{ id: 'high' }] }, { id: 'other' }], shownModels: ['claude-sonnet-5'] },
  { provider: 'cpr', status: 'ready', models: [{ id: 'gpt-6.3-astra', thinkingOptions: [{ id: 'medium' }] }] },
  { provider: 'codebuddy-code', status: 'ready', models: [{ id: 'hy3' }] },
  { provider: 'offline', status: 'error' }, { provider: 'disabled', status: 'ready', enabled: false },
];
const providers = catalog(entries);
const api = { name: '自定义', key: 'private-key', url: 'https://test.invalid' };
const ai = { engine: 'api-fake', model: '自定义模型', effort: 'high' };
const spec = { cwd: 'D:\\本地 工作', title: '好友备注', style: '测试', admin: true, port: 30200, tools: ['reply_now'], route: routeFor(providers, null, ai, api) };
function stub() {
  const calls = [], store = new Map();
  let connected = false;
  const c = {
    calls, store, async connect() { connected = true; }, async close() { connected = false; },
    getConnectionState: () => ({ status: connected ? 'connected' : 'disconnected' }),
    async getProvidersSnapshot() { calls.push('list'); return { entries }; },
    async createAgent(req) {
      calls.push(req);
      const id = 'task-' + calls.length, agent = { id, labels: req.labels, status:'idle', provider:req.config.provider };
      store.set(id, agent); return agent;
    },
    async fetchAgent(id) { return { agent: store.get(id) }; },
    async applyAgentConfig(id, patch) { calls.push({ id, patch }); },
    async sendAgentMessage(id, text, options) { calls.push({ id, text, options }); return { deliveryStatus: 'queued' }; },
    async waitForFinish() { return { status: 'idle', lastMessage: '答复', final: { lastUsage: { inputTokens: 8, outputTokens: 5 } } }; },
  };
  return c;
}
const make = c => new PaseoLink({ locate: () => pipe, create: () => c });
const pending = () => ({ control: {}, accepted() {}, permission() { throw Error('unexpected'); } });
test('仅公开已启用、就绪且可见的模型，排除上游环境和密钥', () => {
  assert.deepEqual(providers.map(p => p.id), ['claude','cpr','codebuddy-code']);
  assert.equal(providers[0].models.length, 1);
  assert(!JSON.stringify(providers).includes('local-only'));
});
test('跟随模式匹配 Claude、CodeBuddy 和自定义模型，手动选项优先', () => {
  assert.equal(routeFor(providers, null, { engine: 'claude', model: 'sonnet' }).model, 'claude-sonnet-5');
  assert.equal(routeFor(providers, null, { engine: 'workbuddy' }).provider, 'codebuddy-code');
  assert.equal(spec.route.api, true);
  assert.equal(routeFor(providers, { provider:'cpr',model:'gpt-6.3-astra',thinking:'medium' }, ai, api).api, false);
});
test('模型消失或强度不受支持时拒绝保存，不偷偷替换模型', () => {
  assert.throws(() => checkPick(providers, { provider:'missing',model:'x' }), /可用模型/);
  assert.throws(() => checkPick(providers, { provider:'cpr',model:'gpt-6.3-astra',thinking:'max' }), /强度/);
  assert.throws(() => routeFor([], null, ai, api), /缺少/);
});
test('仅连接本机 Paseo 命名管道；远程和空地址不发请求', async () => {
  for (const target of ['https://test.invalid', '127.0.0.1:6767', undefined, '\\\\.\\pipe\\other']) {
    let called = false;
    const link = new PaseoLink({ locate: () => target, create() { called = true; } });
    assert.equal(await link.client(), null); assert(!called);
  }
});
test('离线退回独立会话、冷却期和手动重连', async () => {
  let count = 0;
  const c = stub(), link = new PaseoLink({ locate: () => ++count > 1 ? pipe : undefined, create: () => c });
  assert.equal(await link.client(), null); assert.equal(await link.client(), null);
  assert.equal(count, 1); assert.equal(await link.client(true), c);
});
test('多聊天并发只创建一次连接；目录缓存、刷新和重连', async () => {
  let n = 0;
  const c = stub(), link = new PaseoLink({ locate() { n++; return pipe; }, create: () => c });
  await Promise.all([link.client(), link.client(), link.client()]);
  await Promise.all([link.providers(c), link.providers(c)]); await link.providers(c);
  assert.deepEqual([n, c.calls.length], [1, 1]);
  await link.providers(c, true); assert.equal(c.calls.length, 2);
  await c.close(); await link.client(); await link.providers(c); assert.deepEqual([n,c.calls.length], [2,3]);
});
test('API 密钥不进模型配置、标签、网关进程环境和任务绑定', async () => {
  const c = stub(), link = make(c), a = await link.prepare(c, spec);
  const req = c.calls[0];
  assert.equal(req.config.title, spec.title);
  assert.equal(req.config.provider, 'claude');
  assert.equal(req.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:30200/api-' + a.gate);
  assert.equal(req.initialPrompt, undefined); assert(a.mcp !== a.gate);
  assert(!JSON.stringify([a,req]).includes(api.key));
  assert(!JSON.stringify([a,req]).includes(api.url));
});
test('各聊天独立，同一聊天重启后找回绑定', async () => {
  const c=stub(), link=make(c), a=await link.prepare(c,spec), b=await link.prepare(c,spec);
  assert.notEqual(a.id,b.id); assert.notEqual(a.mcp,b.mcp); assert.notEqual(a.gate,b.gate);
  const again = await make(c).prepare(c, { ...spec,existing:JSON.parse(JSON.stringify(a)) });
  assert.equal(again.id,a.id); assert.equal(c.calls.length,2);
});
test('撤销管理员、更换目录或端口后重建，普通聊天不自动批准通用工具', async () => {
  const c=stub(), link=make(c), existing=await link.prepare(c,spec);
  for (const change of [{cwd:'D:\\新目录'},{port:32100},{admin:false}]) {
    const b=await link.prepare(c,{...spec,existing,...change}); assert.notEqual(b.id,existing.id);
  }
  assert.equal(c.calls.at(-1).config.toolPolicy.unmatched,'deny');
});
test('防止标签错配、其他客户端运行中被打断、误接旧归档', async () => {
  const c=stub(), link=make(c), existing=await link.prepare(c,spec), a=c.store.get(existing.id);
  await assert.rejects(link.inspect(c,{...existing,label:'other'}),/不匹配/);
  a.status='running'; await assert.rejects(link.prepare(c,{...spec,existing}),/正在执行/);
  a.archivedAt = '2026'; assert.notEqual((await link.prepare(c,{...spec,existing})).id,existing.id);
});
test('原生模型切换用 SDK modelId 字段，保留任务和思考强度', async () => {
  const c=stub(), link=make(c), route={provider:'cpr',model:'a',api:false,thinking:'low'};
  const existing=await link.prepare(c,{...spec,route});
  const next=await link.prepare(c,{...spec,route:{...route,model:'b',thinking:'medium'},existing});
  assert.equal(next.id,existing.id); assert.deepEqual(c.calls.at(-1).patch,{modelId:'b',thinkingOptionId:'medium'});
});
test('会话模式换成各服务商自己的编号，没有的退回每次都问', () => {
  const claude = ['plan','default','acceptEdits','auto','bypassPermissions'], codex = ['auto','auto-review','full-access'];
  const ids = modes => ['bypass','auto','edits','ask'].map(m => modeFor(modes, m));
  assert.deepEqual(ids(claude), ['bypassPermissions','auto','acceptEdits','default']);
  assert.deepEqual(ids(codex), ['full-access','auto-review','auto','auto']);
  assert.deepEqual(ids(['default']), Array(4).fill('default'));
  assert.equal(modeFor([], 'bypass'), undefined);
});
test('换会话模式不重开对话', async () => {
  const c=stub(), link=make(c), route={provider:'claude',model:'a',api:false,thinking:'low',modeId:'default'};
  const existing=await link.prepare(c,{...spec,route});
  assert.equal(c.calls.at(-1).config.modeId,'default');
  const next=await link.prepare(c,{...spec,route:{...route,modeId:'bypassPermissions'},existing});
  assert.equal(next.id,existing.id); assert.deepEqual(c.calls.at(-1).patch,{modeId:'bypassPermissions'});
  const n=c.calls.length; await link.prepare(c,{...spec,route:{...route,modeId:'bypassPermissions'},existing:next});
  assert.equal(c.calls.length,n);
});
test('中途插话：等它真做完，插话前后的答复都给；不支持的服务商没有插话', async () => {
  const c=stub(), link=make(c), ctx=pending(), ids=[], ends=[];
  c.waitForFinish=()=>new Promise(r=>ends.push(r));
  const active=link.turn(c,{id:'s',provider:'claude'},'原话',{...ctx,steered:id=>ids.push(id)});
  await new Promise(r=>setImmediate(r));
  assert.equal(await ctx.control.add('改成蓝色'),true);
  const sent=c.calls.at(-1); assert.equal(sent.text,'改成蓝色'); assert.equal(sent.options.activeTurnBehavior,'steer'); assert.deepEqual(ids,[sent.options.messageId]);
  ends[0]({status:'idle',lastMessage:'第一段'}); await new Promise(r=>setTimeout(r,20));
  ends[1]({status:'idle',lastMessage:'改好了'});
  assert.equal((await active).text,'第一段\n\n改好了');
  assert.equal(await ctx.control.add('晚了'),false);
  const other=pending(); await link.turn(stub(),{id:'w',provider:'codebuddy-code'},'x',other); assert.equal(other.control.add,undefined);
});
test('等待超时只轮询，不重复提交；读取最后一条回复与用量', async () => {
  const c=stub(), link=make(c), wait=c.waitForFinish; let calls=0;
  c.waitForFinish = () => ++calls===1 ? {status:'timeout'} : wait();
  const result=await link.turn(c,{id:'one'},'消息',pending());
  assert.equal(result.text,'答复'); assert.equal(result.usage.input_tokens,8); assert.equal(c.calls.length,1);
  assert.equal(c.calls[0].options.activeTurnBehavior,'queue'); assert(c.calls[0].options.messageId);
});
test('接单后掉线不重放，失败也释放忙碌标记', async () => {
  const c=stub(), link=make(c);
  c.waitForFinish=async()=>{throw Error('断开')};
  await assert.rejects(link.turn(c,{id:'x'},'只发一次',pending()),/断开/);
  assert.equal(c.calls.length,1); assert.equal(link.busy.size,0);
});
test('审批按 agentId 和 requestId 回传，电脑已处理时不重复提交', async () => {
  const c=stub(), link=make(c), wait=c.waitForFinish, replies=[];
  let n=0; c.waitForFinish=()=> ++n<3 ? {status:'permission',final:{pendingPermissions:[{id:'p'+n}]}} : wait();
  c.respondToPermissionAndWait=(id,rid,r)=>replies.push({id,rid,r});
  await link.turn(c,{id:'a'},'审批',{...pending(),permission:q=>q.id==='p2'?null:{behavior:'deny'}});
  assert.deepEqual(replies,[{id:'a',rid:'p1',r:{behavior:'deny'}}]);assert.equal(c.calls.length,1);
});
test('同一任务并发保护，停止只中断自己的直连任务',async()=>{
  const c=stub(), link=make(c), ctx=pending(), ids=[];let wake;
  c.waitForFinish=()=>new Promise(r=>wake=r);
  c.cancelAgent=async id=>{ids.push(id);wake({status:'idle'})};
  const active=link.turn(c,{id:'only'},'A',ctx);
  await new Promise(r=>setImmediate(r));
  await assert.rejects(link.turn(c,{id:'only'},'B',pending()),/正在执行/);
  await ctx.control.cancel(); assert.equal(await active,null); assert.deepEqual(ids,['only']);
});
test('Claude 格式本机转发重写鉴权与模型，不带本机请求头',async t=>{
  let call;
  t.mock.method(globalThis,'fetch',async (url,o)=>{call={url,o};return Response.json({type:'message'})});
  const res=Object.assign(new EventEmitter(),{writeHead(code){this.code=code;return this},write(){},end(){}});
  await convert({format:'anthropic',url:api.url,key:api.key,model:'custom'}, {method:'POST',headers:{authorization:'local','x-local-only':'secret'}},res,'/v1/messages','{"model":"claude","messages":[]}');
  assert.equal(call.url,api.url+'/v1/messages'); assert.equal(call.o.headers['x-api-key'],api.key);
  assert.equal(JSON.parse(call.o.body).model,'custom'); assert.equal(call.o.headers['x-local-only'],undefined);
  assert.equal(call.o.redirect,'error'); assert.equal(res.code,200);
});
