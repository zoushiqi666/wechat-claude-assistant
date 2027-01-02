// 单独运行 direct 时，把模型请求定向到本机模拟服务；仅对本轮带标签的任务做归档。
const path = require('node:path'), fs = require('node:fs'), http = require('node:http');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
async function start(dir) {
  const pipe = process.env.WX_TEST_PIPE;
  assert(pipe?.startsWith('\\\\.\\pipe\\paseo-'), '请将 paseo status --json 的本地 ownerEndpoint 设置为 WX_TEST_PIPE');
  const key = 'sk-local-fixture', calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + key) return res.writeHead(401).end();
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const parts = []; for await (const p of req) parts.push(p);
    const b = JSON.parse(Buffer.concat(parts));
    calls.push({ model: b.model, tier: Object.hasOwn(b, 'service_tier'), effort: b.reasoning_effort, messages: b.messages.length, mcp: JSON.stringify(b.tools || []).includes('mcp__wechat__'), blue: JSON.stringify(b.messages).includes('颜色改成蓝色') });
    if (JSON.stringify(b.messages.at(-1)).includes('慢慢写')) await new Promise(r=>setTimeout(r,4000));
    if (JSON.stringify(b.messages.at(-1)).includes('模拟微信掉线')) await new Promise(r=>setTimeout(r,1200));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const write = /验证拒绝路径|慢慢写/.test(JSON.stringify(b.messages.at(-1))) && b.messages.at(-1)?.role === 'user';
    const events = [write ? { choices: [{ delta: { tool_calls: [{ index: 0, id: 'wx-deny', type: 'function', function: {
      name: 'Write', arguments: JSON.stringify({ file_path: path.join(cwd, 'denied.txt'), content: 'fixture' }),
    } }] }, finish_reason: 'tool_calls' }] } :
      { choices: [{ delta: { content: '模拟答复' + calls.length }, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 16, completion_tokens: 5 } }];
    for (const e of events) res.write('data: ' + JSON.stringify(e) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const stored = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    'Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()),$null,"CurrentUser"))'],
    { input: key, windowsHide: true, encoding: 'utf8' }).trim();
  const model = 'gpt-6.3-astra', ai = { engine: 'api-local', model, effort: 'high', tier: 'fast' };
  const cwd = path.join(fs.realpathSync.native(dir), 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const state = { acc: 'boss', mode: 'ask', workDir: cwd, ai, apis: [{ id: ai.engine, model, models: [model], key: stored, format: 'openai', name: '本机模拟 GPT', url: 'http://127.0.0.1:' + server.address().port + '/v1' }],
    memory: { on: false, dir: '' }, autoNote: { on: false }, paseo: { direct: true, sync: false, push: 'off' } };
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify(state));
  return { key, calls, async close() {
    server.close();
    const { createLeanHostClient } = require('../dist/app/payload/paseo-sdk.cjs');
    const c = createLeanHostClient(pipe, { clientType:'cli', clientId:'wx-fixture-clean-' + process.pid, reconnect: { enabled: false } });
    try {
      await c.connect();
      // 清理仅限这一轮随机生成的独立模拟项目，不按显示名删工作区。
      const norm = p => path.resolve(p || '.').toLowerCase();
      assert(/^wxbot-[a-z0-9]+$/i.test(path.basename(path.dirname(cwd))));
      const tag = 'temporary-'+require('node:crypto').randomUUID();
      let issue;
      if (calls.length) {
        const {AgentFeed,archiveTemporary,server}=require('../src/workbench.js');
        let observed=false;
        const feed=new AgentFeed(a=>{if(a.labels?.['wechat-temp']===tag)observed=true;});
        try {
          await feed.attach(c);
          const before = await c.fetchWorkspaces({filter:{cwd},includeBackground:true});
          const a = await c.createAgent({config:{provider:'claude',cwd,title:'仅验证临时空间清理'},labels:{'wechat-temp':tag}});
          assert(!before.pageInfo.hasMore && !before.entries.some(w=>w.id===a.workspaceId));
          for(let i=0;!observed && i<20;i++)await new Promise(r=>setTimeout(r,100));
          assert(observed,'订阅没有收到临时会话事件');
          const cleanup=await archiveTemporary(c,{host:server(c),id:a.id,temp:tag,space:a.workspaceId,owned:true,cwd},[]);
          assert.equal(cleanup,'已归档');
          assert(!(await c.fetchWorkspace(a.workspaceId)));
          console.log('✔ 真实 SDK 订阅收到创建事件，已自动归档带标记的临时工作区');
        } catch(e) { issue=e; } finally { feed.close(); }
      }
      const all = (await c.fetchWorkspaces({ filter:{cwd}, includeBackground:true })).entries.filter(w=>norm(w.workspaceDirectory)===norm(cwd));
      for (const pid of new Set(all.map(w=>w.projectId).filter(Boolean))) {
        const projects = await c.fetchWorkspaces({filter:{projectId:pid},includeBackground:true});
        assert(!projects.pageInfo.hasMore && projects.entries.length);
        for (const w of projects.entries) {
          assert(norm(w.projectRootPath)===norm(cwd) && norm(w.workspaceDirectory)===norm(cwd) && !w.worktreeSlug);
          const list = await c.fetchAgents({filter:{workspaceId:w.id,includeArchived:true},includeBackground:true});
          assert(!list.pageInfo.hasMore && list.entries.length);
          for (const {agent:a} of list.entries) {
            assert((a.labels?.wechat?.startsWith('wx-') || a.labels?.['wechat-temp']===tag) && norm(a.cwd)===norm(cwd));
            assert(a.archivedAt || !a.activeTurn && ['idle','error','closed'].includes(a.status));
          }
        }
        await c.removeProject(pid);
      }
      assert(!(await c.fetchWorkspaces({filter:{cwd}})).entries.some(w=>norm(w.workspaceDirectory)===norm(cwd)));
      console.log('✔ 临时联调工作区已清理');
      if(issue)throw issue;
    } finally { await c.close(); }
  } };
}
module.exports = { start };
