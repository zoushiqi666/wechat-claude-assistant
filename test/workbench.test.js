const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WorkspacePool, archiveTemporary, choose, classify, validateRules, matchReply, digest, ShareSession, AgentFeed } = require('../src/workbench.js');
const { TaskDesk } = require('../src/desk.js');
const { catalog } = require('../src/paseo.js');
const cwd = 'D:\\示例工作区', host='self', key='filehelper', account='owner';
const providers = catalog([
  {provider:'claude',status:'ready',models:[{id:'opus',thinkingOptions:[{id:'high'}]}]},
  {provider:'codex',status:'ready',models:[{id:'astra',thinkingOptions:[{id:'medium'}]}]},
  {provider:'ccb',status:'ready',models:[{id:'flash',thinkingOptions:[{id:'low'}]}]},
]);
function fixture() {
  const a={id:'job',title:'本机用例',provider:'claude',cwd,status:'idle',labels:{'wechat-temp':'tag'},workspaceId:'w'};
  const w={id:'w',workspaceDirectory:cwd,workspaceKind:'directory'};
  const calls=[], entries=[], deliveries=[], events=[];
  const c = {
    getLastServerInfoMessage:()=>({serverId:host}),
    fetchAgent:async()=>({agent:a}),fetchWorkspace:async()=>w,
    fetchAgents:async()=>({entries:[{agent:a}],pageInfo:{hasMore:false}}),
    listTerminals:async()=>({terminals:[]}),
    archiveWorkspace:async (...args)=>{calls.push(args);return {archivedAt:'now'};},
    fetchAgentTimeline:async()=>({entries}),
    sendAgentMessage:async(id,text,opts)=>{calls.push({id,text,opts}); return {messageId:opts.messageId};},
    cancelAgent:async id=>{calls.push({cancel:id});a.status='idle';},
    applyAgentConfig:async(id,p)=>calls.push({id,p}),
  };
  const state={account,online:true};
  const create=(db={})=>new TaskDesk({db,save(){},account:()=>state.account,online:()=>state.online,active:()=>false,
    encode:t=>Buffer.from(t).toString('base64'), decode:t=>Buffer.from(t,'base64').toString(),
    deliver:async(r,text)=>{deliveries.push([r.message,text]);return true;},event:async(...args)=>events.push(args)});
  const desk=create();
  const job={id:'job',temp:'tag',space:'w',host,acc:account,cwd,owned:true};
  return {a,w,c,calls,entries,deliveries,events,create,desk,state,job};
}
test('同聊天并发串行准备，重启和大小写变化后复用工作区',async()=>{
  const {c}=fixture(), db={}, pool=new WorkspacePool(db,()=>{}), seen=[];
  const create=async id=>{seen.push(id);return {workspaceId:id||'w'};};
  await Promise.all([pool.use(c,account,key,cwd,create),pool.use(c,account,key,cwd,create)]);
  await new WorkspacePool(db,()=>{}).use(c,account,key,cwd.toLowerCase(),create);
  assert.deepEqual(seen,[undefined,'w','w']);
});
test('跨账号、聊天、主机与工作目录不能串工作区',async()=>{
  const {c}=fixture(), p=new WorkspacePool({},()=>{});
  const create=async id=>{assert(!id);return {workspaceId:'w'}};
  await p.use(c,account,key,cwd,create);
  await p.use(c,account,'group',cwd,create);
  await p.use(c,'other',key,cwd,create);
  await p.use(c,account,key,cwd+'x',create);
  c.getLastServerInfoMessage=()=>({serverId:'other'});
  await p.use(c,account,key,cwd,create);
});
test('3.6 旧任务仅在标签一致时继承，归档后不使用旧 ID',async()=>{
  const {c,a}=fixture(), p=new WorkspacePool({},()=>{});
  a.labels.wechat='old';p.seed(account,key,{id:a.id,cwd,label:'old'});
  assert.equal((await p.use(c,account,key,cwd,async id=>({workspaceId:id}))).workspaceId,'w');
  c.fetchWorkspace=async()=>null;
  assert.equal((await p.use(c,account,key,cwd,async id=>({workspaceId:id}))).workspaceId,undefined);
});
test('首次创建失败后解锁，不保留错误绑定',async()=>{
  const {desk,c}=fixture();
  await assert.rejects(desk.spaces.use(c,account,key,cwd,async()=>{throw Error('断线')}),/断线/);
  assert.equal(desk.spaces.locks.size,0);
  assert.equal(Object.keys(desk.db.spaces).length,0);
});
test('专属临时工作区仅在完成且无其他任务时归档，不强制',async()=>{
  const {job,c,calls}=fixture();
  assert.equal(await archiveTemporary(c,job,[]),'已归档');
  assert.deepEqual(calls,[['w']]);
});
for (const [name,modify] of Object.entries({
  '正式任务':({job})=>delete job.temp,
  '不是本实例创建':({job})=>job.owned=false,
  '不同主机':({job})=>job.host='elsewhere',
  '旧任务标签不符':({a})=>a.labels={},
  '正在执行':({a})=>a.status='running',
  '待审批':({a})=>a.pendingPermissions=[{id:'p'}],
  '用户重命名':({w})=>w.title='正式项目',
  '固定工作区':({w})=>w.pinnedAt='now',
  '另有任务':({c})=>c.fetchAgents=async()=>({entries:[{agent:{id:'other'}}]}),
  '还有未列出的任务':({c})=>c.fetchAgents=async()=>({pageInfo:{hasMore:true}}),
  '终端占用':({c})=>c.listTerminals=async()=>({terminals:[{}]}),
  'Git 工作树':({w})=>w.workspaceKind='worktree',
  '目录已变化':({w})=>w.workspaceDirectory='C:\\other',
  '固定聊天绑定':({fixed})=>fixed.push({id:'w'}),
})) test('保留：'+name,async()=>{
  const f=fixture(),fixed=[];modify({...f,fixed});
  assert.equal(await archiveTemporary(f.c,f.job,fixed),'保留');assert.equal(f.calls.length,0);
});
test('Paseo 返回归档警告时不强制、不误报成功',async()=>{
  const {job,c}=fixture();let count=0;c.archiveWorkspace=async()=>{count++;return {warnings:['未保存']}};
  assert.equal(await archiveTemporary(c,job,[]),'保留');assert.equal(count,1);
});
test('事件：初始快照不推送、完成和审批可达、重复连接只订阅一次',async()=>{
  const {c,a}=fixture();let subscriber,opens=0,closes=0;const seen=[];
  c.observeAgents=()=>{opens++;return {ready:Promise.resolve(),subscribe(v){subscriber=v;return ()=>{}},release(){closes++;}}};
  const feed=new AgentFeed((_,reason)=>seen.push(reason));await feed.attach(c);await feed.attach(c);
  subscriber.snapshot({entries:[{agent:{...a,status:'running'}}]});
  assert.equal(seen.length,0);
  subscriber.update({kind:'upsert',agent:a});
  subscriber.update({payload:{kind:'upsert',agent:{...a,pendingPermissions:[{id:'p'}]}}});
  assert.deepEqual(seen,['finished','permission']);
  subscriber.update({kind:'remove',agentId:a.id});assert.equal(feed.items.size,0);
  feed.close();subscriber.update({kind:'upsert',agent:a});
  assert.equal(feed.items.size,0);assert.equal(opens,1);assert.equal(closes,1);
});
test('相同审批事件只通知一次，子任务、归档任务不提醒',async()=>{
  const {c,a,desk,events}=fixture();desk.feed.c=c;
  const ask={...a,pendingPermissions:[{id:'p'}]};
  desk.feed.put(ask);desk.feed.put(ask);
  desk.feed.put({...ask,id:'helper',labels:{'paseo.parent-agent-id':'other'}});
  desk.feed.put({...ask,id:'archived',archivedAt:'now'});
  assert.equal(events.length,1);assert.equal(events[0][2],'permission');
});
test('恢复：按原消息 ID 取答复，跳过其他轮次',()=>{
  const entries=[{type:'user_message',messageId:'u1'}, {type:'assistant_message',text:'第一轮'},
    {type:'user_message',messageId:'u2'},{type:'assistant_message',text:'第二轮'}];
  assert.equal(matchReply(entries,{message:'u1'}),'第一轮');
  assert.equal(matchReply(entries,{message:'missing'}),null);
  assert.equal(matchReply([{turnId:'1',item:entries[0]},{turnId:'2',item:entries[1]}],{message:'u1'}),'');
});
test('恢复：中途插过话时，一直取到最后一句的答复',()=>{
  const say=(messageId,text)=>[{type:'user_message',messageId},{type:'assistant_message',text}];
  const entries=[...say('u1','先做'),...say('s1','改好了'),...say('u2','别的')];
  assert.match(matchReply(entries,{message:'u1',steers:['s1']}),/改好了/);
  assert.doesNotMatch(matchReply(entries,{message:'u1',steers:['s1']}),/别的/);
});
test('恢复：兼容无编号旧消息，重复同文时不猜测',()=>{
  const time=Date.now(),r={time,hash:digest('相同'),message:'u'};
  const e={timestamp:new Date(time).toISOString(),item:{type:'user_message',text:'相同'}};
  assert.equal(matchReply([e,{item:{type:'assistant_message',text:'答复'}}],r),'答复');
  assert.equal(matchReply([e,e],r),null);
});
test('恢复：重启后原回执仅补发一次，不重复提交请求，记录里没有原文',async()=>{
  const {c,a,desk,entries,create,deliveries,calls}=fixture();
  const r=desk.track(c,a,'原始要求',{direct:true});desk.accepted(r);
  assert(!JSON.stringify(desk.db).includes('原始要求'));
  const next=create(structuredClone(desk.db));
  entries.push({item:{type:'user_message',clientMessageId:r.message}},{item:{type:'assistant_message',text:'恢复成功'}});
  await next.reconcile(c,a.id);await next.reconcile(c,a.id);
  assert.equal(calls.length,0);assert.equal(deliveries.length,1);assert.match(deliveries[0][1],/恢复成功/);
});
test('恢复：离线、换号或原任务仍运行时不补发',async()=>{
  const {c,a,desk,deliveries,state}=fixture();desk.track(c,a,'原始要求');
  state.online=false;await desk.reconcile(c,a.id);
  state.online=true;state.account='other';await desk.reconcile(c,a.id);
  state.account=account;a.status='running';await desk.reconcile(c,a.id);
  assert(!deliveries.length && desk.outstanding(a.id));
});
test('智能路由：快速闲聊、Codex 编程、深度分析和承接追问',()=>{
  assert.equal(choose(providers,{},'你好').pick.model,'flash');
  assert.equal(choose(providers,{},'帮忙修复 Python 报错').pick.provider,'codex');
  assert.equal(choose(providers,{},'对比两种方案').pick.thinking,'high');
  assert.equal(classify('继续','code'),'code');
});
test('自定义 API 和指定模型优先；无效的强度不保存',()=>{
  const rules=validateRules(providers,{enabled:true,chat:'local',code:{provider:'claude',model:'opus',thinking:'high'}});
  assert.equal(choose(providers,rules,'你好').pick,null);
  assert.equal(choose(providers,rules,'代码').pick.model,'opus');
  assert.throws(()=>validateRules(providers,{enabled:true,code:{provider:'claude',model:'opus',thinking:'invalid'}}));
});
test('路由预览不改变后续上下文；用户主动清空后恢复默认',()=>{
  const {desk}=fixture();desk.configure(providers,{enabled:true});
  desk.route(key,'分析',providers);desk.route(key,'写脚本',providers,true);
  assert.equal(desk.route(key,'继续',providers).kind,'deep');
  desk.last(key,true);assert.equal(desk.route(key,'继续',providers).kind,'chat');
});
test('控制台按先入先出串行推进，重复事件不重发',async()=>{
  const {c,a,desk,calls,entries}=fixture();
  await Promise.all(['甲','乙','丙'].map(x=>desk.action(c,a.id,'queue',x)));
  assert.equal(calls.length,1);assert.equal(calls[0].text,'甲');assert.equal(desk.job(c,a.id).queue.length,2);
  for (let i=0;i<3;i++) {
    entries.push({type:'user_message',messageId:calls[i].opts.messageId},{type:'assistant_message',text:'完成'});
    await desk.reconcile(c,a.id);
  }
  assert.deepEqual(calls.map(v=>v.text),['甲','乙','丙']);
});
test('暂停当前轮、保留排队、原会话继续；取消只清本任务',async()=>{
  const {c,a,desk,calls}=fixture();a.status='running';
  await desk.action(c,a.id,'pause');await desk.action(c,a.id,'queue','稍后补充');
  assert.equal(calls.length,1);assert.equal(calls[0].cancel,a.id);
  await desk.action(c,a.id,'resume');assert.match(calls[1].text,/继续刚才/);
  await desk.action(c,a.id,'cancel');assert.equal(desk.job(c,a.id).queue.length,0);
});
test('空闲任务暂停后恢复只派排队消息，不凭空发送继续',async()=>{
  const {c,a,desk,calls}=fixture();
  await desk.action(c,a.id,'pause');await desk.action(c,a.id,'queue','下一件');await desk.action(c,a.id,'resume');
  assert.deepEqual(calls.map(x=>x.text),['下一件']);
});
test('切换模型验证服务商和运行状态，不误改其他会话',async()=>{
  const {c,a,desk,calls}=fixture();
  await assert.rejects(desk.action(c,a.id,'model',{provider:'ccb',model:'flash'},providers));
  a.status='running';await assert.rejects(desk.action(c,a.id,'model',{provider:'claude',model:'opus'},providers));
  a.status='idle';await desk.action(c,a.id,'model',{provider:'claude',model:'opus'},providers);
  assert.deepEqual(calls,[{id:a.id,p:{modelId:'opus',thinkingOptionId:null}}]);
});
test('屏幕共享默认关；不能把整屏当指定窗口发送',()=>{
  const share=new ShareSession();assert.throws(()=>share.request(account,false),/共享/);
  share.start(account,'monitor');assert.throws(()=>share.request(account,true),/整屏/);
  assert.throws(()=>share.request('other',false));
});
test('窗口请求一次有效、绑定账号、限频、过期与停止',()=>{
  let now=1;const share=new ShareSession(()=>now),{token,expires}=share.start(account,'window');
  share.request(account,true);
  const {request}=share.command(account,{action:'check',token});
  const frame={action:'frame',token,request,jpg:'data:image/jpeg;base64,/9j/2Q=='};
  assert.throws(()=>share.command('other',frame));
  assert(share.command(account,frame).buffer);assert.throws(()=>share.command(account,frame));
  assert.throws(()=>share.request(account,true));now+=6000;share.request(account,true);
  share.command(account,{action:'end',token});assert.throws(()=>share.request(account,true));
  share.start(account,'window');now=expires+10000;assert(!share.valid(account));
});
test('关闭页面后心跳失效，过期、异源或非图片数据被拒绝',()=>{
  let now=1;const share=new ShareSession(()=>now),{token}=share.start(account,'browser');
  share.request(account,false);const {request}=share.command(account,{action:'check',token});
  assert.throws(()=>share.command(account,{action:'frame',token:'wrong',request}));
  assert.throws(()=>share.command(account,{action:'frame',token,request,jpg:'data:image/jpeg;base64,AAAA'}));
  now+=21000;assert(!share.valid(account));
});
