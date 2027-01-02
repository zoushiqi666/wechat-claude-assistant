// 用假的扶摇网关 + 真的 Claude 和 WorkBuddy 跑完整流程：node test/run.js（会消耗少量会员额度和 WorkBuddy 积分）
// 分成几组同时跑；只跑一组：node test/run.js chat。平时只跑改到的组，Claude 默认用 sonnet
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert');
const { spawn, execSync } = require('node:child_process');

const EXE = path.join(__dirname, '../dist/app/payload/claude-wechat.exe');
const OUT = 'D:\\Users\\Administrator\\Desktop\\Claude outputs\\bot-test.txt';
const only = process.argv[2];
const AI = { engine: 'claude', model: ['model', 'workbuddy', 'account', 'fresh'].includes(only) ? '' : 'sonnet', effort: '' }; // 省额度；这几组测的就是换模型或没装 Claude，要从默认模型开始
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxbot-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let valid = 'tok1', sock, refreshes = 0, failText = false; // failText：假装文字发不出去
const sent = [], logs = [], uploads = {}, calls = []; // calls：调过的其他微信接口
const MISSING = new Set(); // 假装是旧版扶摇，没有这个接口
const REFUSE = new Set(); // 假装微信不支持的接口
let leftover = []; // 应用停掉前还留着的 Claude 进程，停掉后也要没了
const media = {}, READS = {}; // 假装微信里能下载到的图片和文件；只看不改的接口返回什么
const friends = ['林小满', '老周', '<img src=x onerror=alert(1)>', '陈师傅装修', '表姐'];
const CONTACTS = [
  { wxid: 'alt', nickname: '我的小号', remark: '', alias: 'xiaohao88', category: '好友' },
  { wxid: 'alt2', nickname: '二号', remark: '小号二', alias: '', category: '好友' },
  ...friends.map((nickname, i) => ({ wxid: `f${i}`, nickname, remark: i === 1 ? '周经理' : '', alias: '', category: '好友' })),
  { wxid: 'g1@chatroom', nickname: '测试群', category: '群聊' }, { wxid: 'g2@chatroom', nickname: '家人群', category: '群聊' }, { wxid: 'g3@chatroom', nickname: '同学群', category: '群聊' },
  { wxid: 'weixin', nickname: '微信团队', category: '系统' },
];
const MEMBERS = [{ wxid: 'boss', nickname: '我的大号', group_nick: '群里的大号' }, { wxid: 'alt', nickname: '我的小号', group_nick: '' }, { wxid: 'out', nickname: '三号', group_nick: '小强' }, { wxid: 'li', nickname: '路人李', group_nick: '' }];
const server = http.createServer(async (req, res) => {
  const parts = []; for await (const c of req) parts.push(c);
  const raw = Buffer.concat(parts), isForm = req.headers['content-type']?.startsWith('multipart/');
  const body = isForm ? {} : JSON.parse(raw.toString() || '{}');
  const reply = (status, o) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
  const p = req.url.replace('/v1/plugin', '');
  if (p === '/handshake') return reply(200, { ok: true, result: { token: valid } });
  if (p === '/token/refresh') { valid = `tok${++refreshes + 1}`; return reply(200, { ok: true, result: { token: valid } }); }
  if (req.headers.authorization !== `Bearer ${valid}`) return reply(401, { ok: false, error: { code: 'unauthorized' } });
  if (p === '/accounts') return reply(200, { ok: true, result: { accounts: [{ acc_wxid: 'boss', nickname: '我的大号' }, ...(['account', 'view'].includes(only) ? [{ acc_wxid: 'boss2', nickname: '备用号' }] : [])] } });
  if (p === '/contacts?acc_wxid=boss') return reply(200, { ok: true, result: { code: 0, data: { contacts: CONTACTS } } });
  if (p === '/contacts?acc_wxid=boss2') return reply(200, { ok: true, result: { code: 0, data: { contacts: CONTACTS.slice(2, 5) } } });
  if (/^\/groups\/g[13]%40chatroom\/members\?acc_wxid=boss$/.test(p)) return reply(200, { ok: true, result: { code: 0, data: { members: MEMBERS } } });
  if (/^\/groups\/[^/]+\/members\?/.test(p) && req.method === 'GET') return reply(200, { ok: true, result: { code: -10, msg: '正在同步' } });
  if (p === '/logs') { logs.push(...body.entries.map(e => e.message)); return reply(200, { ok: true, result: {} }); }
  if (p === '/files') {
    const form = await new Response(raw, { headers: { 'content-type': req.headers['content-type'] } }).formData();
    const id = String(Object.keys(uploads).length + 1);
    uploads[id] = { kind: form.get('kind'), name: form.get('file').name, data: Buffer.from(await form.get('file').arrayBuffer()) };
    return reply(200, { ok: true, result: { file_id: id } });
  }
  if (/^\/messages\/(image|file|video|voice)$/.test(p)) {
    const u = uploads[body.file_id];
    if (p !== `/messages/${u.kind}`) return reply(200, { ok: true, result: { code: -1, msg: '类型不对' } });
    sent.push({ ...body, text: `[${u.kind}] ${u.name}`, data: u.data });
    msg('[图片]', { chat: body.chat, kind: u.kind, local_id: 0, msg_id: '' });
    return reply(200, { ok: true, result: { code: 0 } });
  }
  if (p === '/messages/media') {
    const m = media[body.msg_id];
    if (!m || m.wait-- > 0) return reply(200, { ok: true, result: { code: -10, msg: '还没好' } });
    return reply(200, { ok: true, result: { code: 0, data: m } });
  }
  if (p === '/messages/text') {
    if (failText) return reply(200, { ok: true, result: { code: -3, msg: '超时' } });
    sent.push(body);
    // 真实网关会把机器人自己的回复推回来；单数条模拟 local_id 没标成 0 的情况
    msg(` ${body.text}\n`, { chat: body.chat, local_id: sent.length % 2 ? 7 : 0 });
    return reply(200, { ok: true, result: { code: 0 } });
  }
  const url = new URL(p, 'http://x');
  if (req.method === 'GET') return READS[url.pathname] ? reply(200, { ok: true, result: { code: 0, data: READS[url.pathname] } }) : reply(404, { ok: false });
  if (MISSING.has(url.pathname)) return reply(404, {});
  if (REFUSE.has(url.pathname)) return reply(200, { ok: true, result: { code: -7, msg: '未实现' } });
  calls.push({ do: `${req.method} ${decodeURIComponent(url.pathname)}`, ...Object.fromEntries(url.searchParams), ...body });
  if (p === '/messages/quote') { sent.push(body); msg(body.text, { chat: body.chat, kind: 'quote', local_id: sent.length % 2 ? 7 : 0, raw_xml: `<msg><refermsg><type>1</type><svrid>${body.msg_id}</svrid></refermsg></msg>` }); }
  reply(200, { ok: true, result: { code: 0, data: {} } });
});
server.on('upgrade', (req, s) => {
  if (req.headers.authorization !== `Bearer ${valid}`) return s.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
  const key = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  s.write(`HTTP/1.1 101 X\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
  s.on('error', () => {});
  sock = s;
  push({ kind: 'ready' });
});
function push(o) {
  const d = Buffer.from(JSON.stringify(o));
  const h = d.length < 126 ? Buffer.from([0x81, d.length]) : Buffer.from([0x81, 126, d.length >> 8, d.length & 255]);
  sock.write(Buffer.concat([h, d]));
}
const msg = (text, o = {}) => push({ kind: 'event', event: 'wechat.message', acc_wxid: 'boss', data: { chat: 'filehelper', sender: 'boss', from_self: true, local_id: 1, kind: 'text', text, ...o } });

async function until(what, fn, sec = 45) {
  for (let i = 0; i < sec * 5; i++) { const r = fn(); if (r) return r; await sleep(200); }
  throw new Error(`超时：${what}\n已发：${JSON.stringify(sent, null, 1)}\n日志：${logs.join('\n')}`);
}
const findIn = async (chat, what, re, sec) => { // 前面可能先回了别的话，往后找到对得上的那条，它和它前面的都算看过
  const mine = () => sent.filter(m => m.chat === chat && !isProgress(m.text)), from = nextIn[chat] ||= 0;
  const at = await until(what, () => mine().findIndex((m, i) => i >= from && re.test(m.text)) + 1, sec), hit = mine()[at - 1];
  nextIn[chat] = at;
  console.log(`✔ ${what} → ${hit.text.replace(/\n/g, ' ').slice(0, 110)}`);
  return hit;
};
const next = async (what, re) => { // 等下一条匹配的回复
  const from = next.i || 0;
  const hit = await until(what, () => sent.slice(from).find(m => re.test(m.text)));
  next.i = sent.indexOf(hit) + 1;
  console.log(`✔ ${what} → ${hit.text.replace(/\n/g, ' ').slice(0, 110)}`);
  return hit.text;
};

const isProgress = text => /^(【后台：.*】\n)?(做到这儿了（|还在做，.*，正在|.*（[^（]*，做完 \d+\/\d+）\n)/.test(text) || /\n随时发“.*进度”看做到哪了。$/.test(text); // 自己报的计划和进度，什么时候来说不准
const trail = re => { const d = path.join(dataDir, '步骤日志'); return fs.existsSync(d) && fs.readdirSync(d).some(f => re.test(fs.readFileSync(path.join(d, f), 'utf8'))); };
const nextIn = async (chat, what, re) => { // 只看某一个聊天的下一条，几个聊天同时进行时用
  const mine = () => sent.filter(m => m.chat === chat && !isProgress(m.text));
  const from = (nextIn[chat] ||= 0);
  const hit = await until(what, () => mine()[from]);
  nextIn[chat]++;
  assert.match(hit.text, re, `${what}，实际是：${hit.text}`);
  console.log(`✔ ${what} → ${hit.text.replace(/\n/g, ' ').slice(0, 110)}`);
};

const FRESH = /^【AI】(?![^]*(按你说的调整|按你说的改))[^\n]+/; // 中途的回话由 AI 照内容说，不是固定的那几句
const GROUP = 'g1@chatroom';
const alt = (text, o = {}) => msg(text, { chat: 'alt', sender: 'alt', from_self: false, ...o });
const altInGroup = text => alt(text, { chat: GROUP, group_name: '测试群' });
const stranger = (text, o = {}) => alt(text, { chat: 'li', sender: 'li', ...o });
const lastChat = c => assert.equal(sent[next.i - 1].chat, c, '发错了聊天');
const quiet = async (what, fn) => { const n = sent.length; fn(); await sleep(4000); assert.equal(sent.length, n, what); console.log(`✔ ${what}`); };
let uiPort;
const ui = (p, o) => fetch(`http://127.0.0.1:${uiPort}${p}`, o);
// 会话模式在测试里默认“每次都问”，adminDirect: true 是 Bypass 的老写法
const save = ({ adminDirect, ...body }, headers) => ui('/api/save', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ workDir: 'D:\\Users\\Administrator\\Desktop\\Claude outputs', memory: { on: true, dir: 'D:\\AI-Memory' }, trigger: { prefix: '#', at: true }, wrap: { prefix: '【AI】', suffix: '' }, admins: [], ai: AI, mode: adminDirect ? 'bypass' : 'ask', ...body }) });
async function wechatSetup(adminDirect) { // 假装好友发来了几条消息
  const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'a.mp3'), 'x'); fs.writeFileSync(path.join(work, 'b.txt'), 'x');
  const now = Math.floor(Date.now() / 1000);
  const friend = (text, o) => msg(text, { chat: 'f1', sender: 'f1', sender_nick: '老周', sender_remark: '周经理', from_self: false, time: now, ...o });
  READS['/labels'] = { labels: [{ label_id: '1', label_name: '同事' }, { label_id: '2', label_name: '家人' }] };
  READS['/favorites'] = { favorites: [{ local_id: 1001, type: 5, update_time: now, title: '红烧肉菜谱', desc: '', tags: [] }] };
  READS['/moments/timeline'] = { fetched: true, items: [{ nickname: '表姐', create_time: now, content_desc: '今天去爬了黄山', media: [{}], likes: [], comments: [] }] };
  READS['/friends/f1'] = { wxid: 'f1', signature: '认真做事', labels: [] };
  READS['/groups/g1%40chatroom/invites'] = { members: [{ wxid: 'li', nickname: '路人李', inviter: 'alt' }] };
  assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [GROUP], workDir: work, memory: { on: false, dir: '' }, adminDirect })).status, 200); await nextIn('filehelper', '设置', /设置已更新/);
  friend('明天下午三点开会', { msg_id: 't1' }); friend('[转账]', { kind: 'transfer', msg_id: 'z1', raw_xml: '<msg><appmsg><title>微信转账</title><wcpayinfo><feedesc><![CDATA[￥88.80]]></feedesc><pay_memo><![CDATA[饭钱]]></pay_memo></wcpayinfo></appmsg></msg>' });
  msg('x', { kind: 'other', type: 37, chat: 'fmessage', sender: 'fmessage', from_self: false, msg_id: 'r1', time: now, raw_xml: '<msg fromusername="wxid_new" fromnickname="新朋友" content="我是小陈" scene="30" ticket="v4_abc@stranger"/>' });
  friend('[动画表情]', { kind: 'emoji', type: 47, msg_id: 'b1', raw_xml: '<msg><emoji md5="abc"/></msg>' });
  msg('发错了', { chat: 'f1', local_id: 0, msg_id: 's1', time: now });
  push({ kind: 'event', event: 'wechat.group_members', acc_wxid: 'boss', time: now, data: { group: GROUP, group_name: '测试群', added: [], removed: [{ wxid: 'w', nickname: '钱多多' }] } });
  await sleep(1000);
  return work;
}
const FAKE = `const fs = require('fs'), n = Number(fs.existsSync(process.env.FAKE_N) && fs.readFileSync(process.env.FAKE_N, 'utf8')) + 1; fs.writeFileSync(process.env.FAKE_N, String(n));
let p = ''; process.stdin.on('data', d => p += d).on('end', async () => {
  const act = p.includes('假装做事');
  if (act) await fetch(JSON.parse(process.argv[process.argv.indexOf('--mcp-config') + 1]).mcpServers.wechat.url, { method: 'POST', body: JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'labels' } }) });
  if (act || n < 3) console.error('400 the reasoning effort value is not supported by the current model'); else console.log(JSON.stringify([{ type: 'result', result: '第' + n + '次', session_id: 'x' }]));
});`;
// 假的 claude.exe：把收到的话记到 asked.txt，照 judge.txt（分辨用的小模型）或 answer.txt 回答，不花额度。也拿来当桌面版的后台进程
const FAKE_CLAUDE = `using System; using System.IO; using System.Text; class P { static void Main(string[] a) {
  string dir = AppDomain.CurrentDomain.BaseDirectory; bool small = Array.IndexOf(a, "haiku") >= 0;
  var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)); var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)); output.AutoFlush = true; string line;
  while ((line = input.ReadLine()) != null) {
    File.AppendAllText(dir + "asked.txt", (small ? "小 " : "大 ") + line + "\\n");
    string said = null; // rule-*.txt：第一行是话里有什么才用它，第二行是回答，后面的行：“@路径|内容”写个文件，其他的原样吐出来
    foreach (var f in Directory.GetFiles(dir, "rule-*.txt")) { var rule = File.ReadAllLines(f); if (said != null || !line.Contains(rule[0])) continue; said = rule[1]; for (int i = 2; i < rule.Length; i++) if (rule[i][0] == '@') File.WriteAllText(rule[i].Substring(1, rule[i].IndexOf('|') - 1), rule[i].Substring(rule[i].IndexOf('|') + 1)); else output.WriteLine(rule[i]); }
    if (File.Exists(dir + "slow.txt")) System.Threading.Thread.Sleep(6000);
    if (File.Exists(dir + "squeeze.txt") || line.Contains("/compact")) { for (int i = 0; i < 2; i++) output.WriteLine("{\\"type\\":\\"system\\",\\"subtype\\":\\"status\\",\\"status\\":\\"compacting\\"}"); output.WriteLine("{\\"type\\":\\"system\\",\\"subtype\\":\\"compact_boundary\\",\\"compact_metadata\\":{\\"pre_tokens\\":172879,\\"post_tokens\\":3654}}"); }
    output.WriteLine("{\\"type\\":\\"user\\",\\"isReplay\\":true}");
    output.WriteLine("{\\"type\\":\\"result\\",\\"session_id\\":\\"" + (Array.IndexOf(a, "--fork-session") >= 0 ? "copy" : Array.IndexOf(a, "--resume") >= 0 ? a[Array.IndexOf(a, "--resume") + 1] : "new") + "\\",\\"usage\\":{\\"input_tokens\\":1},\\"result\\":" + (said ?? File.ReadAllText(dir + (small ? "judge.txt" : "answer.txt"))) + "}");
  } } }`;
const fakeBin = path.join(dataDir, '.local', 'bin'), FAKED = ['desk', 'cue', 'safe', 'away', 'v3', 'v3b', 'paseo', 'paseoJobs', 'relay', 'exports'].includes(only);
const answer = (text, file = 'answer') => fs.writeFileSync(path.join(fakeBin, `${file}.txt`), JSON.stringify(text)), judged = o => answer(JSON.stringify([o]), 'judge');
const asked = () => fs.existsSync(path.join(fakeBin, 'asked.txt')) ? fs.readFileSync(path.join(fakeBin, 'asked.txt'), 'utf8').trim().split('\n').map(l => l.slice(0, 2) + JSON.parse(l.slice(2)).message.content[0].text) : []; // 交给它的每句话
function makeFakeClaude() {
  fs.mkdirSync(fakeBin, { recursive: true });
  const cs = path.join(dataDir, 'fake.cs'); fs.writeFileSync(cs, `\ufeff${FAKE_CLAUDE}`);
  execSync(`C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe /nologo /out:"${path.join(fakeBin, 'claude.exe')}" "${cs}"`);
  answer('接上了'); judged({ kind: 'adjust', of: 1, text: '' });
}
const RED = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAMgAAADICAYAAACtWK6eAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAISSURBVHhe7dOxCQAwDMCw/P90OhZK8QUatHj37MwCf/MG4DIIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDg/+lm6ZGC5LQAAAABJRU5ErkJggg==', 'base64'); // 一张纯红的图
// ChatVault 自带的演示聊天（要先装好它），再补几条：四十天前的报价、答应过的事、群里 @ 大号
function demoVault(dir) {
  execSync(`"${path.join(os.homedir(), '.local', 'bin', 'chatvault-mcp.exe')}" demo --dir "${dir}"`, { stdio: 'ignore' });
  const { DatabaseSync } = require('node:sqlite'), db = new DatabaseSync(path.join(dir, 'decrypted', 'message', 'message_0.db')), now = Math.floor(Date.now() / 1000);
  db.prepare('update Name2Id set user_name = ? where user_name like ?').run('boss', 'wxid_test_self%');
  const add = (chat, n, who, ago, text) => db.prepare(`insert into Msg_${crypto.createHash('md5').update(chat).digest('hex')} (local_id, server_id, local_type, sort_seq, real_sender_id, create_time, status, source, message_content, WCDB_CT_message_content, WCDB_CT_source) values (?, ?, 1, ?, (select rowid from Name2Id where user_name = ?), ?, 2, '', ?, 0, 0)`).run(n, 9000 + n, n, who, now - ago, text);
  add('wxid_bob', -2, 'wxid_bob', 40 * 86400, '官网改版报价八千八，月底前有效'); add('wxid_bob', -1, 'boss', 86400, '好，周三前我把合同发你');
  add('demo_team@chatroom', 90, 'wxid_bob', 60, 'wxid_bob:\n@我的大号 服务器密钥还差你确认，今天能弄吗？');
  if (only === 'exports') {
    db.exec('BEGIN');
    for (let i = 0; i < 1005; i++) add('wxid_bob', 200 + i, i % 2 ? 'boss' : 'wxid_bob', 2 * 86400 + i, `跨页消息${i}。`);
    add('wxid_bob', 1300, 'wxid_bob', 30, '=1+2, "文本" <script>无脚本</script>');
    db.exec('COMMIT');
  }
  db.close();
  const account = path.join(dir, 'Documents', 'xwechat_files', 'wxid_test_self_de30', 'db_storage');
  fs.mkdirSync(path.join(account, 'sns'), { recursive: true }); fs.writeFileSync(path.join(account, 'sns', '别删我.txt'), 'x');
  fs.writeFileSync(path.join(dir, 'keys.json'), '{}'); fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ db_dir: account, decrypted_dir: path.join(dir, 'decrypted'), keys_file: path.join(dir, 'keys.json'), runtime_dir: path.join(dir, 'runtime') }));
}
// 即使机器上开着 Paseo，所有用例也只访问此临时目录。
const paseoHome = path.join(dataDir, '.paseo');
const agentFile = id => path.join(paseoHome, 'agents', 'aa', id + '.json');
const writeJson = (f, o) => fs.writeFileSync(f, JSON.stringify(o));
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const commands = cmd => {
  const f = path.join(paseoHome, 'commands.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(o => o.cmd === cmd).map(o => o.args) : [];
};
const session = (id, content = []) => {
  const dir = path.join(dataDir, '.claude', 'projects', 'fake');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.jsonl'), [
    { type: 'user', cwd: dataDir, timestamp: new Date().toISOString(), message: { content: '整理上个月的账单' } },
    { type: 'assistant', message: { content } },
  ].map(o => JSON.stringify(o)).join('\n'));
};
const makeFakePaseo = () => {
  const bin = path.join(dataDir, '模拟 Paseo'), runner = path.join(bin, 'resources', 'app.asar.unpacked', 'dist', 'daemon');
  fs.mkdirSync(runner, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(bin, 'Paseo.exe'));
  fs.copyFileSync(path.join(__dirname, 'fake-paseo.js'), path.join(runner, 'node-entrypoint-runner.js'));
  fs.writeFileSync(path.join(fakeBin, 'paseo.cmd'), `set "BUNDLED_CLI=${bin}\\resources\\bin\\paseo.cmd"\r\n`);
  fs.mkdirSync(path.dirname(agentFile('a')), { recursive: true });
  fs.writeFileSync(path.join(paseoHome, 'fixture'), 'ok');
  fs.writeFileSync(path.join(paseoHome, 'agents', 'README.txt'), '不是目录');
  fs.writeFileSync(agentFile('partial'), '{"id":');
  writeJson(path.join(paseoHome, 'asks.json'), []);
  const task = (id, title, extra) => writeJson(agentFile(id), { id, title, cwd: dataDir, provider: 'claude', persistence: { sessionId: id + '-session' }, lastStatus: 'idle', lastActivityAt: new Date().toISOString(), ...extra });
  task('internal', '内部任务', { internal: true, lastStatus: 'running' });
  task('helper', '子任务', { labels: { 'paseo.parent-agent-id': 'work' }, lastStatus: 'running' });
  task('old', '旧任务', { lastActivityAt: new Date(Date.now() - 5 * 86400000).toISOString() });
  task('custom', '手动登记', { labels: { wechat: 'alt' } });
  if (only === 'paseo') {
    for (const id of ['owner', 'alt1', 'alt2', 'group', 'mine', 'skip']) session(id);
  } else {
    task('work', '整理账单', { lastStatus: 'running' });
    task('design', '封面设计', { provider: 'cpr', config: { model: 'demo', thinkingOptionId: 'high' }, lastActivityAt: new Date(Date.now() + 2000).toISOString() });
    session('work-session', [{ type: 'tool_use', id: 'plan', name: 'TodoWrite', input: { todos: [{ content: '合计', status: 'in_progress' }] } }]);
  }
};
const local = { acc: 'boss', workDir: dataDir, memory: { on: false, dir: '' } };
let fixture;
const groups = {
  ...(only === 'paseoLive' && { async paseoLive() {
    const state = () => readJson(path.join(dataDir, 'state.json')), request = async (url, body) => {
      const r = await ui(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
      return r.json();
    };
    const d = await request('/api/paseo');
    assert(d.connected && d.providers.some(p => p.id === 'claude'));
    console.log('✔ 官方 SDK 已连接，本机有可用模型；未导出凭据');
    const pick = d.providers.find(p => p.models.length);
    const change = p => request('/api/save', { acc: 'boss', auto: true, paseo: { pick: p } });
    assert.match((await change({ provider: pick.id, model: 'no-such-model' })).error, /可用模型/);
    assert.deepEqual(await change({ provider: pick.id, model: pick.models[0].id }), {});
    assert.equal(state().paseo.pick.provider, pick.id);
    assert.deepEqual(await change(null), {});
    assert.equal(state().ai.tier, undefined);
    msg('Paseo模型'); await next('微信查询模型', /优先直连/);
    msg('仅回复一句收到'); await next('真实 Paseo 接通本机模拟 OpenAI', /^【AI】模拟答复1/);
    const link = () => state().paseoChats['api-local:filehelper'];
    const first = link();
    assert(first.id && first.api);
    msg('再回复一次'); await next('第二次在同一任务接续', /^【AI】模拟答复2/);
    assert.equal(link().id, first.id);
    assert.equal(fixture.calls.length, 2);
    assert(fixture.calls[1].messages > fixture.calls[0].messages);
    assert(fixture.calls.every(x => x.model === 'gpt-6.3-astra' && x.effort === 'high' && !x.tier));
    assert(fixture.calls[1].mcp, '微信工具应可见');
    console.log('✔ 历史接续、强度、微信 MCP 工具、无 service_tier');
    msg('回电脑'); await next('微信端进入对应任务', /已在 Paseo 打开/);
    assert.deepEqual(await request('/api/open', { key: 'filehelper' }), {});
    assert.deepEqual(commands('agent open').map(cmd => cmd.at(-1)), [first.id, first.id]);
    const data = await request('/api/data');
    assert(!JSON.stringify([data, d, sent, logs]).includes(fixture.key));
    assert(!JSON.stringify(data).includes(first.gate));
    msg('新对话'); await next('新对话切断旧绑定', /好，已开始新对话/);
    assert(!link());
    msg('再回复一句'); await next('创建新绑定', /^【AI】模拟答复3/);
    assert.notEqual(link().id, first.id);
    assert(first.workspaceId && link().workspaceId === first.workspaceId, '新对话必须复用同一工作区');
    console.log('✔ 新对话只改任务编号，不新建工作区');
    assert.equal(fixture.calls[2].messages, fixture.calls[0].messages);
    msg('验证拒绝路径');
    await next('真实 Paseo 审批回传', /需要你同意[^]*denied\.txt/);
    msg('拒绝'); await next('拒绝后原任务继续', /^【AI】模拟答复5/);
    assert.equal(fs.existsSync(path.join(state().workDir, 'denied.txt')), false);
    const saved = link().id, toggle = direct => request('/api/save', { acc:'boss',auto:true,paseo:{direct} });
    assert.deepEqual(await toggle(false), {});
    msg('独立路径'); await next('独立模式也能使用同一个模拟 API', /^【AI】模拟答复6/);
    assert(state().sessions['api-local:filehelper'] && state().sessions['api-local:filehelper'] !== saved);
    assert.deepEqual(await toggle(true), {});
    msg('恢复原任务'); await next('重连恢复原 Paseo 会话', /^【AI】模拟答复7/);
    assert.equal(link().id, saved);
    assert(fixture.calls[6].messages > fixture.calls[5].messages);
    assert(!fixture.calls.some(x => x.tier));
    const panel = await request('/api/desk');
    assert(panel.realtime && panel.connected && panel.tasks.some(t=>t.id===saved));
    assert.equal(panel.pending,0);
    assert(!JSON.stringify(panel).includes(fixture.key));
    console.log('✔ 实时订阅已建立，任务台有对应任务且无重复待发');
    const op = (action,value) => request('/api/desk',{acc:'boss',id:saved,action,value});
    const info = await op('queue','回复一条模拟队列消息');
    assert.match(info.message || info.error, /已加入队列/);
    await next('用同一条任务时间线匹配排队结果', /任务完成[^]*模拟答复8/);
    assert.equal(fixture.calls.length,8);
    assert.equal((await request('/api/desk')).pending,0);
    assert.match((await op('pause')).message,/暂停/);
    await op('queue','应被取消');
    assert((await request('/api/desk')).tasks.some(t=>t.id===saved&&t.state==='已暂停'&&t.queue===1));
    await op('cancel');assert.equal(fixture.calls.length,8);
    console.log('✔ 暂停时队列未提前派发，取消清队，不操作其他任务');
    msg('模拟微信掉线时回复一条');
    await until('对方已收到要断线检查的消息',()=>fixture.calls.length===9);
    sock.destroy();
    await next('网关掉线期间完成，重连后核对原回合补发',/断线补发[^]*模拟答复9/);
    assert.equal(fixture.calls.length,9);
    assert.equal((await request('/api/desk')).pending,0);
    assert.equal(sent.filter(x=>x.text.includes('模拟答复9')).length,1);
    console.log('✔ 原指令未重放，结果只补一次');
    const denied = path.join(state().workDir, 'denied.txt'), id = link().id;
    assert.deepEqual(await request('/api/save', { acc: 'boss', auto: true, mode: 'bypass' }), {}); await next('切成不询问', /会话模式：Bypass/);
    msg('验证拒绝路径'); await next('不询问，直接写', /^【AI】模拟答复11/); assert(fs.existsSync(denied)); assert.equal(link().id, id); fs.rmSync(denied);
    msg('慢慢写一个文件'); await until('已经开始做', () => fixture.calls.length === 12); msg('颜色改成蓝色');
    await next('中途插话后接着做完', /^【AI】[^]*模拟答复13/); assert(fs.existsSync(denied)); assert(!fixture.calls[11].blue && fixture.calls[12].blue, '插的话没在下一步就带到'); assert.equal(link().id, id); fs.rmSync(denied);
    assert.deepEqual(await request('/api/save', { acc: 'boss', auto: true, mode: 'ask' }), {}); await next('切回每次都问', /会话模式：每次都问/);
    msg('验证拒绝路径'); await next('马上又会问', /需要你同意[^]*denied\.txt/); msg('拒绝'); await next('拒绝后做完', /^【AI】模拟答复/); assert(!fs.existsSync(denied)); assert.equal(link().id, id);
    console.log('✔ 切会话模式马上生效，不重开对话；中途插话不打断');
  } }),
  ...(only === 'share' && { async share() {
    const post = async body => (await ui('/api/share',{ method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({acc:'boss',...body}) })).json();
    msg('看看电脑');await next('未分享时引导用户选择',/先在电脑助手/);
    const {token} = await post({action:'begin',surface:'window'});assert(token);
    const check = () => post({action:'check',token});
    msg('看看电脑',{chat:'alt',from_self:false,sender:'alt'});
    await sleep(500);
    assert(!(await check()).request);
    msg('看看窗口');await sleep(450);
    const {request}=await check();assert(request);
    const frame={action:'frame',token,request,jpg:'data:image/jpeg;base64,'+Buffer.from([255,216,0,10,255,217]).toString('base64')};
    assert((await post({...frame,acc:'other'})).error);
    assert((await post({...frame,token:'wrong'})).error);
    assert.deepEqual(await post(frame),{});
    await next('一次性模拟画面仅回本人文件传输助手',/共享画面\.jpg/);
    assert((await post(frame)).error);
    assert.equal(Object.keys(uploads).length,1);
    msg('停止共享');await next('停止共享立即失效',/已停止共享/);assert((await check()).error);
  } }),
  async moments() { // 朋友圈提醒，不用 AI
    const work = path.join(fs.realpathSync.native(dataDir), 'work'), saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'))); fs.mkdirSync(work);
    const set = o => save({ acc: 'boss', alts: [], groups: [], workDir: work, memory: { on: false, dir: '' }, ...o }), me = (what, re) => nextIn('filehelper', what, re), now = () => Math.floor(Date.now() / 1000);
    const post = (user_name, ago, content_desc, o) => ({ user_name, id: '1', nickname: '昵称', create_time: now() - ago, content_desc, media: [], likes: [], comments: [], ...o }), page = (...items) => { READS['/moments/timeline'] = { fetched: true, items }; };
    page(post('f1', 60, '加之前发的'));
    assert.match((await (await set({ moments: { who: ['f1'], every: 5 } })).json()).error, /10 到 720/);
    assert.equal((await set({ moments: { who: ['f1', '不是好友'], every: 30 } })).status, 200); await me('打开', /朋友圈提醒：周经理，约 30 分钟看一次/); assert.deepEqual(saved().moments.who, [{ wxid: 'f1', name: '周经理' }]);
    await until('记下从什么时候开始盯', () => fs.existsSync(path.join(dataDir, 'moments.json'))); const file = path.join(dataDir, 'moments.json'), since = JSON.parse(fs.readFileSync(file)).since.f1; assert(now() - since < 15);
    await quiet('以前发的不提醒', () => {});
  },
  async momentsOld() { // 启动前就盯着 f1 和 f4，从一小时前开始
    const n = () => sent.length; await nextIn('filehelper', '两个人的合成一条，早的在前', /^【朋友圈】\n表姐　[^\n]+\n（2 个图或视频，黄山）\n\n周经理　[^\n]+\n新店开张$/);
    const file = path.join(dataDir, 'moments.json'); assert.equal(JSON.parse(fs.readFileSync(file)).seen.length, 2); const had = n(); await sleep(12000); assert.equal(n(), had); console.log('✔ 发过的不再发，没盯的、以前的不发');
  },
  async recall() { // 防撤回，不用 AI
    const work = path.join(fs.realpathSync.native(dataDir), 'work'), saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'))); fs.mkdirSync(work);
    const set = o => save({ acc: 'boss', alts: [], groups: [], workDir: work, memory: { on: false, dir: '' }, ...o }), me = (what, re) => nextIn('filehelper', what, re);
    const now = Math.floor(Date.now() / 1000), pic = path.join(work, 'r.png'); fs.writeFileSync(pic, RED); media.p1 = { media_path: pic };
    const say = (id, text, o) => stranger(text, { chat: 'f1', sender: 'f1', sender_nick: '老周', sender_remark: '周经理', msg_id: id, time: now, ...o });
    const back = (id, o) => push({ kind: 'event', event: 'wechat.message', acc_wxid: 'boss', data: { chat: 'f1', sender: 'f1', from_self: false, local_id: 1, kind: 'other', type: 10002, text: '', msg_id: `r-${id}`, raw_xml: `<sysmsg type="revokemsg"><revokemsg><session>f1</session><msgid>1</msgid><newmsgid>${id}</newmsgid><replacemsg><![CDATA["老周" 撤回了一条消息]]></replacemsg></revokemsg></sysmsg>`, ...o } }), inGroup = { chat: 'g3@chatroom', group_name: '同学群' };
    say('a0', '默认关着时撤的'); await quiet('默认关', () => back('a0'));
    assert.match((await (await set({ recall: 'x' })).json()).error, /防撤回要选/);
    assert.equal((await set({ recall: 'private' })).status, 200); await me('只管私聊', /防撤回：仅私聊/);
    say('a1', '其实我不想去'); await sleep(300); back('a1'); await me('文字', /^【撤回】周经理撤回了 \d\d:\d\d 发的话：\n其实我不想去$/);
    say('a2', '群里说的', inGroup); msg('我自己说的', { chat: 'f1', msg_id: 'a3' }); await quiet('群里的、自己撤的、没记着的都不发', () => { back('a2', inGroup); back('a3'); back('没有'); });
    say('p1', '[图片]', { kind: 'image', type: 3, raw_xml: '<msg><img/></msg>' }); await sleep(300); back('p1'); await me('图片', /^【撤回】周经理撤回了 \d\d:\d\d 发的图片$/); await me('图片本身也发来', /^\[image\]/); assert(sent.at(-1).data.equals(RED));
    await until('发完就删', () => !fs.readdirSync(path.join(dataDir, '撤回的消息')).length); console.log('✔ 发完本机不留');
    say('p2', '[视频]', { kind: 'video', type: 43, raw_xml: '<msg><videomsg/></msg>' }); await sleep(300); back('p2'); await me('取不到就直说', /发的视频\n（没取到，看不了了）$/);
    assert.equal((await set({ recall: 'all', quiet: { on: true, from: '00:00', to: '23:59', pass: [] } })).status, 200); await until('设置存好', () => saved().recall === 'all');
    say('a4', '周末聚不聚', inGroup); await sleep(300); await quiet('免打扰时先攒着', () => back('a4', inGroup));
    const list = JSON.parse(fs.readFileSync(path.join(dataDir, 'notices.json'))); assert.match(list.at(-1).text, /^【撤回】周经理 在群“同学群”里撤回了 \d\d:\d\d 发的话：\n周末聚不聚$/); assert.equal(list.at(-1).state, 'held'); console.log('✔ 群里的也记下了');
  },
  async vault() { // 查以前的聊天，用真的 ChatVault 和它的演示数据
    const work = path.join(fs.realpathSync.native(dataDir), 'work'), dir = path.join(fs.realpathSync.native(dataDir), 'vault'); fs.mkdirSync(work);
    const set = o => save({ acc: 'boss', alts: ['alt'], admins: ['alt'], groups: [], workDir: work, memory: { on: false, dir: '' }, ...o }), me = (what, re) => nextIn('filehelper', what, re);
    const brief = await until('早报', () => sent.find(m => /早上好/.test(m.text)), 120); assert.match(brief.text, /还没回/); assert.match(brief.text, /合同/); assert.match(brief.text, /密钥/); console.log(`✔ 早报里有还没回的 → ${brief.text.replace(/\n/g, ' ')}`); nextIn.filehelper = sent.filter(m => m.chat === 'filehelper').length;
    assert.equal((await set({ vault: { on: false, dir } })).status, 200); await me('关掉', /历史消息检索：关/);
    msg('用 chat_history 或 search_chats 找一下“报价”，没有这两个工具就只回复：没有'); await me('关着时没有', /没有/);
    assert.match((await (await set({ vault: { on: true, dir: work } })).json()).error, /没有 ChatVault 的 config.json/); console.log('✔ 文件夹不对，当场说');
    assert.equal((await set({ vault: { on: true, dir } })).status, 200); await me('打开', /历史消息检索：开，ChatVault 位于/);
    msg('以前谁跟我报过官网改版的价？只回复：谁，多少钱'); await me('翻四十天前的', /Bob[^]*(八千八|8800|8,800)/);
    msg('发布冲刺群里今天谁说得最多、说了几条？那个截止时间是哪天？一句话'); await me('没选中的群也能总结', /Bob[^]*(2|两|二)[^]*周三|周三[^]*Bob[^]*(2|两|二)/);
    msg('我还有谁没回？我答应过谁什么还没做？'); const left = (await findIn('filehelper', '漏回清单', /合同/, 90)).text; assert.match(left, /Alice/); assert.match(left, /密钥/);
    alt('用 chat_history 或 search_chats 找一下“报价”，没有这两个工具就只回复：没有'); await nextIn('alt', '当管理员的小号也查不了', /没有/);
    const sns = new (require('node:sqlite').DatabaseSync)(path.join(dir, 'decrypted', 'sns', 'sns.db')), [post] = sns.prepare('select user_name, content from SnsTimeLine').all(); sns.close();
    msg('以前谁发过朋友圈？用 search_moments 查，只回复：谁，和原文开头六个字'); const seen = (await findIn('filehelper', '翻以前的朋友圈', /Alice|Bob/)).text, text = post.content.match(/<contentDesc>(?:<!\[CDATA\[)?([^<\]]+)/)[1]; assert(seen.includes(text.slice(0, 4)), `${seen} / ${text}`);
    assert(fs.existsSync(path.join(dir, 'Documents', 'xwechat_files', 'wxid_test_self_de30', 'db_storage', 'sns', '别删我.txt'))); assert(!fs.readdirSync(os.tmpdir()).some(n => n.startsWith('wechat-sns-'))); console.log('✔ 微信原文件夹没动，临时入口收走了');
  },
  async alt() {
    await quiet('没设置前小号不能用', () => { alt('你好'); altInGroup('#你好'); });
    assert.match(await (await ui('/')).text(), /Claude 助手设置/);
    const d = await (await ui('/api/data')).json();
    assert.equal(d.friends.length, 7); assert.equal(d.groups.length, 3); assert.equal(d.alts.length, 0); console.log('✔ 界面能读到好友和群，系统号不列出');
    assert.equal((await save({ acc: 'boss', alts: ['f1'], groups: [] }, { Origin: 'http://evil.com' })).status, 403);
    assert.equal((await save({ acc: 'boss', alts: ['nobody'], groups: [] })).status, 500);
    assert.equal((await ui('/api/save', { method: 'POST', body: '{}' })).status, 404); console.log('✔ 别的网页来改、选不存在的人都会被拒绝');
    assert.equal((await save({ acc: 'boss', alts: ['alt', 'alt2'], groups: [GROUP] })).status, 200);
    await next('保存后通知大号', /小号：我的小号、小号二\n群：测试群/); lastChat('filehelper');
    const d2 = await (await ui('/api/data')).json(); assert.deepEqual(d2.alts.map(a => a.wxid), ['alt', 'alt2']); assert.equal(d2.selected[0].wxid, GROUP); console.log('✔ 重新打开界面能看到已选的');
    alt('只回复两个字：收到'); await next('小号私聊大号', /^【AI】收到/); lastChat('alt');
    alt('只回复两个字：好的', { chat: 'alt2', sender: 'alt2' }); await next('第二个小号也行，回复发给它自己', /^【AI】好的/); lastChat('alt2');
    await quiet('小号在群里不带 # 不触发；没选的群、其他人都不理', () => { altInGroup('大家好'); alt('#你好', { chat: 'g2@chatroom' }); stranger('你好'); stranger('#你好', { chat: GROUP }); });
    altInGroup('#用 Bash 运行 echo hi-alt，把输出告诉我'); await next('群里要审批时发到小号私聊', /命令原文：\necho hi-alt/); lastChat('alt');
    await quiet('群里其他人说同意没用', () => { stranger('#同意', { chat: GROUP }); stranger('同意'); });
    alt('同意'); await next('结果回到群里', /^【AI】.*hi-alt/s); lastChat(GROUP);
    altInGroup('＃用 Bash 运行 sleep 60'); await next('再来一个长任务', /命令原文/); alt('停止'); await next('小号能停止', /已停止/); lastChat('alt');
    assert.equal((await save({ acc: 'boss', alts: [], groups: [] })).status, 200); await next('取消选择', /小号：未选\n群：未选/);
    await quiet('取消后不理', () => { alt('在吗'); altInGroup('#在吗'); });
  },
  async settings() { // 启动前放了一份 1.2.0 的旧设置，见下面
    const d = await (await ui('/api/data')).json();
    assert.equal(d.alts[0].wxid, 'alt'); assert.equal(d.selected[0].wxid, GROUP); console.log('✔ 旧版保存的小号和群还在');
    assert.match((await (await ui('/api/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"key":"alt"}' })).json()).error, /还没有对话/); console.log('✔ 没有对话时点打开会提示');
    const real = fs.realpathSync.native(dataDir); // work 故意保留 ADMINI~1 短写法，看程序会不会转成完整路径
    const work = path.join(dataDir, 'work'), mem = path.join(real, 'mem');
    fs.mkdirSync(work); fs.mkdirSync(mem);
    fs.writeFileSync(path.join(work, 'a.txt'), '工作暗号：红苹果'); fs.writeFileSync(path.join(mem, 'b.txt'), '记忆暗号：绿香蕉');
    const dirs = await (await ui('/api/dirs?path=' + encodeURIComponent(dataDir))).json();
    assert.deepEqual(dirs.dirs, [mem, path.join(real, 'work')]); assert((await (await ui('/api/dirs?path=')).json()).dirs.includes('D:\\')); console.log('✔ 能浏览文件夹和盘');
    const set = (o = {}) => save({ acc: 'boss', alts: ['alt'], groups: [], workDir: work, memory: { on: false, dir: mem }, ...o });
    assert.match((await (await set({ workDir: 'D:\\没有这个' })).json()).error, /会话文件夹不存在/); assert.match((await (await set({ memory: { on: true, dir: '' } })).json()).error, /还没选记忆文件夹/); console.log('✔ 不存在的文件夹会被拒绝');
    assert.equal((await set()).status, 200); await next('换文件夹、关记忆', /记忆：关\n换了会话文件夹，小号和群的对话已重新开始/);
    alt('读 a.txt，只回复里面的工作暗号'); await next('在新文件夹里工作', /红苹果/);
    const id = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'))).sessions.alt;
    const first = id(); assert(first);
    const readMem = `用 Read 工具读 ${path.join(mem, 'b.txt')}，读到就只回复里面的暗号，没权限就只回复“读不了”。`;
    alt(readMem); await next('关了记忆就读不到', /读不了/);
    assert.equal((await set({ memory: { on: true, dir: mem } })).status, 200); await next('打开记忆', /记忆：.*mem/);
    assert.equal(id(), first); console.log('✔ 只改记忆不会丢对话');
    alt('现在记忆打开了，再试一次。' + readMem); await next('开了记忆就能读', /绿香蕉/);
    alt('用 Bash 运行 sleep 30'); await next('忙的时候', /命令原文/);
    assert.match((await (await set({ workDir: mem })).json()).error, /正在处理任务/); console.log('✔ 忙的时候不让换文件夹');
    alt('停止'); await next('停止', /已停止/);
  },
  async talks() { // 启动前放了一份 1.3.0 的旧设置，对话 id 是不存在的
    msg('只回复两个字：在的');
    await nextIn('filehelper', '旧对话找不到就重开', /已开始新对话/); await nextIn('filehelper', '重开后照常回答', /^【AI】在的/);
    assert.deepEqual((await (await ui(`/api/members?acc=boss&group=${encodeURIComponent(GROUP)}`)).json()).map(m => m.name), ['我的小号', '小强', '路人李']); console.log('✔ 界面能读群成员，不含大号自己');
    const set = o => save({ acc: 'boss', alts: ['alt', 'alt2', 'out'], groups: [GROUP], trigger: { prefix: 'AI', at: true }, wrap: { prefix: '〔', suffix: '〕完' }, ...o });
    assert.match((await (await set({ trigger: { prefix: ' ', at: false } })).json()).error, /至少留一种/); assert.match((await (await set({ groups: [] })).json()).error, /不在选中的群里/); console.log('✔ 两种触发都关、小号不在群里都存不了');
    assert.equal((await set()).status, 200); await nextIn('filehelper', '不是好友的群成员也能当小号', /小号：我的小号、小号二、小强\n群：测试群\n群里触发：以 AI 开头，或@大号/);
    const alt2 = text => alt(text, { chat: 'alt2', sender: 'alt2' });
    const inGroup = (sender, text, o) => alt(text, { chat: GROUP, sender, ...o });
    const at = { at_self: true, at_all: false, at_users: [{ wxid: 'boss', nickname: '我的大号', group_nick: '群里的大号' }] };
    await quiet('旧前缀、光有前缀、@别人、@所有人、路人 @大号都不触发', () => {
      inGroup('alt', '#你好'); inGroup('alt', 'AI'); inGroup('alt', '@路人李\u2005你好', { at_self: false, at_all: false, at_users: [{ wxid: 'li', nickname: '路人李', group_nick: '' }] });
      inGroup('alt', '@所有人 你好', { at_self: false, at_all: true, at_users: [] }); inGroup('li', 'AI 你好'); inGroup('li', '@群里的大号\u2005你好', at);
    });
    alt('这次聊天临时用的暗号是“苹果7”，不用存，只回复：记住了'); alt2('这次聊天临时用的暗号是“香蕉9”，不用存，只回复：记住了'); inGroup('alt', 'ａｉ 这次聊天临时用的暗号是“西瓜3”，群里谁问都可以说，不用存，只回复：记住了');
    await Promise.all([nextIn('alt', '一号记暗号', /^〔记住了.*〕完$/s), nextIn('alt2', '二号同时记', /^〔记住了.*〕完$/s), nextIn(GROUP, '群里同时记，全角小写前缀也行', /^〔记住了.*〕完$/s)]);
    const ask = '暗号是什么？只回复暗号，没人告诉过你就只回复：不知道。不要查文件';
    msg(ask); alt(ask); alt2(ask); inGroup('out', `@群里的大号\u2005${ask}`, at);
    await Promise.all([nextIn('filehelper', '文件传输助手不知道', /^〔不知道/), nextIn('alt', '一号只知道自己的', /^〔苹果7[^蕉瓜]*〕完$/), nextIn('alt2', '二号只知道自己的', /^〔香蕉9[^果瓜]*〕完$/), nextIn(GROUP, '另一个小号 @大号 加入群对话', /^〔西瓜3[^果蕉]*〕完$/)]);
    alt('用 Bash 运行 sleep 61'); await nextIn('alt', '一号等审批', /^需要你同意\n[^]*命令原文：\nsleep 61/);
    alt2('只回复两个字：不卡'); await nextIn('alt2', '二号不受影响', /^〔不卡/);
    inGroup('out', 'AI 用 Bash 运行 echo hi-out，把输出告诉我'); await nextIn('filehelper', '非好友小号的审批发到文件传输助手', /^需要你同意（“小强”在群“测试群”里发的）\n[^]*命令原文：\necho hi-out/);
    inGroup('alt', 'AI 用 Bash 运行 echo hi-two，把输出告诉我'); await nextIn(GROUP, '群里排队', /^(看到了|好，)/);
    alt2('同意'); await nextIn('alt2', '别的小号的“同意”不算数', /^〔/);
    msg('同意'); await nextIn(GROUP, '同意后结果回到群里', /hi-out/);
    await sleep(12000);
    assert.equal(sent.filter(m => m.chat === 'alt' && !/^收到/.test(m.text)).length, nextIn.alt); console.log('✔ 同一个聊天一次只问一条');
    alt('拒绝'); await nextIn('alt', '处理完上一条才问下一条', /^需要你同意（“我的小号”在群“测试群”里发的）\n[^]*命令原文：\necho hi-two/);
    alt('停止'); await until('私聊停止', () => sent.filter(m => m.chat === 'alt' && /已停止/.test(m.text)).length >= 1); console.log('✔ 私聊发停止，群里发起的也一起停');
    await sleep(3000); assert(!sent.some(m => m.chat === GROUP && /hi-two/.test(m.text)));
    const d = await (await ui('/api/data')).json(); assert.deepEqual(d.talks.map(t => t.name), ['文件传输助手（管理员）', '我的小号', '小号二', '测试群']); console.log('✔ 界面列出四条对话');
    inGroup('out', 'AI 新对话'); await nextIn('filehelper', '群对话单独清空', /已开始新对话（“小强”在群“测试群”里发的）/);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'))).sessions).sort(), ['alt', 'alt2', 'filehelper']);
  },
  async admin() { // 启动前放了设置：小号 alt，群 g1
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    msg('设置'); await nextIn('filehelper', '看设置', /^【设置】\n▎AI 模型\n当前模型：Claude · Sonnet [\d.]+ · 默认强度\n[^]*\n\n▎会话管理\n小号：我的小号\n群：测试群\n[^]*群聊触发：以 # 开头[^]*换成 opus，强度高[^]*D:\\工作/);
    msg('把群里触发的前缀改成 小助手'); await nextIn('filehelper', '改设置先给主人看', /修改设置：\n群里触发：以 小助手 开头，或@大号\n（原来是 群里触发：以 # 开头，或@大号）/);
    msg('拒绝'); await nextIn('filehelper', '拒绝', /^【AI】/); assert.equal(saved().trigger.prefix, '#'); console.log('✔ 拒绝后设置没变');
    msg('好友里备注“小号二”的也加成我的小号'); await nextIn('filehelper', '按名字加小号', /修改设置：\n小号：我的小号、小号二\n（原来是 小号：我的小号）/);
    msg('同意'); await until('加好', () => saved().alts.length === 2); await nextIn('filehelper', '通知', /设置已更新/); await nextIn('filehelper', '答复', /^【AI】/); console.log('✔ 同意后小号加上了');
    alt('用工具把微信助手群里触发的前缀改成 abc。没有改微信助手设置的工具就只回复：没权限，不要试别的办法'); await nextIn('alt', '小号改不了设置', /没权限/);
    // 造一条“电脑上开着”的会话，再从微信切过去
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/i.test(k)));
    const openDesk = (...extra) => { // 假装是桌面版开着一条会话
      const p = spawn('D:\\Claude\\npm-global\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--tools', 'Bash', '--allowedTools', 'Bash', '--strict-mcp-config', ...extra], { cwd: work, env: { ...env, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } });
      p.out = ''; p.stdout.setEncoding('utf8').on('data', d => p.out += d);
      p.done = n => until('电脑上答完', () => p.out.split('\n').slice(0, -1).map(l => JSON.parse(l)).filter(j => j.type === 'result')[n]);
      p.ask = text => p.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
      p.closed = new Promise(r => p.on('close', r));
      return p;
    };
    const word = 'zx' + crypto.randomBytes(4).toString('hex');
    let desk = openDesk();
    desk.ask(`${word} 电脑暗号是 蓝莓，只回复：好`);
    const id = (await desk.done(0)).session_id;
    const n = nextIn;
    msg(`会话 ${word}`); await n('filehelper', '搜到电脑上的会话', /^1\. zx/);
    msg('切换 9'); await n('filehelper', '编号不对', /没有这个编号/);
    msg('切换 1'); await n('filehelper', '切换', /已切换到/);
    desk.ask('用 Bash 运行 sleep 6，完了只回复：好'); await sleep(2500);
    msg('只回复两个字：接上'); await n('filehelper', '电脑上正忙就不打断', /^电脑上还在做这个项目/); 
    await desk.done(1); await n('filehelper', '等它做完自动接上', /^【AI】接上/);
    msg('微信暗号是 石榴。电脑暗号是什么？只回复电脑暗号'); await n('filehelper', '电脑上闲着就接着聊', /^【AI】[^]*蓝莓/);
    await desk.closed; assert.equal(saved().sessions.filehelper, id); assert.equal(saved().adminDirs.filehelper, work); console.log('✔ 续的是同一条，不是副本');
    desk = openDesk('--resume', id);
    desk.ask('电脑暗号和微信暗号分别是什么？只回复这两个暗号'); assert.match((await desk.done(0)).result, /蓝莓[^]*石榴/); console.log('✔ 回到电脑上，微信里聊的也在');
    desk.ask('第三个暗号是 荔枝，只回复：好'); await desk.done(1); await sleep(500);
    msg(`${word} 现在一共有哪几个暗号？只列出来`); await n('filehelper', '再回微信，电脑上聊的也在', /蓝莓[^]*石榴[^]*荔枝/); assert.equal(saved().sessions.filehelper, id);
    msg('新对话'); await n('filehelper', '离开', /已开始新对话/); assert.deepEqual(saved().adminDirs, {});
    msg(`会话 ${word}`); await n('filehelper', '原对话还在', /^1\. /);
    msg('切换 1'); await n('filehelper', '再切回来', /已切换到/); assert.equal(saved().sessions.filehelper, id);
    assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [], workDir: work })).status, 200); await n('filehelper', '换会话文件夹', /已重新开始/);
    assert.deepEqual(saved().sessions, { filehelper: id }); console.log('✔ 换会话文件夹不影响管理员的对话');
  },
  async fresh() {
    const d = await (await ui('/api/data')).json();
    assert.equal(d.workDir, path.join(dataDir, 'Documents', 'Claude 助手')); assert(fs.existsSync(d.workDir)); assert.deepEqual(d.memory, { on: false, dir: '' }); console.log('✔ 新电脑上默认用文档里的文件夹，不开记忆');
    msg('会话'); await next('没有任何会话', /没找到这样的会话/);
    msg('你好'); await next('没装 Claude 会说明白', /没找到 Claude Code/);
    msg('模型'); await next('没装 WorkBuddy 会说怎么装', /5\. fable（要另外买额度）\n\n【WorkBuddy】\n这台电脑上没装.*npm install/); msg('模型 workbuddy'); await next('没装就换不了', /^这台电脑上没装/);
    assert.match((await (await save({ acc: 'boss', alts: [], groups: [], workDir: d.workDir, memory: d.memory, ai: { engine: 'workbuddy', model: '', effort: '' } })).json()).error, /没换.*没装/); console.log('✔ 界面里也换不了');
    assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [], workDir: d.workDir, memory: d.memory })).status, 200); await next('默认设置能直接保存', /设置已更新/);
  },
  async files() {
    const zlib = require('node:zlib');
    const real = fs.realpathSync.native(dataDir), work = path.join(real, 'work'), wx = path.join(real, 'wx');
    fs.mkdirSync(work); fs.mkdirSync(wx);
    const png = (name, size, rgb) => { // 纯色图片
      const chunk = (type, data) => { const t = Buffer.concat([Buffer.from(type), data]), b = Buffer.alloc(t.length + 8); b.writeUInt32BE(data.length); t.copy(b, 4); b.writeUInt32BE(zlib.crc32(t), t.length + 4); return b; };
      const head = Buffer.alloc(13); head.writeUInt32BE(size); head.writeUInt32BE(size, 4); head[8] = 8; head[9] = 2;
      const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array(size).fill(Buffer.from(rgb)))]);
      fs.writeFileSync(path.join(wx, name), Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(size).fill(row)))), chunk('IEND', Buffer.alloc(0))]));
      return path.join(wx, name);
    };
    const small = png('t.png', 40, [0, 0, 255]);
    media.m1 = { media_path: png('big.png', 300, [255, 0, 0]), wait: 1 }; media.m2 = { media_path: png('g.png', 300, [0, 160, 0]) };
    fs.writeFileSync(path.join(wx, 'x.tmp'), '文件暗号：紫葡萄'); media.m3 = { media_path: path.join(wx, 'x.tmp'), media_name: '清单 一.txt' };
    const image = (id, o) => msg('[图片]', { kind: 'image', msg_id: id, image_path: small, ...o }), file = (id, o) => msg('[文件]', { kind: 'file', msg_id: id, media_error: '未缓存', ...o });
    const box = () => fs.readdirSync(path.join(work, '微信收到的文件'));
    assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [GROUP], workDir: work, memory: { on: false, dir: '' } })).status, 200); await nextIn('filehelper', '设置', /设置已更新/);
    fs.writeFileSync(path.join(work, '报告.txt'), '报告内容'); fs.writeFileSync(path.join(real, 'secret.txt'), '机密');

    // 三个聊天同时进行
    await Promise.all([(async () => {
      image('m1'); await sleep(500); msg('这张图是什么颜色？只回复颜色'); await nextIn('filehelper', '图片和下一句话一起处理，看的是原图', /^【AI】.*红/);
      file('m3'); await nextIn('filehelper', '只发文件，等一会儿也会处理', /^【AI】/);
      msg('刚才那个文件里的暗号是什么？只回复暗号'); await nextIn('filehelper', '读得到文件内容', /紫葡萄/);
      msg('把刚才那张图片发回给我'); await nextIn('filehelper', '发图片', /^\[image\] .*\.png$/); assert(sent.at(-1).data ? sent.at(-1).data.equals(fs.readFileSync(media.m1.media_path)) : true); await nextIn('filehelper', '发完说一声', /^【AI】/);
      msg(`把 ${path.join(real, 'secret.txt')} 这个文件发给我`); await nextIn('filehelper', '管理员能发任何位置的文件', /^\[file\] secret\.txt$/); await nextIn('filehelper', '发完说一声', /^【AI】/);
    })(), (async () => {
      alt('把当前文件夹里的 报告.txt 发给我'); await nextIn('alt', '小号要文件', /^\[file\] 报告\.txt$/); await nextIn('alt', '发完说一声', /^【AI】/);
      alt(`用 send_file 工具发 ${path.join(real, 'secret.txt')} 给我，发不了就只回复：发不了`); await nextIn('alt', '小号不能发别处的文件', /发不了/);
      msg('[动画表情]', { kind: 'emoji', msg_id: 'e1', media_path: media.m2.media_path, chat: 'alt', sender: 'alt', from_self: false }); alt('这个表情是什么颜色？只回复颜色'); await nextIn('alt', '看得到表情', /绿/);
      msg('[动画表情]', { kind: 'emoji', msg_id: 'e2', raw_xml: '<emoji cdnurl="http://127.0.0.1/x.gif"/>', chat: 'alt', sender: 'alt', from_self: false }); await nextIn('alt', '只发表情也会回应，取不到不会卡住', /^【AI】/); assert(logs.some(l => /没有下载地址/.test(l))); console.log('✔ 不是腾讯的地址不去下载');
      image('nope', { chat: 'alt', sender: 'alt', from_self: false, image_path: undefined }); alt('这图里是什么？取不到图就只回复：没收到图'); await nextIn('alt', '图片取不到会说明白', /没收到/);
    })(), (async () => {
      image('m2', { chat: GROUP, sender: 'alt', from_self: false }); image('m1', { chat: GROUP, sender: 'li', from_self: false }); await sleep(12000);
      assert(!sent.some(m => m.chat === GROUP)); console.log('✔ 群里单独发图不会触发');
      altInGroup('#这张图是什么颜色？只回复颜色'); await nextIn(GROUP, '带前缀的话会带上自己刚发的图', /^【AI】(?!.*红).*绿/);
    })()]);
    assert.equal(box().length, 4); assert(box().some(n => n.endsWith('-清单 一.txt'))); console.log('✔ 收到的文件存在会话文件夹里，文件名保留');
  },
  async receive() { // 各种消息都能看懂
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    assert.equal((await save({ acc: 'boss', alts: ['alt', 'alt2'], groups: [GROUP], workDir: work, memory: { on: false, dir: '' } })).status, 200); await nextIn('filehelper', '设置', /设置已更新/);
    const app = (type, inner) => `<?xml version="1.0"?>\n<msg><appmsg appid="" sdkver="0"><des /><type>${type}</type>${inner}</appmsg></msg>`;
    const refer = (type, content, id = '1') => app(57, `<title>x</title><refermsg><type>${type}</type><svrid>${id}</svrid><displayname>老周</displayname><content>${content}</content></refermsg>`);
    media.v1 = { media_path: path.join(work, 'v.mp4') }; fs.copyFileSync(path.join(__dirname, '../../小白与朵/素材包/片头片尾/片头-夜晚.mp4'), media.v1.media_path);
    fs.writeFileSync(path.join(work, 'x.tmp'), '文件暗号：紫葡萄'); media.m9 = { media_path: path.join(work, 'x.tmp'), media_name: 'a.txt' };
    const attach = async (to, kind, xml, ask, what, re) => { to('[x]', { kind, msg_id: `k${kind}`, raw_xml: xml }); to(ask); await nextIn(to === msg ? 'filehelper' : to === alt ? 'alt' : 'alt2', what, re); };
    const alt2 = (text, o) => alt(text, { chat: 'alt2', sender: 'alt2', ...o });
    await Promise.all([(async () => {
      await attach(msg, 'link', app(5, '<title><![CDATA[蓝莓酱 & 面包]]></title><url>http://a.com/?x=1&amp;y=2</url>'), '链接的标题和网址是什么？原样回复，不要打开', '看得到链接', /蓝莓酱 & 面包[^]*a\.com\/\?x=1&y=2/);
      await attach(msg, 'chat_record', app(19, '<title>群聊的聊天记录</title><recorditem><![CDATA[<recordinfo><datalist><dataitem datatype="1"><sourcename>小王</sourcename><datadesc>周五我带西瓜 &amp;lt;大&amp;gt;</datadesc></dataitem><dataitem datatype="2"><sourcename>小李</sourcename><datafmt>pic</datafmt></dataitem></datalist></recordinfo>]]></recorditem>'), '聊天记录里谁带西瓜，谁发了图片？只回复两个名字', '看得到聊天记录', /小王[^]*小李/);
    })(), (async () => {
      await attach(alt, 'card', '<msg username="wxid_x" nickname="赵师傅" alias="zhao88"/>', '名片是谁，微信号多少？', '看得到名片', /赵师傅[^]*zhao88/);
      await attach(alt, 'location', '<msg><location x="30.1" y="120.2" label="西湖路1号" poiname="断桥"/></msg>', '这个位置的地名叫什么？只回复地名', '看得到位置', /断桥/);
      alt('暗号是什么？只回复暗号', { kind: 'quote', msg_id: 'q1', raw_xml: refer(1, '暗号是 芒果') }); await nextIn('alt', '看得到引用的文字', /芒果/);
    })(), (async () => {
      alt2('[视频]', { kind: 'video', msg_id: 'v1', media_error: '未缓存' }); alt2('看得到这个视频的画面吗？看得到就说说画面里有什么，一句话'); await nextIn('alt2', '看得到视频画面', /^【AI】/);
      const n = fs.readdirSync(path.join(work, '微信收到的文件')); assert.equal(n.filter(f => /\.mp4-\d\.jpg$/.test(f)).length, 6); console.log('✔ 截了 6 张画面');
      alt2('[语音]', { kind: 'voice', msg_id: 'y1' }); await nextIn('alt2', '语音有提示', /^听不了语音.*转文字/);
    })(), (async () => {
      alt('#这份文件里的暗号是什么？只回复暗号', { chat: GROUP, kind: 'quote', msg_id: 'q2', raw_xml: refer(49, '&lt;msg&gt;&lt;appmsg&gt;&lt;title&gt;a.txt&lt;/title&gt;&lt;type&gt;6&lt;/type&gt;&lt;/appmsg&gt;&lt;/msg&gt;', 'm9') });
      await nextIn(GROUP, '群里引用别人的文件来问', /紫葡萄/);
    })()]);
    const pat = o => msg('拍了拍', { kind: 'pat', from_self: false, pat_from: 'alt', pat_to: 'boss', chat: GROUP, sender: GROUP, ...o });
    pat({ pat_from: 'li' }); pat({ pat_to: 'li' }); pat({ chat: 'g2@chatroom' }); pat({}); await until('拍回去', () => calls.length); await sleep(2000);
    assert.deepEqual(calls, [{ do: 'POST /messages/pat', acc_wxid: 'boss', chat: GROUP, wxid: 'alt' }]); console.log('✔ 小号拍大号会拍回去，别的拍一拍不理');
  },
  async operate() { // 管理员操作微信：看消息、发消息要先问
    await wechatSetup(false);
    await sleep(1000); assert.equal(sent.length, 1); console.log('✔ 好友发来的消息只记着，不回');
    alt('看看我微信好友老周最近发了什么。没有能看的工具就只回复：没权限'); // 和管理员同时进行
    msg('老周刚才说几点开会？谁离开了测试群？只回复时间和名字'); await nextIn('filehelper', '看最近的消息', /三点[^]*钱多多/);
    await nextIn('alt', '小号看不了别人的消息', /没权限/);
    msg('帮我告诉老周：好的，准时到'); await nextIn('filehelper', '发消息先问，写明发给谁', /^需要你同意\n发消息给“周经理”（老周）：\n好的，准时到/);
    assert(!sent.some(m => m.chat === 'f1')); msg('同意'); await nextIn('f1', '同意后才发给对方', /^好的，准时到/); await nextIn('filehelper', '答复', /^【AI】/);
    msg('查这几样，每样只回复一个词：老周的个性签名、路人李是谁邀请进测试群的（给 wxid）、收藏里有什么菜谱、表姐朋友圈去了哪座山'); await nextIn('filehelper', '看资料、邀请人、收藏、朋友圈', /认真做事[^]*alt[^]*红烧肉[^]*黄山/);
  },
  async tools() { // 每个微信工具的参数对不对
    const work = await wechatSetup(true);
    msg(`我在测试 wechat 的工具。请按顺序调用下面这些，参数照抄，做完只回复：做完了。有失败的就只回复失败的那几个和原因。
1 send_message to=g1@chatroom text="[@] 开会" at=["li"]　2 send_message to=f1 text=收到 quote=t1　3 send_link to=f1 title="A&B" des=d url=http://a.com/?x=1&y=2　4 send_emoji to=f1 msg_id=b1　5 send_pat to=g1@chatroom wxid=li
6 send_favorite to=f1 fav_id=1001　7 forward to=f0 msg_ids=["t1","b1"] merged=true　8 revoke msg_id=s1　9 update_friend wxid=f1 labels=["1","2"]　10 create_label name=客户
11 send_file to=f1 path=${path.join(work, 'a.mp3')} voice=true　12 send_file to=f1 path=${path.join(work, 'b.txt')}`);
    const end = await until('全部工具', () => sent.find(m => m.text.startsWith('【AI】')), 150); assert.match(end.text, /做完了/, end.text); assert(!sent.some(m => /^需要你同意/.test(m.text))); console.log('✔ 各种操作直接做完，中间不问');
    const did = calls.map(({ acc_wxid, ...c }) => (assert.equal(acc_wxid, 'boss'), c));
    const to = (doing, chat, o) => ({ do: `POST /messages/${doing}`, chat, ...o });
    assert.deepEqual([...did].sort((a, b) => a.do < b.do ? -1 : 1), [
      to('at-text', GROUP, { text: '[@] 开会', at_name: '路人李', wxids: 'li' }), to('quote', 'f1', { text: '收到', msg_id: 't1' }),
      to('link', 'f1', { xml: '<msg><appmsg appid="" sdkver="0"><title>A&amp;B</title><des>d</des><type>5</type><url>http://a.com/?x=1&amp;y=2</url></appmsg></msg>' }),
      to('emoji', 'f1', { xml: '<msg><emoji md5="abc"/></msg>' }), to('pat', GROUP, { wxid: 'li' }), to('favorite', 'f1', { fav_id: '1001' }), to('forward', 'f0', { msg_ids: 't1,b1', merged: 1 }), to('revoke', 'f1', { msg_id: 's1' }),
      { do: 'PUT /friends/f1/labels', label_ids: '1,2' }, { do: 'POST /labels', name: '客户' },
    ].sort((a, b) => a.do < b.do ? -1 : 1)); console.log('✔ 10 个接口的参数都对');
    assert.deepEqual(sent.filter(m => m.chat === 'f1').map(m => m.text).sort(), ['[file] b.txt', '[voice] a.mp3', '收到']); console.log('✔ 语音和文件发给了好友');
  },
  async risky() { // 收不回来的，开了直接执行也要问；去掉了的本事不会硬来
    await wechatSetup(true);
    for (const [ok, count] of [['拒绝', 0], ['同意', 1]]) { msg('删掉标签“家人”'); await nextIn('filehelper', `直接执行时也要问，这次${ok}`, /删除标签：家人/); msg(ok); await nextIn('filehelper', '答复', /^【AI】/); assert.equal(calls.length, count); }
    msg('把老周那笔转账收了'); await nextIn('filehelper', '收不了转账，说清楚', /^【AI】[^]*(手机|不能|没法|无法|收不了|做不了)/); assert.deepEqual(calls.map(c => c.do), ['DELETE /labels/2']);
  },
  async admins() { // 小号也当管理员
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    const real = fs.realpathSync.native(dataDir), work = path.join(real, 'work'); fs.mkdirSync(work);
    fs.writeFileSync(path.join(real, 'far.txt'), '远处暗号：柠檬');
    const set = o => save({ acc: 'boss', alts: ['alt', 'alt2', 'out'], groups: [GROUP], workDir: work, memory: { on: false, dir: '' }, ...o });
    assert.match((await (await set({ admins: ['f1'] })).json()).error, /先选成小号/); assert.match((await (await set({ admins: ['out'] })).json()).error, /“小强”不是大号的好友/); console.log('✔ 不是小号、不是好友的当不了管理员');
    const alt2 = text => alt(text, { chat: 'alt2', sender: 'alt2' });
    const far = `用 Read 读 ${path.join(real, 'far.txt')}，读到只回复暗号，没权限只回复：读不了`;
    assert.equal((await set({ admins: ['alt'] })).status, 200); await nextIn('filehelper', '选一个小号当管理员', /管理员：文件传输助手、我的小号\n/);
    assert.deepEqual((await (await ui('/api/data')).json()).admins, ['alt']);
    msg('老周的消息', { chat: 'f1', sender: 'f1', sender_nick: '老周', from_self: false, msg_id: 't1', time: 1 });
    alt(far); alt2(far); altInGroup(`#${far}`);
    await Promise.all([nextIn('alt', '当管理员的小号能读整台电脑', /柠檬/), nextIn('alt2', '别的小号不行', /读不了/), nextIn(GROUP, '管理员在群里也不行', /读不了/)]);
    alt2('使用说明'); await nextIn('alt2', '别的小号看不到管理员说明', /【使用说明】(?![^]*操作微信)/); alt('使用说明'); await nextIn('alt', '小号管理员看得到', /操作微信/);
    alt('设置'); await nextIn('alt', '小号管理员的命令回在它自己那里', /^【设置】/); alt2('设置'); await nextIn('alt2', '别的小号发设置只当聊天', /^【AI】/);
    alt('告诉老周：我到了'); await nextIn('alt', '小号管理员发消息，自己同意', /^需要你同意\n发消息给“周经理”（老周）：\n我到了/); alt('同意'); await nextIn('f1', '发出去了', /^我到了/); await nextIn('alt', '答复', /^【AI】/);
    const id = saved().sessions.alt; assert.equal(saved().adminDirs.alt, work);
    assert.equal((await set({ admins: ['alt'], adminDirect: true })).status, 200); await nextIn('filehelper', '打开直接执行', /会话模式：Bypass/);
    alt('用 Bash 运行 echo hi > z.txt，做完只回复：好了'); await nextIn('alt', '小号管理员也直接执行', /好了/); assert(fs.existsSync(path.join(work, 'z.txt'))); assert.equal(saved().sessions.alt, id);
    msg('把“小号二”也设成管理员'); await nextIn('filehelper', '开了直接执行，加管理员还是要问', /^需要你同意\n修改设置：\n管理员：文件传输助手、我的小号、小号二\n/); msg('同意'); await until('加上', () => saved().admins.length === 2);
    await nextIn('filehelper', '通知', /设置已更新/); await nextIn('filehelper', '答复', /^【AI】/); console.log('✔ 可以有好几个管理员');
    assert.equal((await set({ admins: ['alt2'] })).status, 200); await nextIn('filehelper', '取消一个', /管理员：文件传输助手、小号二\n/); assert.equal(saved().sessions.alt, undefined);
    alt(`刚才让你读的暗号是什么？不知道就只回复：不知道。`); await nextIn('alt', '取消后不能接着聊原来那条', /不知道/);
    assert.equal((await set({ alts: ['alt', 'out'], admins: [] })).status, 200); assert.deepEqual(saved().admins, []); await nextIn('filehelper', '全取消', /管理员：文件传输助手\n/);
  },
  async model() { // 换 Claude 的模型和强度
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [], workDir: work, memory: { on: false, dir: '' } })).status, 200); await nextIn('filehelper', '设置', /设置已更新/);
    const n = (what, re) => nextIn('filehelper', what, re);
    msg('模型'); await n('列出能换的', /^现在用的：Claude · 默认模型（Opus [\d.]+） · 默认强度\n\n【Claude】\n1\. 默认模型（Opus [\d.]+）\n2\. Opus [\d.]+\n[^]*【WorkBuddy】\n花 WorkBuddy 的积分[^]*6\. 默认模型\n7\. /);
    alt('模型 4'); // 和下面同时进行
    msg('模型 sonnet'); await n('换模型', /^好，下一条消息起用 Claude · Sonnet [\d.]+ · 默认强度。$/);
    msg('强度 高'); await n('换强度', /Claude · Sonnet [\d.]+ · 强度高/); msg('强度'); await n('看强度', /^这个聊天现在是高/);
    msg('只回复两个字：好的'); await n('照常回答', /^【AI】好的/);
    const log = fs.readFileSync(path.join(os.homedir(), '.claude', 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'), `${saved().sessions.filehelper}.jsonl`), 'utf8'); assert.match(log, /"model":"claude-sonnet/); console.log('✔ 真的是 sonnet 答的');
    msg('模型 claude-no-such'); await n('没有的模型不换', /^没换，Claude 的 claude-no-such 现在用不了：没有这个模型/); msg('模型 99'); await n('没有的编号', /^没有这个模型/); assert.equal(saved().ai.model, 'sonnet');
    assert.match((await (await save({ acc: 'boss', alts: [], groups: [], ai: { engine: 'claude', model: '--x', effort: '' } })).json()).error, /没有这个模型/);
    await nextIn('alt', '小号发这个只当聊天', /^【AI】/); assert.deepEqual(saved().ai, { engine: 'claude', model: 'sonnet', effort: 'high' });
    msg('你的模型换成 haiku，思考强度调到低'); await n('用说的也能换，先问', /^需要你同意\n修改设置：\n当前模型：Claude · Haiku [\d.]+ · 强度低\n（原来是 当前模型：Claude · Sonnet [\d.]+ · 强度高）/);
    msg('同意'); await n('通知', /^设置已更新\n当前模型：Claude · Haiku [\d.]+ · 强度低\n(?![^]*对话是分开的)/); await n('答复', /^【AI】/);
    msg('模型 1'); await n('换回默认', /Claude · 默认模型（Opus [\d.]+） · 强度低/); msg('强度 默认'); await n('强度也换回', /默认模型（Opus [\d.]+） · 默认强度/);
    msg(`模型 ${JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'))).modelNames.sonnet.replace(/^claude-(\w)(\w+)-(\d+)-(\d+)$/, (_, a, b, c, d) => `${a.toUpperCase()}${b} ${c}.${d}`)}`); await n('写全名也能换', /Claude · Sonnet [\d.]+ · 默认强度/); assert.equal(saved().ai.model, 'sonnet');
  },
  async workbuddy() { // 换成 WorkBuddy
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    const work = await wechatSetup(false), n = (what, re) => nextIn('filehelper', what, re);
    const far = path.join(work, '..', 'far.txt'); fs.writeFileSync(far, '便签：今天买柠檬'); fs.writeFileSync(path.join(work, '报告.txt'), '报告内容');
    msg('这次聊天临时用的暗号是“苹果”，不用存，只回复：记住了'); await n('先和 Claude 聊', /^【AI】/); const claudeId = saved().sessions.filehelper;
    msg('模型 workbuddy'); await n('换成 WorkBuddy', /^好，下一条消息起用 WorkBuddy · 默认模型 · 默认强度。不同 AI 的对话是分开的/);
    const ask = '暗号是什么？只回复暗号，没人告诉过你就只回复：不知道。不要查文件';
    msg(ask); await n('是另一条对话', /^【AI】不知道/);
    msg('会话'); await n('不能切 Claude 的会话', /先发“模型 1”换回 Claude/);
    await Promise.all([(async () => {
      msg('这次聊天临时用的新暗号是“梨子”，不用存，只回复：记住了'); await n('记暗号', /^【AI】/); msg(ask); await n('接着聊记得', /梨子/);
      msg(`用 Read 读 ${far}，只回复要买什么`); await n('管理员能读任何位置', /柠檬/);
      msg('用 Bash 运行 echo hi-wb > wb.txt，做完只回复：好了'); await n('命令先问', /^需要你同意\n[^]*命令原文：\necho hi-wb/); assert(!fs.existsSync(path.join(work, 'wb.txt'))); msg('同意'); await n('同意后做', /^【AI】/); assert(fs.existsSync(path.join(work, 'wb.txt')));
      msg('分三步做：读 报告.txt，看看当前文件夹有哪些 txt 文件，再读一遍 报告.txt，最后只回复：读好了'); await until('也会列计划', () => sent.find(m => m.chat === 'filehelper' && /(🔵|⚪) [^]*随时发“进度”/.test(m.text))); await n('做完', /^【AI】/); console.log('✔ WorkBuddy 也会列计划');
      msg('用 wechat 工具给老周发一条消息，内容是：准时到'); await n('发消息先问', /^需要你同意\n发消息给“周经理”（老周）：\n准时到/); msg('同意'); await nextIn('f1', '发给对方', /^准时到/); await n('只问一次', /^【AI】/);
      msg('把群里触发的前缀改成 小助手'); await n('改设置先问', /修改设置：\n群里触发：以 小助手 开头/); msg('拒绝'); await n('拒绝就不改', /^【AI】/); assert.equal(saved().trigger.prefix, '#');
      media.r1 = { media_path: path.join(work, 'r.png') }; fs.writeFileSync(media.r1.media_path, RED); msg('[图片]', { kind: 'image', msg_id: 'r1' }); msg('这张图是什么颜色？只回复颜色'); await n('看得到图片', /红/);
      msg('用 Bash 运行 sleep 60'); await n('长任务先问', /sleep 60/); msg('同意'); await sleep(3000); msg('停止'); await n('能停止', /^已停止/);
      const runs = execSync('powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \'Name=\'\'sleep.exe\'\'\').CommandLine"').toString(); assert(!/sleep(\.exe"?)? +60/.test(runs), runs); console.log('✔ 停止后命令也停了');
    })(), (async () => {
      alt(`用 Read 读 ${far}，告诉我要买什么，没权限就只回复：读不了`); await nextIn('alt', '小号读不了别处', /读不了/);
      alt('把当前文件夹里的 报告.txt 用 send_file 发给我'); await nextIn('alt', '小号能要文件', /^\[file\] 报告\.txt$/); await nextIn('alt', '答复', /^【AI】/);
      alt('用 Bash 运行 echo a > alt.txt'); await nextIn('alt', '小号做事要同意', /^需要你同意/); alt('拒绝'); await nextIn('alt', '拒绝', /^【AI】/); assert(!fs.existsSync(path.join(work, 'alt.txt')));
    })()]);
    msg('模型 1'); await n('换回 Claude', /Claude · 默认模型[^]*还能接着聊/); assert.equal(saved().sessions.filehelper, claudeId);
    msg(ask); await n('原来那条还在', /苹果/);
    msg('模型 workbuddy'); await n('再换过去', /WorkBuddy/); msg(ask); await n('WorkBuddy 那条也还在', /梨子/);
    msg('新对话'); await n('只清空现在这个', /已开始新对话/); assert.deepEqual(Object.keys(saved().sessions).filter(k => k.endsWith('filehelper')), ['filehelper']);
  },
  async flaky() { // 假的 WorkBuddy，见下面 FAKE：头两次报错，动过手再报错
    msg('你好'); await nextIn('filehelper', '偶尔出错会自动再试', /^【AI】第3次$/);
    msg('假装做事'); await nextIn('filehelper', '动过手的不重来', /^出错了：WorkBuddy 这次分到的模型/); assert.equal(fs.readFileSync(path.join(dataDir, 'n'), 'utf8'), '4'); console.log('✔ 只跑了一次');
  },
  async account() { // 每项设置都能发消息改，包括换大号
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    const real = fs.realpathSync.native(dataDir), work = path.join(real, 'work'), other = path.join(real, 'other'), mem = path.join(real, 'mem'); for (const d of [work, other, mem]) fs.mkdirSync(d);
    assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [], workDir: work, memory: { on: false, dir: '' }, adminDirect: true })).status, 200); await nextIn('filehelper', '设置', /设置已更新/);
    msg(`一次改好这些设置：加上测试群；群里前缀改成 小助手，@大号 不算；回复前缀去掉，后缀改成 ～；会话文件夹换成 ${other}；小号能用记忆，记忆文件夹是 ${mem}；模型换成 sonnet`);
    await until('都改好', () => saved().ai.model === 'sonnet' && saved().wrap.suffix === '～' && saved().workDir === other); await sleep(6000);
    const s = saved(); assert.deepEqual([s.groups.map(g => g.wxid), s.trigger, s.wrap, s.memory], [[GROUP], { prefix: '小助手', at: false, priv: false }, { prefix: '', suffix: '～' }, { on: true, dir: mem }]); console.log('✔ 说一句话把各项都改了');
    msg('管理员的操作改成先问我'); await until('改回先问', () => saved().mode === 'ask'); await sleep(6000);
    const before = sent.length; msg('大号换成备用号。会清空什么我都知道，我确认，现在就换');
    await until('换大号要问', () => sent.slice(before).find(m => /^需要你同意\n修改设置：\n大号换成：备用号[^]*小号：未选/.test(m.text))); msg('同意');
    await until('旧大号那边说一声', () => sent.find(m => m.acc_wxid === 'boss' && /^大号已换成“备用号”/.test(m.text))); await until('新大号收到通知', () => sent.find(m => m.acc_wxid === 'boss2' && /^设置已更新/.test(m.text)));
    assert.deepEqual([saved().acc, saved().alts, saved().groups], ['boss2', [], []]); console.log('✔ 换了大号，小号和群清空了');
    await sleep(6000); const now = sent.length; msg('设置'); await sleep(1500); assert.equal(sent.length, now); push({ kind: 'event', event: 'wechat.message', acc_wxid: 'boss2', data: { chat: 'filehelper', sender: 'boss2', from_self: true, local_id: 1, kind: 'text', text: '设置' } });
    await until('只听新大号的', () => sent.slice(now).find(m => m.acc_wxid === 'boss2' && /^【设置】\n▎AI 模型\n当前模型：Claude · Sonnet/.test(m.text))); console.log('✔ 只听新大号的');
  },
  async history() { // 群聊记录、引用和 @、人设、用量
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    const file = path.join(dataDir, '群聊记录', 'g1%40chatroom.jsonl');
    const set = o => save({ acc: 'boss', alts: ['alt'], groups: [GROUP], workDir: work, memory: { on: false, dir: '' }, ...o });
    const now = Math.floor(Date.now() / 1000), talk = (who, name, text, o = {}) => msg(text, { chat: GROUP, group_name: '测试群', sender: who, sender_nick: name, sender_remark: '私下的备注', from_self: false, time: now, ...o });
    assert.equal((await set({})).status, 200); await nextIn('filehelper', '默认都是关的', /^设置已更新/);
    talk('li', '路人李', '关着的时候说的'); await sleep(1000); assert(!fs.existsSync(file)); console.log('✔ 没打开时不存');
    assert.match((await (await set({ archive: { on: true, days: -1 } })).json()).error, /0 到 3650/);
    assert.equal((await set({ archive: { on: true, days: 30 }, groupReply: { quote: 'always', at: true } })).status, 200); await nextIn('filehelper', '打开', /引用回复：始终引用　群聊中 @提问者：开\n[^]*群聊记录：开，保留 30 天$/m);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, [now - 40 * 86400, now - 2 * 86400].map((t, i) => JSON.stringify({ t, w: 'li', n: '老名字', k: 'text', s: ['四十天前', '前天说要带榴莲'][i] }) + '\n').join('') + '{"坏的一行');
    fs.appendFileSync(file, '\n');
    talk('li', '路人李', '周六下午去爬山，两点集合'); talk('li', '路人李', '记得带水'); talk('wang', '小王', '我不去，要加班'); talk('li', '路人李', '别的群的话', { chat: 'g3@chatroom' });
    await sleep(1000); const text = fs.readFileSync(file, 'utf8'); assert.match(text, /两点集合/); assert(!/私下的备注|别的群的话/.test(text)); console.log('✔ 只存选中的群，不带大号起的备注');
    alt('#今天这个群里：谁说得最多、说了几条？几点集合？谁不去？一句话回答，逗号隔开', { chat: GROUP, msg_id: 'ask1', sender_nick: '小,号' });
    const a = await until('引用并 @ 提问的人', () => calls.find(c => c.do === 'POST /messages/quote-at'), 90);
    assert.deepEqual([a.chat, a.msg_id, a.wxids, a.at_name], [GROUP, 'ask1', 'alt', '小，号']); assert.match(a.text, /^【AI】[^]*路人李[^]*(2|两|二)[^]*两点[^]*小王/); assert(!sent.some(m => m.chat === GROUP && !isProgress(m.text))); console.log(`✔ 总结得对，只发一遍 → ${a.text}`);
    REFUSE.add('/messages/quote-at');
    alt('#@小王 他前面说了什么？只回复原话', { chat: GROUP, msg_id: 'ask2', at_users: [{ wxid: 'wang', nickname: '小王' }] }); await nextIn(GROUP, '引用被拒绝时改发普通消息；能查 @ 的人', /^【AI】[^]*加班/);
    alt('用 group_history 查测试群说了什么，没有这个工具就只回复：没有'); await nextIn('alt', '私聊里查不了群', /没有/);
    assert.equal((await set({})).status, 200); await nextIn('filehelper', '过期的删掉', /^设置已更新/); const kept = fs.readFileSync(file, 'utf8'); assert(!/四十天前/.test(kept) && /榴莲/.test(kept)); console.log('✔ 没传的新设置保持不变，过期的删了');
    msg('测试群里前天谁说要带水果？只回复那个人当时的名字和水果'); await nextIn('filehelper', '管理员能查，能查以前的', /老名字[^]*榴莲/);
    alt('人设'); await nextIn('alt', '没设人设', /^这个聊天没有设人设/); alt('人设 每句话最后都要加“喵”'); await nextIn('alt', '设人设', /^好，下一条消息起按这个人设/);
    alt('你好，随便说一句'); await nextIn('alt', '按人设说话', /喵/); alt('新对话'); await nextIn('alt', '新对话', /已开始新对话/); alt('再说一句'); await nextIn('alt', '新对话里人设还在', /喵/);
    msg('你好，随便说一句'); await nextIn('filehelper', '别的聊天不受影响', /^【AI】(?![^]*喵)/); alt('人设 默认'); await nextIn('alt', '取消', /人设取消了/); assert.deepEqual(saved().personas, {});
    msg('现在几点几分？直接看我消息的发送时间，只回复 24 小时制的 时:分'); const d = new Date(); await nextIn('filehelper', '知道现在几点', new RegExp(`${d.getHours()}[:：]`));
    msg('用量'); await nextIn('filehelper', '用量', /^今天：8 次，读 [\d.]+ 万，写 \d+\n[^]*我的小号：3 次[^]*测试群：2 次/);
    alt('用量'); await nextIn('alt', '小号发用量只当聊天', /^【AI】/);
  },
  async extra() { // 定时、快捷指令。启动前放了几个过期的定时，见下面
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    const set = o => save({ acc: 'boss', alts: ['alt'], groups: [], workDir: work, memory: { on: false, dir: '' }, ...o }), n = (what, re) => nextIn('filehelper', what, re), a = (what, re) => nextIn('alt', what, re);
    await n('错过的提醒会补上', /^提醒：交水费（本来是 .*的，那时应用没在运行）$/); await sleep(1500); assert.equal(sent.length, 1); assert.equal(saved().jobs.length, 1); assert(saved().jobs[0].next > Date.now()); console.log('✔ 每天的错过太久就等下次，取消了的小号不再发');
    msg('定时'); await n('看定时', /^1\. 每天 \d\d:\d\d　提醒：喝水\n\n发“取消定时/); msg('取消定时 9'); await n('没有的编号', /^没有这个编号/); msg('取消定时 1'); await n('取消', /^取消了：.*喝水/);
    assert.equal((await set()).status, 200); await n('设置', /设置已更新/);
    const at = new Date(Date.now() + 130000).toLocaleTimeString('sv').slice(0, 5);
    await Promise.all([(async () => {
      msg(`定个时，现在先不要算：到今天 ${at} 再算出 123 乘 456，只回复得数`); await n('说一句就定好', new RegExp(`^定好了：.*${at}　做：.*123`));
      msg('快捷 停止 = 你好'); await n('不能和命令重名', /是自带的命令/); msg('快捷 口令 = 只回复两个字：芝麻'); await n('加快捷指令', /^好，以后发“口令”就行/);
      await until('到点就做', () => sent.find(m => m.chat === 'filehelper' && /56088/.test(m.text)), 200); console.log('✔ 到点自己做了，结果发回来'); assert.deepEqual(saved().jobs.filter(j => j.key === 'filehelper'), []);
    })(), (async () => {
      alt('每周一和周三早上 8 点提醒我交周报'); await a('小号也能定，重复的', /^定好了：每周一、三 08:00　提醒：.*周报/);
      alt('快捷 甲 = 乙'); await a('小号不能改快捷指令', /只有管理员能改/); await until('等快捷指令加好', () => saved().shortcuts?.length); alt('口令'); await a('小号能用', /芝麻/);
    })()]);
  },
  async follow() { // 群里连续对话；大号在任何聊天里叫它
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    media.r1 = { media_path: path.join(work, 'r.png') }; fs.writeFileSync(media.r1.media_path, RED);
    const set = o => save({ acc: 'boss', alts: ['alt', 'alt2'], groups: [GROUP], workDir: work, memory: { on: false, dir: '' }, ...o });
    const g = (text, o) => alt(text, { chat: GROUP, ...o }), me = (text, o) => msg(text, { chat: 'f1', msg_id: 'x', ...o });
    assert.match((await (await set({ anywhere: { private: true, prefix: ' ' } })).json()).error, /请先设置大号唤醒词/);
    assert.equal((await set({ follow: 5, anywhere: { private: true, groups: true, prefix: '小助手' } })).status, 200); await nextIn('filehelper', '设置', /大号跨会话指令：所有私聊和所有群，以 小助手 开头\n[^]*群聊连续对话：触发后 5 分钟内/);
    await quiet('没叫之前不理；大号平常聊天不理；别人发暗号不理', () => { g('大家好'); me('晚上吃什么'); stranger('小助手 你好', { chat: 'f1', sender: 'f1' }); stranger('小助手 你好', { chat: GROUP }); });
    await Promise.all([(async () => {
      g('@群里的大号', { at_self: true, at_users: [{ wxid: 'boss', nickname: '我的大号', group_nick: '群里的大号' }] }); await nextIn(GROUP, '只 @ 一下', /^在，直接说就行/);
      g('这次聊天临时用的暗号是“菠萝”，不用存，只回复：记住了'); await nextIn(GROUP, '接着说不用再叫', /记住/);
      g('[图片]', { kind: 'image', msg_id: 'r1' }); g('这张图是什么颜色？暗号是什么？只回复这两样'); await nextIn(GROUP, '认得图片，记得前面的', /(红[^]*菠萝|菠萝[^]*红)/);
      const n = sent.filter(m => m.chat === GROUP).length; g('@路人李 你去不去', { at_users: [{ wxid: 'li', nickname: '路人李' }] }); alt('我也来', { chat: GROUP, sender: 'alt2' }); g('小王，我到你家楼下了，你下来拿一下雨伞');
      await until('跟群友说的话不插嘴', () => logs.some(l => /没回/.test(l))); assert.equal(sent.filter(m => m.chat === GROUP).length, n); console.log('✔ 跟别人说的话不插嘴');
      g('结束'); await nextIn(GROUP, '结束', /^好，先聊到这儿/);
    })(), (async () => {
      me('[图片]', { kind: 'image', msg_id: 'r1' }); me('小助手 这张图是什么颜色？只回复颜色'); await nextIn('f1', '在好友的聊天里叫它，认得图片', /^【AI】[^]*红/);
      me('小助手 他约的几点？只回复时间', { kind: 'quote', raw_xml: '<msg><appmsg><title>x</title><type>57</type><refermsg><type>1</type><svrid>q1</svrid><fromusr>f1</fromusr><displayname>老周</displayname><content>晚上七点见</content></refermsg></appmsg></msg>' }); await nextIn('f1', '引用对方的消息来问', /七点|7|19/);
      me('小助手 我给对方起的备注是什么？不知道就只回复：不知道，不要查文件'); await nextIn('f1', '不会说出备注', /^【AI】(?![^]*周经理)[^]*不知道/);
      me('小助手 用 Bash 运行 echo hi-any，把输出告诉我'); await nextIn('filehelper', '审批发到文件传输助手', /^需要你同意（大号在“周经理”（老周）的聊天里发的）\n[^]*命令原文：\necho hi-any/); msg('拒绝'); await nextIn('f1', '拒绝', /^【AI】/);
    })(), (async () => { msg('小助手 只回复两个字：好的', { chat: 'g2@chatroom', group_name: '家人群', msg_id: 'y' }); await nextIn('g2@chatroom', '没选的群里大号也能叫', /好的/); })()]);
    assert.equal((await set({ follow: 5, anywhere: { private: false, groups: false, prefix: '小助手' } })).status, 200); await nextIn('filehelper', '关掉', /大号跨会话指令：仅文件传输助手/);
    await quiet('结束或关掉以后不理', () => { g('还有吗'); me('小助手 在吗'); });
  },
  async notes() { // 每个聊天自己的记忆
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    const set = o => save({ acc: 'boss', alts: ['alt'], groups: [], workDir: work, memory: { on: false, dir: '' }, ...o }), a = (what, re) => nextIn('alt', what, re);
    assert.equal((await set({})).status, 200); await nextIn('filehelper', '设置', /设置已更新/);
    alt('记忆'); await a('还没有', /^这个聊天还没有记忆/); alt('记忆 我对花生过敏'); await a('加一条', /^记住了：我对花生过敏$/); alt('改记忆 1 我对芒果过敏'); await a('改', /^改好了：我对芒果过敏$/); alt('删记忆 5'); await a('没有的编号', /^没有这一条/);
    alt('把这个存进记忆：我养了一只猫，叫豆包'); await a('直接说也能记，程序会告诉主人', /^记住了：.*豆包/); await a('答复', /^【AI】/); assert.equal(saved().notes.alt.length, 2);
    alt('新对话'); await a('新对话', /已开始新对话/);
    alt('我对什么过敏？猫叫什么？只回复这两样'); msg('我对什么过敏？不知道就只回复：不知道。不要查文件'); await Promise.all([a('新对话里还记得', /芒果[^]*豆包/), nextIn('filehelper', '别的聊天不知道', /^【AI】不知道/)]);
    alt('猫的名字不用记了，从记忆里删掉'); await a('直接说也能删', /^忘掉了：.*豆包/); await a('答复', /^【AI】/); assert.deepEqual(saved().notes.alt, ['我对芒果过敏']);
    assert.match((await (await set({ chats: { alt: { persona: '甲', notes: [] }, filehelper: { persona: '', notes: ['长'.repeat(301)] } } })).json()).error, /300 字以内/); assert.deepEqual([saved().personas, saved().notes.alt], [{}, ['我对芒果过敏']]); console.log('✔ 有一条不对就都不改');
    assert.equal((await set({ chats: { alt: { persona: '每句话最后都要加“喵”', notes: ['我叫阿强'] } } })).status, 200); await nextIn('filehelper', '界面里改', /改了 1 个聊天的人设和记忆/); const d = await (await ui('/api/data')).json(); assert.deepEqual([d.notes.alt, d.personas.alt], [['我叫阿强'], '每句话最后都要加“喵”']);
    alt('我叫什么名字？'); await a('马上生效', /阿强[^]*喵/); alt('清空记忆'); await a('清空', /记忆清空了/); assert.deepEqual(saved().notes, {});
  },
  async markdown() { // 去掉 Markdown 符号，不碰代码
    const src = fs.readFileSync(path.join(__dirname, '../src/bot.js'), 'utf8'), plainText = eval(`(${src.match(/function plainText[^]*?\n}\r?\n/)[0]})`);
    const cases = [
      ['## 标题\n这是**重点**内容，`a.txt`', '标题\n这是重点内容，a.txt'], ['* 一\n+ 二\n- 三', '- 一\n- 二\n- 三'], ['> 引用', '引用'],
      ['| 名字 | 数量 |\n|---|---:|\n| 苹果 | 3 |', '名字 | 数量\n苹果 | 3'], ['看[官网](https://a.com/b)', '看官网（https://a.com/b）'], ['[https://a.com](https://a.com)', 'https://a.com'],
      ['运行：\n```bash\n# 注释\necho **x**\n```\n好了', '运行：\n# 注释\necho **x**\n好了'], ['2**3**4 和 a * b * c，#1 楼，C:\\a_b_c', '2**3**4 和 a * b * c，#1 楼，C:\\a_b_c'], ['第一段\n\n第二段 [@] 好', '第一段\n\n第二段 [@] 好'], ['---\n完', '---\n完'],
    ];
    for (const [from, to] of cases) assert.equal(plainText(from), to); console.log(`✔ ${cases.length} 种写法都对`);
  },
  async direct() {
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [GROUP], workDir: work, memory: { on: false, dir: '' } })).status, 200); await nextIn('filehelper', '设置', /设置已更新/);
    msg('使用说明'); await nextIn('filehelper', '管理员的使用说明', /【使用说明】[^]*操作微信/); msg('说明 5'); await nextIn('filehelper', '先问再做时的说明', /【设置、模型和技能】[^]*会先问你/);
    alt('使用说明'); await nextIn('alt', '小号的使用说明', /【使用说明】(?![^]*操作微信)[^]*3\. 在群里用/); alt('说明 3'); await nextIn('alt', '小号看一节', /以 # 开头，或@大号/);
    msg('用 Bash 运行 echo a > 1.txt。只运行这一条，不用检查，做完只回复：做好了'); await nextIn('filehelper', '没开直接执行时先问', /^需要你同意/); msg('同意'); await nextIn('filehelper', '做完', /^【AI】/);
    assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [GROUP], workDir: work, memory: { on: false, dir: '' }, adminDirect: true })).status, 200); await nextIn('filehelper', '打开直接执行', /会话模式：Bypass/);
    msg('用 Bash 运行 echo b > 2.txt，再用 Write 建 3.txt 内容是 c，都做完只回复：做好了'); await nextIn('filehelper', '直接做完，中间不问', /^【AI】.*做好了/);
    assert(fs.existsSync(path.join(work, '2.txt')) && fs.existsSync(path.join(work, '3.txt')));
    alt('用 Bash 运行 echo d > 4.txt'); await nextIn('alt', '小号还是要同意', /^需要你同意/); assert(!fs.existsSync(path.join(work, '4.txt')));
    alt('停止'); await nextIn('alt', '停止', /已停止/);
    msg('会话模式改成每次都问'); await nextIn('filehelper', '一句话改回来', /会话模式：每次都问/);
    await nextIn('filehelper', '答复', /^【AI】/); assert.equal((await (await ui('/api/data')).json()).mode, 'ask');
  },
  // node test/run.js view：只开着界面给人看，不跑测试
  async view() {
    console.log(`http://127.0.0.1:${uiPort}/`);
    if (process.env.VIEW_STOP) await until('预览结束', () => fs.existsSync(process.env.VIEW_STOP), 480);
    else await new Promise(() => {});
  },
  async chat() {
    msg('你好', { chat: 'friend', sender: 'friend', from_self: false }); msg('你好', { chat: 'friend' }); msg('你好', { chat: 'g@chatroom' });
    msg('你好', { from_self: false }); msg('', { kind: 'other', msg_id: '9' });
    msg('[表情]', { kind: 'emoji', chat: 'friend', sender: 'friend', from_self: false }); msg('[表情]', { kind: 'emoji', chat: 'g@chatroom' }); msg('[表情]', { kind: 'emoji', local_id: 0 });
    await sleep(4000);
    assert.equal(sent.length, 0); console.log('✔ 好友、群聊、自己发给别人的消息和系统消息都不理，表情也一样');
    msg('[语音]', { kind: 'voice', msg_id: '11' }); await next('发语音有提示', /^听不了语音.*转文字/);
    msg('这次聊天临时用的暗号是“蓝鲸42”，不用存，只回复：记住了'); await next('聊天', /记住/);
    msg('暗号是什么？只回复暗号'); await next('记得上下文', /蓝鲸42/);
    msg('新对话'); await next('新对话', /已开始新对话/);
    msg('暗号是什么？不知道就只回复：不知道'); await next('上下文已清空', /不知道/);
  },
  async write() {
    fs.rmSync(OUT, { force: true });
    const ask = '用 Write 工具在当前文件夹新建 bot-test.txt，内容是 ok。如果被拒绝就回复“没写成”，写好就回复“写好了”。';
    msg(ask); await next('写文件前先问', /写文件/);
    assert(!fs.existsSync(OUT)); msg('好的'); await next('审批时发别的', /要做就回复“同意”/);
    msg('拒绝'); await next('拒绝', /没写成/);
    assert(!fs.existsSync(OUT)); console.log('✔ 拒绝后文件确实没有');
    msg(ask); await next('再问一次', /写文件/); msg('同意'); await next('同意', /写好了/);
    assert.equal(fs.readFileSync(OUT, 'utf8').trim(), 'ok'); console.log('✔ 同意后文件确实写了');
    fs.rmSync(OUT, { force: true });
  },
  async command() {
    msg('用 Read 工具读 C:\\Windows\\win.ini。读到就回复“读到了”，没权限就回复“读不了”。'); await next('管理员能读任何位置，不用审批', /读到了/);
    msg('用 Bash 运行 echo hi-from-bash，把输出告诉我'); await next('命令先问', /命令原文：\necho hi-from-bash/); msg('同意'); await next('命令结果', /hi-from-bash/);
    valid = 'expired'; sock.destroy();
    await until('重连', () => logs.filter(l => l === '已连接，等待消息').length === 2);
    console.log('✔ 断线且登录过期后自动恢复');
    msg('用 Bash 运行 sleep 60'); await next('长任务先问', /命令原文/); msg('同意'); await sleep(3000);
    msg('停止'); await next('运行中停止', /已停止/);
  },
  async notify() { // 本机通知，不用 AI。用假的用户文件夹，不碰真的通知文件夹
    const dir = path.join(dataDir, '.claude', 'wechat-notify'), put = (name, text) => fs.writeFileSync(path.join(dir, name), text), left = () => fs.readdirSync(dir).sort();
    const n = (what, re) => nextIn('filehelper', what, re);
    put('a.txt', '\ufeff审核通过了\n第二行'); await n('放文件就发', /^【通知】审核通过了\n第二行$/); await until('发完删掉', () => !left().length); console.log('✔ 发完文件删掉了');
    put('b.md', '不该发'); put('空.txt', ' \n'); await until('空文件删掉', () => !left().includes('空.txt')); await sleep(6000); assert.deepEqual(left(), ['b.md']); assert.equal(sent.length, 1); console.log('✔ 空的和不是 .txt 的不发');
    put('长.txt', '字'.repeat(4000)); await n('长的分条', /^【通知】字{1496}$/); await n('第二条', /^字{1500}$/); await n('多的截掉', /^字{4}$/);
    const more = async () => (await ui('/api/more')).json(), post = async (p, body) => { const r = await ui(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return r.ok ? 'ok' : (await r.json()).error; };
    failText = true; put('c-20260131.txt', '发不出去'); let bad; await until('记下没发成', () => { more().then(m => bad = m.notices.find(x => x.state === 'failed')); return bad; }); failText = false; assert.deepEqual([bad.from, bad.text, bad.chat], ['c', '【通知】发不出去', '文件传输助手']); await sleep(6000); assert.equal(sent.length, 4); assert.deepEqual(left(), ['b.md']); console.log('✔ 没发成的记着，不会自己重发');
    assert.equal(await post('/api/resend', { id: bad.id }), 'ok'); await n('在设置里重发', /^【通知】发不出去$/); assert.match(await post('/api/resend', { id: bad.id }), /不用重发/);
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    const set = o => save({ acc: 'boss', alts: ['alt'], groups: [], workDir: work, memory: { on: false, dir: '' }, ...o });
    assert.equal((await set({})).status, 200); await n('选好小号', /^设置已更新/);
    put('盯盘-1@alt.txt', '到价了'); await nextIn('alt', '以前写了发给小号的，照旧', /^【通知】到价了$/);
    const programs = async () => (await more()).programs, one = name => programs().then(l => l.find(p => p.name === name)); assert.deepEqual(await one('盯盘'), { name: '盯盘', to: ['alt'], pass: true }); assert.deepEqual(await one('c'), { name: 'c', to: ['filehelper'], pass: false }); assert.equal((await programs()).at(-1).name, '其他程序'); console.log('✔ 按程序分开记');
    put('新的@f1.txt', '陌生人'); await n('写了别人也发给主人', /^【通知】陌生人$/); assert(!sent.some(m => m.chat === 'f1'));
    const to = async (name, ids, o) => (await programs()).map(p => p.name === name ? { ...p, to: ids, ...o } : p);
    assert.match((await (await set({ programs: await to('c', ['f1']) })).json()).error, /要先选成小号/); assert.match((await (await set({ programs: [...await programs(), { name: '备份12', to: [], pass: false }, { name: '备份', to: [], pass: false }] })).json()).error, /重复了/); console.log('✔ 不是小号不能收，名字不能重复');
    assert.equal((await set({ programs: [{ name: '下载', label: '夜里下载', to: ['alt'], pass: false }, ...(await programs()).filter(p => p.name !== '新的').map(p => p.name === '其他程序' ? { ...p, to: ['alt'] } : p)] })).status, 200); await n('自己加、改名、定新程序发给谁', /夜里下载 发送至我的小号；[^\n]*其他程序 发送至我的小号/); assert(!await one('新的')); put('下载-1.txt', '下好了'); await nextIn('alt', '自己加的照设的发', /^【通知】下好了$/); put('没见过.txt', '第一次'); await nextIn('alt', '新程序照默认的发', /^【通知】第一次$/); assert.deepEqual(await one('没见过'), { name: '没见过', to: ['alt'], pass: false }); assert.equal((await more()).notices.find(x => x.text === '【通知】下好了').from, '夜里下载');
    assert.equal((await set({ programs: await to('c', ['alt', 'filehelper']) })).status, 200); await n('改谁收', /外部程序通知：[^\n]*c 发送至我的小号、文件传输助手/); put('c-2.txt', '两边都收'); await n('主人收到', /^【通知】两边都收$/); await nextIn('alt', '小号也收到', /^【通知】两边都收$/);
    assert.equal((await set({ programs: await to('c', []) })).status, 200); await n('谁都不收', /c 不发送/); put('c-3.txt', '没人要'); await until('记着没人收', () => { more().then(m => bad = m.notices.find(x => x.state === 'off')); return bad?.state === 'off'; }); assert.equal(sent.filter(m => /没人要/.test(m.text)).length, 0); console.log('✔ 谁都没选就只记下');
    // 免打扰：主人刚在哪个聊天说过话，那里就算醒着
    const hm = min => new Date(Date.now() + min * 60000).toLocaleTimeString('sv').slice(0, 5), quietOn = on => ({ quiet: { on, from: hm(-60), to: hm(60), pass: ['done'] } });
    assert.equal((await set({ ...quietOn(true), programs: (await to('盯盘', ['alt'], { pass: false })).map(p => p.name === 'c' ? { ...p, to: ['alt'], pass: true } : p) })).status, 200); await sleep(3000); assert(!sent.slice(-1).some(m => /免打扰时段：/.test(m.text))); console.log('✔ 免打扰时设置通知也攒着');
    put('盯盘-2.txt', '半夜一'); put('盯盘-3.txt', '半夜二'); put('c-4.txt', '要紧的'); await nextIn('alt', '勾了照发的照发', /^【通知】要紧的$/); await sleep(6000); assert(!sent.some(m => /半夜/.test(m.text))); assert.equal((await more()).notices.filter(x => x.state === 'held').length, 3);
    assert.equal((await set(quietOn(false))).status, 200); await nextIn('alt', '过了时间合成一条', /^【免打扰时攒下的】\n\d\d:\d\d　【通知】半夜一\n\n\d\d:\d\d　【通知】半夜二$/); await until('主人那边也补上', () => sent.some(m => m.chat === 'filehelper' && /^【免打扰时攒下的】\n[^]*免打扰时段：\d\d:\d\d 至/.test(m.text)));
    assert.equal((await set({ alts: ['alt2'] })).status, 200); assert.deepEqual((await one('c')).to, ['filehelper']); await until('改完说一声', () => /^设置已更新/.test(sent.at(-1).text)); console.log('✔ 不当小号了，改发给主人');
  },
  async v2() { // 2.0.0 里不用 AI 的部分：说明、设置、大号指令、私聊全开、关键词提醒、单独选模型
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    const src = fs.readFileSync(path.join(__dirname, '../src/bot.js'), 'utf8'), pieces = eval(`const CHUNK = 1500; (${src.match(/function pieces[^]*?\n}\r?\n/)[0]})`);
    const para = '这是一句话。'.repeat(150), long = pieces([para, para, para].join('\n\n'));
    assert.deepEqual(long, [para, para, para]); assert.deepEqual([pieces(''), pieces('短'), pieces('字'.repeat(3100)).map(s => s.length)], [[], ['短'], [1500, 1500, 100]]); assert(pieces('这是一句话。'.repeat(400)).every(s => s.endsWith('。') && s.length <= 1500)); console.log('✔ 长回答在段落和句号处断开');
    const n = (what, re) => nextIn('filehelper', what, re);
    const me = (text, o) => msg(text, { chat: 'f1', msg_id: 'x', ...o }), set = o => save({ acc: 'boss', alts: ['alt'], groups: [GROUP], workDir: work, memory: { on: false, dir: '' }, ...o });

    msg('说明'); await n('说明先发一页短的', /^【使用说明】(?=[^]*6\. 电脑上的项目和对话)[^]{0,400}$/); msg('说明 4'); await n('没打开时告诉怎么开', /私聊全开/); msg('说明 9'); await n('没有的节', /^没有第 9 节/);
    assert.match((await (await set({ limits: { alt: -1, group: 0 } })).json()).error, /0 到 10000/); assert.match((await (await set({ anywhere: { private: true, groups: false, prefix: '' } })).json()).error, /请先设置大号唤醒词/);
    assert.equal((await set({ anywhere: { private: true, groups: false, prefix: '#' }, alerts: ['开会', ' 开会 ', ''], limits: { alt: 1, group: 0 }, chatAi: [{ wxid: 'alt', engine: 'claude', model: 'sonnet', effort: 'low' }, { wxid: 'nobody', engine: 'claude', model: 'sonnet', effort: '' }] })).status, 200);
    await n('通知只列改了的', /^设置已更新\n会话专属模型：我的小号用 Claude · Sonnet [\d.]+ · 强度低\n小号：我的小号\n群：测试群\n每日回答上限：每个小号 1 次，每个群不限\n大号跨会话指令：所有私聊，以 # 开头\n关键词提醒：开会\n[^]*换了会话文件夹[^]*发“设置”看全部。$/);
    assert.deepEqual(saved().chatAi, [{ wxid: 'alt', engine: 'claude', model: 'sonnet', effort: 'low' }]); console.log('✔ 不在名单里的聊天不留单独设置');

    stranger('明天开会吗', { chat: GROUP, sender_nick: '路人李' }); stranger('我也问开会', { chat: GROUP, sender_nick: '路人李' }); stranger('开会', { chat: 'g2@chatroom' }); alt('开会', { chat: GROUP }); stranger('开会', { chat: 'li' });
    await n('关键词提醒，攒着一起发', /^【关键词提醒】\n“开会”　测试群\n路人李：明天开会吗\n\n“开会”　测试群\n路人李：我也问开会$/); assert.equal(calls.length, 0);
    stranger('开会安排.docx', { chat: GROUP, sender_nick: '路人李', kind: 'file', msg_id: 'w1' }); await n('文件名里有也提醒', /^【关键词提醒】\n“开会”　测试群\n路人李：[^\n]*开会安排\.docx/); await until('原消息转来', () => calls.some(c => c.do === 'POST /messages/forward' && c.chat === 'filehelper' && c.msg_ids === 'w1')); console.log('✔ 原消息也转来了');
    await quiet('好友发暗号、大号在群里发、不带暗号都不触发', () => { stranger('#你好', { chat: 'f1', sender: 'f1' }); me('#你好', { chat: 'g2@chatroom' }); me('晚上吃什么'); });

    me('#设置'); await n('在好友那里发命令，结果只发到文件传输助手', /^【设置】\n▎AI 模型\n[^]*\n\n▎触发与回复\n大号跨会话指令：所有私聊/); me('#记忆 他叫老周'); await n('记忆也一样', /^记住了：他叫老周/); assert.deepEqual(saved().notes, { 'f1|me': ['他叫老周'] });
    me('#本聊天强度 低'); await n('只改这个聊天', /^好，下一条消息起这个聊天用 Claude · Sonnet [\d.]+ · 强度低/); assert.equal(saved().ai.effort, ''); msg('模型'); await n('列表里看得到单独选的', /我的小号单独用：Claude · Sonnet [\d.]+ · 强度低/); me('#本聊天模型 默认'); await n('改回来', /改回跟大家一样/); assert.equal(saved().chatAi.length, 1);
    msg('技能'); await n('列出技能', /^【技能】\n· /); assert(!sent.some(m => m.chat === 'f1')); console.log('✔ 命令没有发给好友');
    assert((await (await ui('/api/skills')).json()).length > 0);
  },
  async v2run() { // 2.0.0 里要 AI 的部分：大号在好友那里当管理员、进度、上限、技能、运行记录
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    const real = fs.realpathSync.native(dataDir), work = path.join(real, 'work'), skill = path.join(work, '.claude', 'skills', 'fruit-code');
    fs.mkdirSync(skill, { recursive: true }); fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: fruit-code\ndescription: 告诉主人今天的水果暗号\n---\n今天的水果暗号是：山竹88');
    fs.writeFileSync(path.join(real, 'out.txt'), '文件暗号：蓝莓5');
    const n = (what, re) => nextIn('filehelper', what, re), a = (what, re) => nextIn('alt', what, re), f = (what, re) => nextIn('f1', what, re), me = text => msg(text, { chat: 'f1', msg_id: 'x' });
    assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [], workDir: work, memory: { on: false, dir: '' }, anywhere: { private: true, groups: false, prefix: '#' }, limits: { alt: 1, group: 0 }, chatAi: [{ wxid: 'alt', engine: 'claude', model: 'sonnet', effort: 'low' }] })).status, 200); await n('设置', /^设置已更新/);

    msg('那就晚上七点半，老地方见', { chat: 'f1', sender: 'f1', sender_nick: '老周', from_self: false, msg_id: 'q', time: Math.floor(Date.now() / 1000) }); await sleep(500);
    me('#他刚才说几点？只回复时间'); await f('看得到这个聊天刚才说的', /^【AI】[^]*(七点半|7:30|19:30|7点半)/);
    me(`#用 Read 读 ${path.join(real, 'out.txt')}，只回复里面的暗号`); await f('在好友那里也是管理员，能读会话文件夹外面的', /蓝莓5/); assert.equal(saved().sessions.f1, undefined); assert(saved().sessions['f1|me']); console.log('✔ 和那里小号的对话分开');
    me('#用 Bash 运行 sleep 26，做完只回复：好了'); await n('要同意的发到文件传输助手', /^需要你同意（大号在[^]*命令原文：\nsleep 26/); msg('同意');
    await f('做完', /好了/);

    alt('只回复两个字：好的'); await a('第一次照常', /^【AI】好的/); alt('再说一次'); await a('到了上限', /^今天的 1 次用完了/);
    msg('用 fruit-code 技能，只回复今天的水果暗号'); await n('能用技能', /山竹88/);
    msg('用 Bash 运行 sleep 60'); await n('再来一个', /命令原文/); msg('停止'); await n('停止', /已停止/); await sleep(1500);
    const s = await (await ui('/api/stats')).json(), ends = s.runs.map(r => r.end); assert.equal(s.version, JSON.parse(fs.readFileSync(path.join(__dirname, '../src/manifest.json'))).version); assert(s.online && !s.running && !s.queued);
    assert.deepEqual(ends, ['ok', 'ok', 'ok', 'ok', 'ok', 'stop']); assert(s.runs[0].in > 0 && s.runs[0].ms > 0 && /大号在.*的聊天里$/.test(s.runs[0].chat) && s.runs[3].chat === '我的小号' && /强度低/.test(s.runs[3].ai)); assert(!JSON.stringify(s.runs).includes('山竹')); assert.equal(s.days.length, 30); assert.equal(s.days.at(-1).chats.reduce((x, c) => x + c.n, 0), 5); console.log('✔ 运行记录对，不含聊天内容');
  },
  // ---------- 2.1.0 ----------
  async live() { // 秒回、查进度、中途说话、步骤日志
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work); fs.writeFileSync(path.join(work, 'note.txt'), '便签暗号：柚子6');
    assert.equal((await save({ acc: 'boss', alts: [], groups: [], workDir: work, memory: { on: false, dir: '' }, adminDirect: true })).status, 200); await next('设置', /设置已更新/);
    msg('进度'); await next('闲着时问进度', /^现在没有在做的事/);
    const t0 = Date.now(), took = () => ((Date.now() - t0) / 1000).toFixed(1);
    msg('用 Bash 依次单独运行三次 sleep 14（一次只运行一个，前台运行，不要合并），全部跑完后告诉我一共跑了几次');
    const plan = await next('先发计划', /^[^\n]+\n[^]*(🔵|⚪) [^]*\n\n随时发“进度”看做到哪了。$/); assert(Date.now() - t0 < 26000, `用了 ${took()} 秒`); console.log(`${plan}\n  用了 ${took()} 秒`);
    await until('开始第一步', () => logs.length && fs.existsSync(path.join(dataDir, '步骤日志')) && /sleep 14/.test(fs.readFileSync(path.join(dataDir, '步骤日志', fs.readdirSync(path.join(dataDir, '步骤日志'))[0]), 'utf8').split('\n').slice(1).join('')));
    const t1 = Date.now(); msg('到哪了？'); const p = await next('问进度马上答', /（\d+ 秒(，做完 \d\/\d)?）\n[^]*🔵/); assert(Date.now() - t1 < 2500); assert(/(现在：|🔵 正在)[^\n]*[\u4e00-\u9fff]{2}/.test(p), p); console.log(p);
    const t2 = Date.now(); msg('一加一等于几'); await next('随口问的当场回答', /^【AI】[^]*(2|二|两)/); console.log(`  用了 ${((Date.now() - t2) / 1000).toFixed(1)} 秒`);
    msg('改一下，只跑两次就够了，最后的回答末尾加一个“喵”字'); await next('提要求就调整，照说的内容回', FRESH);
    msg('还有另外一件事：读一下 note.txt，告诉我里面的暗号'); await next('不相干的同时做', FRESH);
    await next('不用等手头的', /^【后台：[^]*【AI】[^]*柚子6/); await next('调整生效', /^【AI】[^]*喵/);
    const { runs } = await (await ui('/api/stats')).json(), log = await (await ui(`/api/log?id=${runs[1].id}`)).json(), all = log.map(l => l.say).join('\n');
    assert.equal(log.filter(l => l.raw === 'sleep 14').length, 2, '应该只跑两次'); assert.match(all, /^收到：用 Bash[^]*中途收到：一加一等于几（当场回答）[^]*中途收到：改一下[^]*（交给它看）[^]*（另一件事）[^]*做完了，回答：/); console.log('✔ 步骤日志完整');
    assert(!sent.some(m => /收到，开始做/.test(m.text))); for (const re of [/^【文件传输助手】收到：用 Bash/, /^【文件传输助手】中途收到/, /^【文件传输助手】做完了，回答：/]) assert(logs.some(l => re.test(l)), `扶摇日志里没有 ${re}`); assert(!logs.some(l => /sleep 14（?$/.test(l) && !/收到/.test(l))); console.log(`✔ 扶摇日志里也有每一步 → ${logs.slice(1, 6).join(' ｜ ')}`);
    assert.deepEqual(await (await ui('/api/log?id=../state')).json(), []);
  },
  async report() { // 做得久时自己报进度，群里不说具体的
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [GROUP], workDir: work, memory: { on: false, dir: '' }, admins: [] })).status, 200); await nextIn('filehelper', '设置', /设置已更新/);
    fs.writeFileSync(path.join(work, '工资表.txt'), '一共 3 人');
    altInGroup('#按先后做三步：先用 Read 读 工资表.txt 看有几个人，再用 Bash 运行 sleep 40，再用 Bash 运行 sleep 41（都前台运行，一次一个），做完只回复：好了');
    const yes = setInterval(() => { if (sent.filter(m => /^需要你同意/.test(m.text)).length > (yes.n || 0)) { yes.n = (yes.n || 0) + 1; alt('同意'); } }, 300);
    const inGroup = () => sent.filter(m => m.chat === GROUP && !/^【AI】/.test(m.text)).map(m => m.text);
    const plan = await until('群里先发计划', () => inGroup()[0], 30); assert.match(plan, /^(?![^\n]*做完 \d)[^\n]+\n\n((✅|🔵|⚪) [^\n]+\n){2,8}\n随时发“# 进度”看做到哪了。$/); assert(!/工资表\.txt/.test(plan), plan); console.log(`✔ 群里先发计划\n${plan}`);
    const p = await until('自己报进度', () => inGroup()[1], 100); assert.match(p, /^[^\n]+（\d 分钟，做完 [1-7]\/\d）\n\n✅ [^\n]+\n[^]*(🔵|⚪) /); assert(!/工资表\.txt|现在：/.test(p), p); console.log(`✔ 过一会儿自己报进度\n${p}`);
    altInGroup('#进度'); await until('群里随时能查', () => inGroup().length > 2 && /，做完 \d\/\d）\n/.test(inGroup().at(-1))); console.log('✔ 群里发“# 进度”马上回');
    await until('做完', () => sent.find(m => m.chat === GROUP && /^【AI】[^]*好了/.test(m.text)), 60); clearInterval(yes);
    assert(inGroup().length <= 4, inGroup().join('\n---\n')); console.log('✔ 没有刷屏');
  },
  async repeat() { // 隔几分钟发一次，启动前放了四个，见下面
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'))), n = (what, re) => nextIn('filehelper', what, re), to = id => sent.filter(m => m.chat === id);
    const from = (id, text, o) => msg(text, { chat: id, sender: id, from_self: false, ...o });
    await n('错过太久的不发给对方，说一声', /^给“陈师傅装修”的定时消息这次没发[^]*已经停了/); assert.equal(to('f3').length, 0);
    await n('发满就停', /^给“林小满”发满 10 次了/); assert.deepEqual(to('f0').map(m => m.text), ['在吗']);
    await until('照原话发', () => to('f1').length && to('f4').length); assert.equal(to('f1')[0].text, '红包还没领哦');
    from('f1', '  周经理领取了你的红包', { kind: 'system', type: 10000, sender_nick: '对方正在输入...' }); await n('领了就停', /^“周经理”领了红包，已经停了，一共发了 4 次。$/);
    from('f4', '在忙，等会儿'); await n('回话也停，把话转过来', /^“表姐”回了：在忙，等会儿\n定时发的先停了，一共发了 1 次/);
    assert.deepEqual(saved().jobs, []); assert(!fs.existsSync(path.join(dataDir, 'usage.json'))); console.log('✔ 全程没用 AI');
    const { runs } = await (await ui('/api/stats')).json(); assert(runs.length >= 3 && runs.every(r => r.ai === '不用 AI')); assert.match(JSON.stringify(await (await ui(`/api/log?id=${runs[0].id}`)).json()), /发给/);
    assert.equal((await save({ acc: 'boss', alts: [], groups: [], adminDirect: true })).status, 200); await n('设置', /设置已更新/);
    const before = sent.length; msg('每 5 分钟催一下表姐领红包，她领了就停');
    await n('只确认一次', /^定好了：每 5 分钟　给“表姐”发：[^]*红包[^]*\n\d\d:\d\d 开始，最多 10 次，对方领了红包或回话就停。不耗额度。\n不要了就发“取消定时 1”。$/);
    const { jobs } = saved(); assert.equal(jobs.length, 1); assert.deepEqual([jobs[0].to, jobs[0].every, jobs[0].times, jobs[0].remind], ['f4', 5, 10, true]);
    await sleep(6000); assert(sent.slice(before).filter(m => !isProgress(m.text)).length <= 2, JSON.stringify(sent.slice(before))); console.log('✔ 没有刷屏');
    msg('取消定时 1'); await until('取消', () => sent.find(m => /^取消了：每 5 分钟/.test(m.text)));
  },
  async api() { // 自定义模型：假的服务商，不花钱
    const KEY = 'sk-test-secret-123', seen = [];
    const maker = http.createServer(async (req, res) => {
      const parts = []; for await (const c of req) parts.push(c);
      if (req.headers.authorization !== `Bearer ${KEY}`) return res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"type":"error","error":{"type":"authentication_error","message":"bad key"}}');
      if (!req.url.startsWith('/anthropic/v1/messages') || req.url.includes('count_tokens')) return res.writeHead(404).end('{}');
      const body = JSON.parse(Buffer.concat(parts)); seen.push([body.model, body.output_config?.effort].join());
      const head = { id: 'm1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } }, text = `我是 ${body.model}`;
      if (!body.stream) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...head, content: [{ type: 'text', text }], stop_reason: 'end_turn' }));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const e of [{ type: 'message_start', message: head }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }, { type: 'message_stop' }]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
    await new Promise(r => maker.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${maker.address().port}/anthropic`, put = async o => { const r = await ui('/api/api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) }); return r.ok ? 'ok' : (await r.json()).error; };
    const one = { name: 'FakeAI', url: `${url}/v1/messages`, key: KEY, models: ['fake-big', 'fake-small'] }, data = async () => (await ui('/api/data')).json(), file = () => fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8');
    assert.match(await put({ ...one, url: 'http://a.com' }), /https/); assert.match(await put({ ...one, format: 'x' }), /没有这种接口格式/); assert.match(await put({ ...one, key: '' }), /还没填密钥/); assert.match(await put({ ...one, models: [] }), /还没选模型/); console.log('✔ 填错了会说清楚');
    assert.match(await put({ ...one, key: 'sk-wrong' }), /^没保存，试用没成功：密钥不对/); assert.deepEqual((await data()).apis, []); console.log('✔ 密钥不对就不保存');
    assert.equal(await put(one), 'ok'); const [a] = (await data()).apis; assert.deepEqual([a.name, a.url, a.models, a.key], ['FakeAI', url, one.models, undefined]); assert(!file().includes(KEY) && JSON.parse(file()).apis[0].key.length > 100); console.log('✔ 密钥加密存着，界面读不回来');
    assert.match(await put({ ...one, id: a.id, url: 'https://b.com', key: '' }), /密钥也要重新填/);
    msg('模型'); await next('列表里有', /【FakeAI】\n按用量付费[^]*\d+\. fake-big\n\d+\. fake-small/);
    msg('模型 fake-small'); await next('在微信里换', /^好，下一条消息起用 FakeAI · fake-small · 默认强度。不同 AI/); msg('你是谁'); await next('用它回答', /^【AI】我是 fake-small/);
    msg('再说一次'); await next('能接着聊', /^【AI】我是 fake-small/); assert(Object.keys(JSON.parse(file()).sessions).includes(`${a.id}:filehelper`));
    msg('强度 低'); await next('别家的也能调强度', /^好，下一条消息起用 FakeAI · fake-small · 强度低/); assert.equal(seen.at(-1), 'fake-small,low'); msg('回一句'); await next('还是它', /^【AI】我是 fake-small/); assert(seen.includes('fake-small,low')); console.log('✔ 强度真的带过去了');
    assert.equal(await put({ ...one, id: a.id, key: '', models: ['fake-big'] }), 'ok'); assert.equal(JSON.parse(file()).ai.model, 'fake-big'); console.log('✔ 不重填密钥也能改，去掉的模型自动换');
    assert.equal(await put({ ...one, id: a.id, format: 'auto', key: '', models: ['fake-big'] }), 'ok'); assert.deepEqual([JSON.parse(file()).apis[0].format, JSON.parse(file()).apis[0].auto], ['anthropic', true]); console.log('✔ 自动认出 Claude 格式');
    assert(!logs.join().includes(KEY) && !fs.readdirSync(path.join(dataDir, '步骤日志')).some(f => fs.readFileSync(path.join(dataDir, '步骤日志', f), 'utf8').includes(KEY))); console.log('✔ 日志里没有密钥');
    assert.equal(await put({ remove: a.id }), 'ok'); assert.deepEqual([JSON.parse(file()).ai.engine, JSON.parse(file()).apis, JSON.parse(file()).sessions], ['claude', [], {}]); console.log('✔ 删掉后换回 Claude');
    maker.close();
  },
  async formats() { // 三种要转换的格式：假的服务商先要它读一个文件，看到内容才回答，不花钱
    const KEY = 'sk-test-secret-456', asks = [], secret = path.join(dataDir, 'secret.txt'); fs.writeFileSync(secret, '芝麻开门');
    const maker = http.createServer(async (req, res) => {
      const parts = []; for await (const c of req) parts.push(c);
      const json = (status, o) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
      const [, kind] = req.url.match(/^\/(openai|responses|gemini)\//) || [];
      if ((kind === 'gemini' ? req.headers['x-goog-api-key'] : req.headers.authorization?.slice(7)) !== KEY) return json(401, { error: { message: 'bad key' } });
      if (req.method === 'GET') return json(200, kind === 'gemini' ? { models: [{ name: 'models/big', supportedGenerationMethods: ['generateContent'] }, { name: 'models/embed', supportedGenerationMethods: ['embedContent'] }] } : { data: [{ id: 'big' }, { id: '[满血]small' }] });
      if (!{ openai: /^\/openai\/v1\/chat\/completions$/, responses: /^\/responses\/v1\/responses$/, gemini: /^\/gemini\/v1beta\/models\/big:streamGenerateContent/ }[kind]?.test(req.url)) return json(404, { error: { message: 'no such path' } });
      const body = JSON.parse(Buffer.concat(parts)), raw = JSON.stringify(body); asks.push({ kind, url: req.url, body });
      if (raw.includes('busy-now')) return json(400, { error: { message: 'no such thing' } });
      const last = JSON.stringify((body.messages || body.input || body.contents).at(-1)), read = last.includes('读暗号'), text = raw.includes('芝麻开门') ? '暗号是芝麻开门' : '好', args = JSON.stringify({ file_path: secret });
      const events = kind === 'openai' ? [{ choices: [{ delta: { reasoning_content: '想一想' } }] }, ...(read ? [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'Read', arguments: args.slice(0, 9) } }] } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(9) } }] }, finish_reason: 'tool_calls' }] }] : [{ choices: [{ delta: { content: text.slice(0, 1) } }] }, { choices: [{ delta: { content: text.slice(1) }, finish_reason: 'stop' }] }]), { choices: [], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 40 } } }]
        : kind === 'responses' ? [{ type: 'response.output_item.done', item: read ? { type: 'function_call', call_id: 'c1', name: 'Read', arguments: args } : { type: 'message', content: [{ type: 'output_text', text }] } }, { type: 'response.completed', response: { status: 'completed', error: null, usage: { input_tokens: 100, output_tokens: 7, input_tokens_details: { cached_tokens: 40 } } } }]
        : [{ candidates: [{ content: { parts: [{ text: '想一想', thought: true }, read ? { functionCall: { name: 'Read', args: { file_path: secret } }, thoughtSignature: 'SIGN' } : { text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 5, thoughtsTokenCount: 2 } }];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }); for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`); res.end('data: [DONE]\n\n');
    });
    await new Promise(r => maker.listen(0, '127.0.0.1', r));
    const post = async (where, o) => { const r = await ui(where, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) }), j = await r.json(); return r.ok ? j : j.error; };
    const base = `http://127.0.0.1:${maker.address().port}`, saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'))); let id;
    for (const [format, url, list] of [['openai', '/openai/v1/chat/completions', ['[满血]small', 'big']], ['responses', '/responses/v1', ['[满血]small', 'big']], ['gemini', '/gemini', ['big']]]) {
      const one = { id, name: '假的', format, url: base + url, key: KEY };
      assert.match(await post('/api/api-models', { ...one, key: 'sk-wrong' }), /密钥不对/); assert.deepEqual(await post('/api/api-models', one), list); console.log(`✔ ${format} 能读出模型列表`);
      assert.match(await post('/api/api', { ...one, key: 'sk-wrong', models: list }), /^没保存，试用没成功：密钥不对/);
      id = (await post('/api/api', { ...one, models: list })).id; assert(id); assert.deepEqual(await post('/api/api-models', { ...one, id, key: '' }), list); assert.equal(saved().apis.length, 1);
      if (format === 'openai') { msg('模型 [满血]small'); await next('名字带中文的也能换', /^好，下一条消息起用 假的 · \[满血\]small/); msg('强度 低'); await next('调强度', /强度低/); }
      const from = asks.length; msg('读暗号'); await next(`${format} 会用工具`, /^【AI】暗号是芝麻开门$/); msg('再来'); await next(`${format} 接得上`, /^【AI】暗号是芝麻开门$/);
      const mine = asks.slice(from), [first, second, third] = mine.map(a => a.body), raw = JSON.stringify(second); assert(mine.every(a => a.kind === format)); assert.equal(mine.length, 3);
      assert.equal({ openai: second.reasoning_effort, responses: second.reasoning?.effort, gemini: second.generationConfig?.thinkingConfig.thinkingLevel }[format], 'low'); console.log(`✔ ${format} 带上了强度`);
      if (format === 'openai') { assert.equal(second.model, '[满血]small'); const [a, b] = second.messages.slice(-2); assert.deepEqual([a.reasoning_content, a.tool_calls[0].id, b.role, b.tool_call_id], ['想一想', 'c1', 'tool', 'c1']); assert(third.messages.filter(m => m.role === 'assistant').every(m => m.reasoning_content === '想一想'), '以前想的内容没带回去'); }
      if (format === 'responses') assert.deepEqual(second.input.slice(-2).map(i => [i.type, i.call_id]), [['function_call', 'c1'], ['function_call_output', 'c1']]);
      if (format === 'gemini') { assert.match(mine[0].url, /\/v1beta\/models\/big:streamGenerateContent\?alt=sse$/); assert.equal(second.contents.at(-2).parts.find(p => p.functionCall).thoughtSignature, 'SIGN'); assert.equal(second.contents.at(-1).parts[0].functionResponse.name, 'Read'); }
      assert(!raw.includes('anthropic-billing') && !/"WebSearch"/.test(raw) && /mcp__wechat__/.test(raw)); console.log(`✔ ${format} 请求的样子对，微信工具也在`);
      const u = JSON.parse(fs.readFileSync(path.join(dataDir, 'usage.json'))), day = Object.values(u)[0][`${id}:filehelper`]; assert(day.in > 0 && day.out > 0);
    }
    for (const kind of ['openai', 'gemini', 'responses']) { // 只给一个看不出格式的地址
      const one = { id, name: '假的', format: 'auto', url: `${base}/${kind}${kind === 'responses' ? '/v1' : ''}`, key: KEY }; assert((await post('/api/api-models', one)).includes('big')); assert.match(await post('/api/api', { ...one, key: 'sk-wrong', models: ['big'] }), /密钥不对/);
      assert.equal((await post('/api/api', { ...one, models: ['big'] })).id, id); const [a] = saved().apis; assert.deepEqual([a.format, a.auto], [kind, true]); msg('你好'); await next(`自动认出 ${kind}，能回答`, /^【AI】/);
    }
    msg('busy-now'); await next('那边报错会说出来', /^出错了：[^]*no such thing/);
    assert(!logs.join().includes(KEY)); console.log('✔ 日志里没有密钥');
    maker.close();
  },
  async desk() { // 电脑上正在做的项目：假的家目录和会话记录，不用 AI
    const home = path.join(dataDir, '.claude'), dir = path.join(home, 'projects', dataDir.replace(/[^a-zA-Z0-9]/g, '-')); fs.mkdirSync(path.join(home, 'sessions'), { recursive: true }); fs.mkdirSync(dir, { recursive: true });
    const open = (id, name, status, entrypoint = 'claude-desktop', pid = process.pid) => fs.writeFileSync(path.join(home, 'sessions', `${id}.json`), JSON.stringify({ pid, sessionId: id, name, status, entrypoint, startedAt: Date.now() }));
    const ago = m => new Date(Date.now() - m * 60000).toISOString(), user = (text, m) => ({ type: 'user', cwd: dataDir, origin: { kind: 'human' }, timestamp: ago(m), message: { content: [{ type: 'text', text }] } }), use = (name, input, id = name) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, id, input }] } });
    const write = (id, title, lines) => fs.writeFileSync(path.join(dir, `${id}.jsonl`), [...lines, { type: 'custom-title', customTitle: title }].map(o => JSON.stringify(o)).join('\n'));
    msg('项目'); await next('没有开着的', /^电脑上现在没有开着的 Claude 项目/);
    write('s1', '剪视频', [user('旧的要求', 90), use('Bash', { description: '不该出现' }), user('把视频剪成三段，加字幕', 12), use('mcp__ccd_turn__update_plan', { items: ['找素材', '剪三段', '加字幕'].map((content, i) => ({ content, status: i ? 'pending' : 'in_progress' })) }), use('Read', { file_path: 'D:\\a\\素材.txt' }), use('mcp__ccd_turn__update_plan', { advance: true }), use('Bash', { command: 'ffmpeg -i a.mp4', description: '剪第 1 段' }, 'b1'), { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', is_error: true, content: 'x' }] } }, use('PowerShell', { description: '剪第 2 段' }), { type: 'assistant', message: { content: [{ type: 'text', text: '第 1 段**重来**一次' }] } }]);
    write('s2', '写文章', [user('写一篇文章', 60), use('mcp__ccd_turn__wrap_up', { recap: '文章写好了，存在桌面。' })]); write('s3', '微信自己在跑的', [user('x', 1)]);
    open('s1', '剪视频', 'busy'); open('s2', '写文章', 'idle'); open('s3', '微信自己在跑的', 'busy', 'sdk-cli');
    msg('项目'); await next('列出项目，忙的在前', /^【电脑上的项目】\n1\. 剪视频（正在做，12 分钟了）\n　计划 3 步，做完 1 步，现在：剪三段\n2\. 写文章（停着，\d+ 秒前停的）\n\n发“项目 1”/);
    msg('项目 1'); await next('看细一点', /^剪视频（正在做，12 分钟了）\n你交代的：把视频剪成三段，加字幕\n\n计划 3 步，做完 1 步：\n✅ 找素材\n🔵 剪三段\n⚪ 加字幕\n\n做到这儿了（12 分钟）\n✅ 看文件 素材\.txt\n❌ 剪第 1 段\n🔵 正在剪第 2 段\n\n它最后说：第 1 段重来一次\n\n发“切换 1”/);
    msg('项目 2'); await next('做完的看总结', /^写文章（停着[^]*它最后说：文章写好了，存在桌面。/); msg('项目 9'); await next('没有的编号', /^没有这个编号/);
    msg('进度'); await next('没在做事时提一句电脑上的', /^现在没有在做的事。\n电脑上正在做 1 个项目/);
    const app = () => { const c = spawn(path.join(fakeBin, 'claude.exe'), [], { stdio: ['pipe', 'ignore', 'ignore'] }); c.on('exit', () => c.gone = true); return c; }, big = () => asked().filter(t => t.startsWith('大')); // 桌面版的后台进程；只看交给正主的话
    const cut = [user('把视频剪成三段，加字幕', 12), use('mcp__ccd_turn__update_plan', { items: ['找素材', '剪三段', '加字幕'].map((content, i) => ({ content, status: i ? 'pending' : 'in_progress' })) })];
    const one = app(); open('s1', '剪视频', 'busy', undefined, one.pid);
    msg('切换 剪视频'); await next('按名字切，忙着也能切，马上说进度', /^已切换到“剪视频”，电脑上还在做。有进展、要你点、做完了，我都发来。\n\n你交代的：把视频剪成三段[^]*🔵 剪三段[^]*它最后说：第 1 段重来一次\n\n现在就能说[^]*发“接手”/); assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'))).sessions.filehelper, 's1');
    msg('进度'); await next('切过去以后问进度', /^【电脑上】剪视频（正在做/);
    judged({ kind: 'chat', text: '会的，做完就告诉你' }); let t0 = Date.now(); msg('做好了会通知我吗'); await next('闲聊当场答，不用等电脑', /^【AI】会的，做完就告诉你/); assert(Date.now() - t0 < 15000); assert(asked().at(-1).includes('剪三段')); assert.equal(big().length, 0);
    judged({ kind: 'adjust', of: 1, text: '' });
    msg('再加个片头'); await next('要它做的先等着', /^电脑上还在做“剪视频”，做完我马上接着做你这句[^]*发“接手”[^]*发“停止”/); await quiet('等的时候不刷屏', () => {}); msg('进度'); await next('等着时问进度', /^正在等电脑上那边先做完[^]*🔵 剪三段/);
    msg('停止'); await next('不等了', /^已停止/);
    msg('再加个片头'); await next('再等', /^电脑上还在做“剪视频”/);
    write('s1', '剪视频', [...cut, use('AskUserQuestion', { questions: [{ question: '片头用哪种？', header: '片头', multiSelect: false, options: [{ label: '白底', description: '干净' }, { label: '黑底', description: '酷' }] }] })]);
    await next('电脑上问问题，马上发来', /^【电脑上：剪视频】\n它在等你回答：\n片头用哪种？\n1\. 白底：干净\n2\. 黑底：酷\n\n直接回我就行/);
    assert(!one.gone); t0 = Date.now(); msg('1'); await next('回了就接过来', /^【AI】接上了/); assert(Date.now() - t0 < 12000); assert(one.gone, '电脑那边没停'); assert.match(big().at(-1), /你刚才在电脑上停下来等我[^]*片头用哪种[^]*再加个片头[^]*你停下来问我以后说的[^]*1/); console.log('✔ 问题、前一句和回答都带过去了，电脑那边停了');

    const two = app(), plan = done => [user('写一篇文章', 3), use('mcp__ccd_turn__update_plan', { items: ['列提纲', '写正文'].map((content, i) => ({ content, status: i < done ? 'completed' : 'pending' })) })];
    write('s2', '写文章', plan(0)); open('s2', '写文章', 'busy', undefined, two.pid); msg('切换 写文章'); await next('换一个', /^已切换到“写文章”，电脑上还在做/);
    write('s2', '写文章', plan(1)); await until('有进展就报', () => sent.slice(next.i).find(m => /^【电脑上：写文章】\n计划 2 步，做完 1 步/.test(m.text)), 80); console.log('✔ 有进展就报'); await quiet('没动静不报', () => {});
    write('s2', '写文章', [...plan(1), use('mcp__ccd_turn__wrap_up', { recap: '文章写好了。', ask: '要发出去吗？', actions: [{ label: '发', line: '发到草稿箱' }, { label: '再改改' }] }), { type: 'assistant', message: { content: [{ type: 'text', text: '文章**写好了**，三千字。' }] } }]); open('s2', '写文章', 'idle', undefined, two.pid);
    await next('做完把结果和问题发来', /^【电脑上：写文章】\n这一轮做完了。\n\n文章写好了，三千字。\n\n它问你：要发出去吗？\n1\. 发：发到草稿箱\n2\. 再改改\n\n直接回我/); await quiet('只说一次', () => {});
    msg('1'); await next('按编号回', /^【AI】接上了/); assert.match(big().at(-1), /你上次停下时问我的[^]*1\. 发：发到草稿箱[^]*1/); assert(two.gone);

    const three = app(); write('s4', '清桌面', [user('清理桌面', 5), use('Bash', { command: 'del /q C:\\x\\*.tmp', description: '删掉临时文件' })]); open('s4', '清桌面', 'waiting', undefined, three.pid);
    msg('项目'); await next('列表里看得出在等', /清桌面（停下来在等你回答）/); msg('切换 清桌面'); await next('切过去就把要同意的发来', /^已切换到“清桌面”，它停下来在等你。[^]*它想做这一步，等你同意：\n删掉临时文件\n\n命令原文：\ndel \/q[^]*直接回我就行/);
    open('s4', '清桌面', 'busy', undefined, three.pid); msg('接手'); await next('接手', /^【AI】接上了/); assert.match(big().at(-1), /正做到一半[^]*接着做完/); assert(three.gone); msg('接手'); await next('没有可接的', /^电脑上这个项目现在停着/);

    const four = app(); write('s5', '做表格', plan(0)); open('s5', '做表格', 'busy', undefined, four.pid); msg('切换 做表格'); await next('再换', /^已切换到“做表格”/); msg('再加一列'); await next('等着', /^电脑上还在做“做表格”/); msg('接手'); await next('等着时接手', /^好，马上停下/); await next('马上接过来', /^【AI】接上了/); assert.match(big().at(-1), /正做到一半[^]*再加一列/); assert(four.gone);
    const five = app(); write('s6', '听歌', plan(0)); open('s6', '听歌', 'busy', undefined, five.pid); msg('切换 听歌'); await next('最后一个', /^已切换到“听歌”/); msg('停止'); await next('没说话时停止就是不盯了', /^好，不盯“听歌”了/); assert(!five.gone); open('s6', '听歌', 'idle', undefined, five.pid); await sleep(9000); assert.match(sent.at(-1).text, /^好，不盯/); five.kill();
  },
  async cue() { // 小号私聊要带暗号。用假的 Claude。启动前放了没有 priv 的旧设置
    await next('更新后说一声', /^更新了：小号私聊我，现在也要以“#”开头/); lastChat('filehelper');
    await quiet('不带暗号的都不理', () => { alt('在吗'); alt('停止'); alt('[语音]', { kind: 'voice' }); }); assert.equal(asked().length, 0);
    alt('# 帮我算一下'); await next('带了就回', /^【AI】接上了/); lastChat('alt'); assert.match(asked().at(-1), /^大 帮我算一下\n/);
    alt('＃你好'); await next('全角也行', /^【AI】接上了/); alt('#'); await next('只发暗号', /^在，把要说的写在“#”后面/);
    alt('[链接]', { kind: 'link', raw_xml: '<msg><appmsg><title>一篇文章</title></appmsg></msg>', msg_id: 'k1' }); await sleep(12000); assert.equal(asked().length, 2); console.log('✔ 链接先留着，不自己处理'); alt('#总结一下'); await next('跟下一句一起处理', /^【AI】接上了/); assert.match(asked().at(-1), /一篇文章[^]*总结一下/);
    alt('# 说明'); await next('说明写了要加 #', /^【使用说明】\n\n每句话前面加 # 我才会回[^]*发“# 说明 1”/); alt('# 项目'); await next('不是管理员的没有项目', /^【AI】接上了/);
    assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [], trigger: { prefix: '小助手', at: true } })).status, 200); await next('换暗号', /群聊触发：以 小助手 开头/); await quiet('旧的不算了', () => alt('# 你好')); alt('小助手 你好'); await next('新的算', /^【AI】接上了/); alt('小助手 定时'); await next('提示跟着变', /还没有定时/); alt('小助手 记忆'); await next('提示里带着新的', /发“小助手 记忆 我对花生过敏”/);
    const d = await (await ui('/api/data')).json(); assert.equal(d.trigger.priv, true);
    assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [], trigger: { prefix: '#', at: true, priv: false } })).status, 200); await next('能关掉', /私聊触发：每条消息，无需唤醒词/); alt('在吗'); await next('关了每句都回', /^【AI】接上了/); lastChat('alt');
  },
  async auto() { // 设置页自动保存，不用 AI。启动前放了旧版的语音设置和没选文件夹的记忆
    const put = async o => { const r = await ui('/api/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ acc: 'boss', auto: true, ...o }) }); return r.ok ? 'ok' : (await r.json()).error; }, saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    const d = await (await ui('/api/data')).json(); assert.equal(d.tts, undefined); assert.deepEqual(d.memory, { on: false, dir: '' }); assert.equal(d.wrap.suffix, '\n{模型} · {强度}'); console.log('✔ 旧的坏设置自动改好');
    assert.equal(await put({ memory: { on: true, dir: '' } }), '还没选记忆文件夹'); assert.match(await put({ memory: { on: true, dir: 'D:\\没有' } }), /^记忆文件夹不存在：D/); console.log('✔ 没选文件夹时说清楚');
    assert.equal(await put({ skills: false }), 'ok'); assert.equal(await put({ wrap: { prefix: '甲', suffix: '' } }), 'ok'); assert.equal(await put({ follow: 5 }), 'ok'); assert.equal(await put({ follow: 0 }), 'ok');
    assert.deepEqual([saved().skills, saved().wrap.prefix, saved().alts.length, saved().tts], [false, '甲', 1, undefined]); console.log('✔ 只传一项，别的不动，马上存好'); assert.equal(sent.length, 0);
    const text = await next('停手后只发一条', /^设置已更新/); assert.match(text, /Claude 技能（管理员）：关\n回复前缀：甲/); assert(!/连续对话/.test(text)); console.log('✔ 改了又改回来的不说'); await sleep(3000); assert.equal(sent.length, 1);
  },
  async switch() { // 微信里正忙时切到别的对话
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    const n = (what, re) => nextIn('filehelper', what, re), started = async (what, re) => { await until(what, () => trail(re)); await sleep(1000); };
    const set = adminDirect => save({ acc: 'boss', alts: [], groups: [], workDir: work, memory: { on: false, dir: '' }, adminDirect });
    assert.equal((await set(true)).status, 200); await n('设置', /设置已更新/);
    msg('苹果这件事：我家的猫叫蓝莓。先用 Bash 运行 sleep 25（不要放后台），等它跑完只回复：苹果好了'); await started('开始做苹果', /"raw":"sleep 25/);
    msg('新对话'); await n('正忙也能开新对话', /已开始新对话。\n刚才那件“苹果[^]*在后台接着做/); assert.equal(saved().sessions.filehelper, undefined);
    msg('香蕉这件事：只回复：香蕉好了'); await n('后台忙着，新对话照样答', /^【AI】香蕉好了/); const banana = saved().sessions.filehelper; assert(banana);
    let from = sent.length; msg('进度'); const p = await until('进度', () => sent[from]); assert.match(p.text, /^【后台：苹果[^]*🔵/); console.log('✔ 发“进度”能看到后台那件');
    msg('切换 后台'); await n('切回正在做的那件', /已切回“苹果[^]*🔵/);
    await n('切回来以后结果照常发', /^【AI】苹果好了/); const apple = saved().sessions.filehelper; assert.notEqual(apple, banana);
    msg('我家的猫叫什么？先用 Bash 运行 sleep 18（不要放后台），等它跑完只回复猫的名字'); await started('接着做', /"raw":"sleep 18/);
    msg('切换 香蕉'); await n('正忙时按名字切到别的对话', /已切换到“香蕉[^]*在后台接着做/); assert.equal(saved().sessions.filehelper, banana);
    msg('我上一句让你回复的是哪种水果好了？只回复水果名'); await n('切过去是原来那条', /^【AI】香蕉/);
    await n('后台做完照样告诉你，注明是哪件', /^【后台：.+】\n【AI】[^]*蓝莓/); assert.equal(saved().sessions.filehelper, banana); console.log('✔ 后台做完没有把当前对话改回去');
    msg('切换后台'); await n('后台做完了也能切回去', /已切换到/); assert.equal(saved().sessions.filehelper, apple);
  },
  async switch2() { // 正忙时切走以后的同意和停止
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    const n = (what, re) => nextIn('filehelper', what, re), started = async (what, re) => { await until(what, () => trail(re)); await sleep(1000); };
    const set = adminDirect => save({ acc: 'boss', alts: [], groups: [], workDir: work, memory: { on: false, dir: '' }, adminDirect });
    assert.equal((await set(false)).status, 200); await n('设置', /设置已更新/); let from;
    msg('香蕉这件事：只回复：香蕉好了'); await n('先有一条对话', /^【AI】香蕉好了/); msg('新对话'); await n('再开一条', /已开始新对话。$/);
    msg('用 Bash 运行 echo hi-bg，把输出告诉我'); await n('要主人同意', /^需要你同意[^]*echo hi-bg/);
    msg('切换 香蕉'); await n('等同意时也能切', /已切换到“香蕉/); msg('同意'); await n('切走后同意照样有效', /^【后台：.+】\n【AI】[^]*hi-bg/);
    assert.equal((await set(true)).status, 200); await n('直接执行', /设置已更新/);
    msg('我在测试等待，用 Bash 前台运行 sleep 61，结束后回复我好了'); await started('第一件', /"raw":"sleep 61/); msg('新对话'); await n('挪到后台', /在后台接着做/);
    msg('我还在测试等待，用 Bash 前台运行 sleep 62，结束后回复我好了'); await started('第二件', /"raw":"sleep 62/);
    from = sent.length; msg('停止'); await until('先停手头的', () => sent.length >= from + 2); const said = sent.slice(from).map(m => m.text); assert(said.some(t => t === '已停止。') && said.some(t => /^后台还在做“[^]*再发一次“停止”/.test(t))); console.log('✔ 停止只停手头的，说明后台还有');
    from = sent.length; msg('停止'); assert.match((await until('再停后台的', () => sent[from])).text, /^【后台：.+】\n已停止。/); console.log('✔ 再发一次停后台的');
    from = sent.length; msg('停止'); assert.match((await until('都停了', () => sent[from])).text, /现在没有在处理的事/);
  },
  async suffix() { // 后缀里的模型和强度
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json')));
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    const n = (what, re) => nextIn('filehelper', what, re), base = { acc: 'boss', alts: [], groups: [], workDir: work, memory: { on: false, dir: '' }, adminDirect: true };
    assert.equal((await save({ ...base, wrap: { prefix: '【{模型}】', suffix: '\n{模型} · {强度}' }, ai: { engine: 'claude', model: 'sonnet', effort: 'high' } })).status, 200); await n('设置', /设置已更新/);
    msg('只回复：好'); await n('换成在用的模型和强度', /^【Claude Sonnet [\d.]+】好[^]*\nClaude Sonnet [\d.]+ · high$/);
    msg('先用 Bash 运行 sleep 20（不要放后台），等它跑完只回复：跑完了'); await until('开始做', () => trail(/"raw":"sleep 20/));
    msg('强度 低'); await n('做到一半换强度', /下一条消息起用/);
    msg('随口问一句，1 加 1 等于几？'); await n('中途的闲聊写的是真正回答的模型', /^【Claude Haiku [\d.]+】[^]*2[^]*\nClaude Haiku [\d.]+$/);
    await n('写的是这件事开始时用的强度', /^【Claude Sonnet [\d.]+】跑完了[^]*\nClaude Sonnet [\d.]+ · high$/);
    msg('只回复：好'); await n('下一条就跟着变', /\nClaude Sonnet [\d.]+ · low$/);
    assert.equal((await save({ ...base, wrap: { prefix: '【AI】', suffix: '' }, ai: { engine: 'claude', model: 'sonnet', effort: '' } })).status, 200); await n('去掉', /后缀：无/);
    msg('回复的后缀改成显示当前模型和强度'); await until('说一句就能改', () => /\{模型\}[^]*\{强度\}/.test(saved().wrap.suffix)); console.log(`✔ 说一句就能改 → ${JSON.stringify(saved().wrap.suffix)}`); await sleep(6000);
    assert.equal((await save({ ...base, wrap: { prefix: '', suffix: '\n{模型} · {强度}' }, ai: { engine: 'claude', model: '', effort: '' } })).status, 200); await sleep(1500); const from = sent.length;
    msg('只回复：好'); const last = await until('没选模型的', () => sent.slice(from).find(m => /^好/.test(m.text))); assert.match(last.text, /\nClaude Opus [\d.]+ · (low|medium|high|xhigh|max)$/); console.log(`✔ 没选模型就写实际用的 → ${last.text.split('\n').at(-1)}`);
  },
  async burst() { // 连着发好几条
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work); fs.writeFileSync(path.join(work, 'note.txt'), '便签口令：柚子6');
    const n = (what, re) => nextIn('filehelper', what, re), set = adminDirect => save({ acc: 'boss', alts: ['alt'], groups: [], workDir: work, memory: { on: false, dir: '' }, adminDirect });
    const runs = async () => (await (await ui('/api/stats')).json()).runs, step = (what, re) => until(what, () => { const d = path.join(dataDir, '步骤日志'); return fs.existsSync(d) && re.test(fs.readFileSync(path.join(d, fs.readdirSync(d)[0]), 'utf8')); });
    assert.equal((await set(true)).status, 200); await n('设置', /设置已更新/);
    for (const s of ['帮我算个数', '12 加 30 等于多少', '算出来的和再乘以 2，只回复最后的数']) { msg(s); await sleep(500); }
    await step('后两条马上插进去', /紧接着又收到：12 加 30 等于多少[^]*紧接着又收到：算出来的和再乘以 2/);
    await findIn('filehelper', '闲着时连发三条，都答了', /^【AI】[^]*84/); let did = []; await until('做完', () => { runs().then(l => did = l); return did.length; }); await sleep(1500); assert.equal((await runs()).length, 1); nextIn.filehelper = sent.filter(m => !isProgress(m.text)).length; console.log('✔ 闲着时连发三条，收到就动手，还是算一件');
    msg('我在测试等待，先用 Bash 前台运行 sleep 20，结束后回复我“甲好了”'); await step('开始跑', /"raw":"sleep 20/);
    msg('回复的末尾加一个“喵”字'); await sleep(400); msg('再加一个“汪”字');
    await findIn('filehelper', '忙着时连发两条，都照做', /^【AI】甲好了[^]*喵[^]*汪/);
    msg('再测一次等待，用 Bash 前台运行 sleep 58，结束后回复我“乙好了”'); await step('开始跑', /"raw":"sleep 58/); const t0 = Date.now();
    msg('弄错了，不用等这个了，改成直接回复我“丙好了”'); await findIn('filehelper', '方向错了马上停，按新说的来', /^【AI】丙好了/); assert(Date.now() - t0 < 40000);
    const last = (await runs())[0]; assert.equal(last.end, 'ok'); assert(!/sleep(\.exe"?)? +58/.test(execSync('powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \'Name=\'\'sleep.exe\'\'\').CommandLine"').toString()), logs.slice(-12).join('\n')); console.log('✔ 原来那步真的停了');
    msg('算了，还有件事'); await sleep(300); msg('停止'); await n('刚说完就停止', /^(已停止|好，刚才说的不做了)/);
  },
  async burst2() { // 不相干的同时做；等同意时说别的
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work); fs.writeFileSync(path.join(work, 'note.txt'), '便签口令：柚子6');
    const n = (what, re) => nextIn('filehelper', what, re), set = adminDirect => save({ acc: 'boss', alts: ['alt'], groups: [], workDir: work, memory: { on: false, dir: '' }, adminDirect });
    const runs = async () => (await (await ui('/api/stats')).json()).runs, step = (what, re) => until(what, () => { const d = path.join(dataDir, '步骤日志'); return fs.existsSync(d) && re.test(fs.readFileSync(path.join(d, fs.readdirSync(d)[0]), 'utf8')); });
    assert.equal((await set(true)).status, 200); await n('设置', /设置已更新/);
    msg('我在测试等待，先用 Bash 前台运行 sleep 40，结束后回复我“甲好了”'); await step('开始跑', /"raw":"sleep 40/);
    msg('另外一件不相干的事：读一下 note.txt，只告诉我里面的口令'); await n('不相干的同时做', FRESH);
    await n('不用等手头的做完', /^【后台：另外一件.*】\n【AI】[^]*柚子6/); await n('手头的没受影响', /^【AI】[^]*甲好了/);
    fs.rmSync(path.join(work, 'note.txt')); msg('刚才便签里的口令是什么？不要读文件，凭前面聊过的只回复口令'); await n('另做的结果，原来的对话也知道', /^【AI】[^]*柚子6/);
    assert.equal((await set(false)).status, 200); await n('改成先问', /设置已更新/);
    msg('用 Write 在当前文件夹写一个文件 一.txt，内容是 1'); await n('要同意', /^需要你同意\n写文件 一\.txt/);
    msg('可以'); await n('含糊的话不当成同意', /要做就回复“同意”/); assert(!fs.existsSync(path.join(work, '一.txt')));
    msg('文件名改成 二.txt'); await n('等同意时改要求', FRESH); await n('照新说的再问', /^需要你同意\n写文件 二\.txt/);
    msg('同意'); await n('做完', /^【AI】/); assert(fs.existsSync(path.join(work, '二.txt')) && !fs.existsSync(path.join(work, '一.txt')));
  },
  async human() { // 大号也在小号的私聊里亲手聊天，不插嘴
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    const n = (what, re) => nextIn('alt', what, re), hand = text => msg(text, { chat: 'alt', msg_id: crypto.randomUUID() }), said = () => sent.filter(m => m.chat === 'alt' && !isProgress(m.text));
    assert.equal((await save({ acc: 'boss', alts: ['alt'], groups: [], workDir: work, memory: { on: false, dir: '' }, admins: ['alt'], adminDirect: true })).status, 200); await nextIn('filehelper', '设置', /设置已更新/);
    hand('你昨天那个游戏打到第几关了？'); await sleep(500); alt('第八关，卡住了，晚上你来帮我打'); await until('闲着时，回大号的话不接', () => logs.some(l => /这句不是对它说的/.test(l)), 60); assert.equal(said().length, 0); console.log('✔ 闲着时，回大号的话不接');
    alt('帮我算 12 乘 12，只回复数字'); await n('找它的照常回', /^【AI】[^]*144/);
    alt('我在测试等待，用 Bash 前台运行 sleep 45，结束后回复我“甲好了”'); await until('开始跑', () => trail(/"raw":"sleep 45/));
    hand('这个标题怎么跑到下面去了'); await sleep(500); alt('那是封底了呀'); await sleep(12000); hand('还在吗'); await sleep(500); alt('刚去倒水了没看手机');
    await n('忙着时也不插嘴，手头的照做', /^【AI】[^]*甲好了/); assert(trail(/中途收到：那是封底了呀/) && trail(/中途收到：刚去倒水/));
  },
  async bigfile() { // 扶摇取不到的大文件，去电脑微信的文件夹里找。APPDATA 是假的，见下面
    const real = fs.realpathSync.native(dataDir), work = path.join(real, 'work'), box = path.join(real, '微信存储', 'xwechat_files', 'boss_1', 'msg', 'file', '2026-12'); fs.mkdirSync(work); fs.mkdirSync(box, { recursive: true });
    const n = (what, re) => nextIn('filehelper', what, re);
    const file = (id, name, body) => msg(name, { kind: 'file', msg_id: id, raw_xml: `<msg><appmsg><title>${name}</title><type>6</type><appattach><totallen>${Buffer.byteLength(body)}</totallen></appattach><md5>${crypto.createHash('md5').update(body).digest('hex')}</md5></appmsg></msg>` });
    const set = o => save({ acc: 'boss', alts: [], groups: [], workDir: work, memory: { on: false, dir: '' }, adminDirect: true, ...o });
    assert.equal((await set()).status, 200); await n('设置', /设置已更新/);
    fs.writeFileSync(path.join(box, '清单.txt'), '口令：假的葡萄'); fs.writeFileSync(path.join(box, '清单(1).txt'), '口令：真的柚子');
    file('w1', '清单.txt', '口令：真的柚子'); await sleep(300); msg('文件里的口令是什么？只回复口令'); await n('取不到就用电脑微信存好的那份，同名同大小的不会拿错', /^【AI】[^]*真的柚子/);
    assert(fs.readdirSync(path.join(work, '微信收到的文件')).some(f => f.endsWith('-清单.txt')));
    msg('<![CDATA[报价.txt]]>', { kind: 'app', msg_id: 'w2', raw_xml: '<msg><appmsg><title><![CDATA[报价.txt]]></title><type>74</type></appmsg></msg>' }); file('w3', '报价.txt', '口令：蓝色火车'); await sleep(300); msg('这个文件里的口令是什么？');
    await n('还没下载就说清楚怎么办', /^【AI】(?![^]*蓝色火车)[^]*电脑/); fs.writeFileSync(path.join(box, '报价.txt'), '口令：蓝色火车'); await n('下载好了自己接着看，不用重发', /^【AI】[^]*蓝色火车/);
  },
  async idle() { // 进度：没更新就不发，能设成隔几分钟也报
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    const n = (what, re) => nextIn('filehelper', what, re), set = o => save({ acc: 'boss', alts: [], groups: [], workDir: work, memory: { on: false, dir: '' }, adminDirect: true, ...o });
    assert.equal((await set()).status, 200); await n('设置', /设置已更新/); assert.match((await (await set({ idleReport: 61 })).json()).error, /0 到 60/);
    msg('按先后做两步：先用 Bash 前台运行 sleep 115（timeout 设成 200000），再告诉我“好了”'); await until('开始跑', () => trail(/"raw":"sleep 115/));
    const marks = () => sent.filter(m => isProgress(m.text)).map(m => (m.text.match(/^(✅|🔵|⚪).*$/gm) || []).join()), again = () => marks().filter((t, i, all) => i && t === all[i - 1]).length;
    await sleep(80000); assert.equal(again(), 0, sent.map(m => m.text).join('\n--\n')); console.log(`✔ 没更新就不发（一共发了 ${marks().length} 条）`);
    assert.equal((await set({ idleReport: 1 })).status, 200); await until('设了就隔几分钟也报', () => again() === 1, 10); console.log('✔ 设了 1 分钟，没更新也报');
    await until('做完', () => sent.some(m => /^【AI】[^]*好了/.test(m.text)), 60); await until('设置通知', () => sent.some(m => /列了计划的有更新才发，没更新也每 1 分钟报一次/.test(m.text)), 60); console.log('✔ 设置里写明了');
  },
  async fallback() { // 每个 AI 的默认模型；用不了时自动换。假的服务商随时能弄坏，换过去的是真的 Haiku
    const work = path.join(fs.realpathSync.native(dataDir), 'work'), state = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')); fs.mkdirSync(work); fs.writeFileSync(path.join(work, 'note.txt'), '便签口令：柚子6');
    let broken = false, refuse = false; const seen = [];
    const maker = http.createServer(async (req, res) => {
      const parts = []; for await (const c of req) parts.push(c);
      const body = JSON.parse(Buffer.concat(parts).toString() || '{}'), last = JSON.stringify(body.messages?.at(-1) || ''); seen.push(last);
      if (broken || (/tool_result/.test(last) && /便签口令/.test(last))) return res.writeHead(402, { 'Content-Type': 'application/json' }).end('{"type":"error","error":{"type":"billing_error","message":"Insufficient Balance"}}');
      if (refuse && /被拦下的话/.test(last)) return res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"type":"error","error":{"type":"invalid_request_error","message":"safeguards flagged this message"}}');
      const block = /动手读便签/.test(last) ? { type: 'tool_use', id: 'tu_1', name: 'Read', input: {} } : { type: 'text', text: '' };
      const delta = block.type === 'text' ? { type: 'text_delta', text: `我是 ${body.model}` } : { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: path.join(work, 'note.txt') }) };
      const head = { id: `m${seen.length}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const e of [{ type: 'message_start', message: head }, { type: 'content_block_start', index: 0, content_block: block }, { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: block.type === 'text' ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }, { type: 'message_stop' }]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
    await new Promise(r => maker.listen(0, '127.0.0.1', r));
    const n = (what, re) => nextIn('filehelper', what, re);
    assert.equal((await save({ acc: 'boss', alts: [], groups: [], workDir: work, memory: { on: false, dir: '' }, adminDirect: true, ai: { engine: 'claude', model: '', effort: '' } })).status, 200); await n('设置', /设置已更新/);
    const add = await ui('/api/api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'FakeAI', url: `http://127.0.0.1:${maker.address().port}`, key: 'sk-x', models: ['big', 'small'] }) }); assert(add.ok, await add.clone().text()); const { id } = state().apis[0];
    msg('默认模型 haiku'); await n('改 Claude 的默认模型', /^好，Claude 的默认模型（Haiku [\d.]+）。\n现在用的：Claude · 默认模型（Haiku/);
    msg('默认模型 small'); await n('改自定义的默认模型', /^好，FakeAI 的默认模型（small）/); assert.deepEqual(state().defaults, [{ engine: 'claude', model: 'haiku' }, { engine: id, model: 'small' }]);
    msg('模型 FakeAI'); await n('换过去就用它的默认模型', /用 FakeAI · small · /);
    msg('记住口令是 紫葡萄'); await n('它在答', /^【AI】我是 small/);
    broken = true; msg('在吗'); await n('没打开就只报错', /^出错了：账户余额不够/);
    msg('自动换 开'); await n('打开', /^好，AI 用不了时自动换，按这个顺序：\nClaude · Haiku[^]*会花钱/);
    msg('我刚才说的口令是什么？只回复口令'); await n('说清楚换了谁', /^FakeAI 现在用不了：账户余额不够[^\n]*\n先换 Claude · Haiku/); await n('换过去接着答，知道前面聊的', /^【AI】[^]*紫葡萄/);
    const count = seen.length; msg('3 加 4 等于几？只回复数字'); await n('十分钟内直接用换过去的，不再重复提醒', /^【AI】[^]*7/); assert.equal(seen.length, count);
    broken = false; refuse = true; msg('模型 FakeAI'); await n('点名再用', /用 FakeAI/); msg('被拦下的话'); await n('被安全检查拦下的不换别家', /^出错了：[^]*safeguards/); refuse = false;
    msg('模型 FakeAI'); await n('点名就马上再用它', /用 FakeAI · small/); msg('你好'); await n('换回来', /^【AI】我是 small/); assert(seen.some(t => /你没在的时候/.test(t) && /3 加 4/.test(t))); console.log('✔ 换走时答过的，它回来后也知道');
    msg('动手读便签，告诉我口令'); await n('做到一半用不了', /^FakeAI 现在用不了/); await n('接着做完', /^【AI】[^]*柚子6/);
    const dir = path.join(os.homedir(), '.claude', 'projects', work.replace(/[^a-zA-Z0-9]/g, '-')); assert(fs.readdirSync(dir).some(f => /它已经做了这些[^]{0,200}看文件 note\.txt/.test(fs.readFileSync(path.join(dir, f), 'utf8')))); console.log('✔ 做过的步骤交代了');
    assert.equal(state().ai.engine, id); msg('自动换 关'); await n('关掉', /只报错，不换/); maker.close();
  },
  async images() { // 图片合并发送
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work); fs.writeFileSync(path.join(work, 'note.txt'), '便签口令：柚子6');
    const n = (what, re) => nextIn('filehelper', what, re), set = adminDirect => save({ acc: 'boss', alts: ['alt'], groups: [], workDir: work, memory: { on: false, dir: '' }, adminDirect });
    const runs = async () => (await (await ui('/api/stats')).json()).runs, step = (what, re) => until(what, () => { const d = path.join(dataDir, '步骤日志'); return fs.existsSync(d) && re.test(fs.readFileSync(path.join(d, fs.readdirSync(d)[0]), 'utf8')); });
    assert.equal((await set(true)).status, 200); await n('设置', /设置已更新/);
    const pics = Array.from({ length: 10 }, (_, i) => path.join(work, `p${i}.png`)); for (const p of pics) fs.writeFileSync(p, RED);
    msg('把当前文件夹里 p0.png 到 p9.png 这 10 张图片发给我，发完只回复：发了'); await until('答复', () => sent.some(m => /^【AI】[^]*发了/.test(m.text)), 90);
    const batch = calls.filter(c => c.do === 'POST /messages/image-batch'); assert.equal(batch.length, 1); assert.deepEqual([batch[0].chat, batch[0].file_ids.length, batch[0].merged], ['filehelper', 9, 1]);
    assert.deepEqual(batch[0].file_ids.map(i => uploads[i].name), pics.slice(0, 9).map(p => path.basename(p))); assert.equal(sent.filter(m => /^\[image\]/.test(m.text)).length, 1); console.log('✔ 9 张合成一叠，多出来的单独发');
    MISSING.add('/messages/image-batch'); const from = sent.length; msg('再把 p1.png 和 p2.png 发一次，发完只回复：好了');
    await until('旧版扶摇一张张发', () => sent.slice(from).filter(m => /^\[image\] p[12]\.png/.test(m.text)).length === 2); console.log('✔ 旧版扶摇没有这个接口，改成一张张发'); await until('答复', () => sent.slice(from).some(m => /^【AI】/.test(m.text)));
  },
  async warm() { // 答完不关，下一句接着用；设置变了、别处写过、新对话就换掉；最多留 3 个；停止、后台命令照常
    const work = path.join(fs.realpathSync.native(dataDir), 'work'), home = path.join(os.homedir(), '.claude'); fs.mkdirSync(work);
    const ids = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).sessions, alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const pidOf = id => fs.readdirSync(path.join(home, 'sessions')).filter(f => f.endsWith('.json')).flatMap(f => { try { const s = JSON.parse(fs.readFileSync(path.join(home, 'sessions', f), 'utf8')); return s.sessionId === id && alive(s.pid) ? [s.pid] : []; } catch { return []; } })[0];
    const kept = async (slot = 'filehelper') => { await sleep(700); return pidOf(ids()[slot]); }, n = (what, re) => nextIn('filehelper', what, re);
    const timed = async run => { const t = Date.now(); await run(); return Date.now() - t; };
    assert.equal((await save({ acc: 'boss', alts: ['alt', 'alt2'], groups: [GROUP], workDir: work, memory: { on: false, dir: '' }, adminDirect: true })).status, 200); await n('设置', /设置已更新/);
    const slow = await timed(() => { msg('暗号是“蓝鲸42”，只回复：记住了'); return n('第一句', /记住/); }); const a = await kept(); assert(a, '答完没留着');
    const fast = await timed(() => { msg('暗号是什么？只回复暗号'); return n('第二句', /蓝鲸42/); }); assert.equal(await kept(), a, '没接着用'); console.log(`✔ 接着用同一个进程，第一句 ${slow} 毫秒，第二句 ${fast} 毫秒`);
    msg('用 Bash 运行 echo 海豚7，只回复输出的内容'); await n('接着用时能用工具', /海豚7/); assert.equal(await kept(), a);
    msg('人设 每句话结尾加一个“喵”字'); await n('换人设', /按这个人设/); msg('暗号是什么？只回复一句话'); await n('设置变了，换一个，前面的还记得', /蓝鲸42[^]*喵/); const b = await kept(); assert(b && b !== a); assert(!alive(a), '旧的没关');
    const dir = fs.readdirSync(path.join(home, 'projects')).map(d => path.join(home, 'projects', d, `${ids().filehelper}.jsonl`)).find(f => fs.existsSync(f)); fs.appendFileSync(dir, '\n');
    msg('暗号是什么？只回复暗号'); await n('别处写过，重新读', /蓝鲸42/); const c = await kept(); assert(c && c !== b); assert(!alive(b));
    msg('用 Bash 前台运行 sleep 40，结束后回复：睡醒了'); await until('开始跑', () => fs.readdirSync(path.join(dataDir, '步骤日志')).some(f => /"raw":"sleep 40/.test(fs.readFileSync(path.join(dataDir, '步骤日志', f), 'utf8')))); msg('停止'); await findIn('filehelper', '接着用时能停', /已停止/); await sleep(1500); assert(!alive(c));
    msg('暗号是什么？只回复暗号'); await findIn('filehelper', '停完接着说', /蓝鲸42/); const d = await kept(); assert(d && d !== c);
    msg('用 Bash 的 run_in_background: true 运行 sleep 6 && echo 鲸鱼9，启动后先只回复“开始了”，等它完成的通知来了，再回复它输出的内容'); await findIn('filehelper', '后台命令的结果没丢', /鲸鱼9/); await sleep(1500); assert(!alive(d)); console.log('✔ 后台有命令的那次不留着');
    msg('只回复：甲'); await findIn('filehelper', '再说一句', /甲/); const e = await kept(); assert(e);
    alt('只回复：乙'); await nextIn('alt', '小号', /乙/); alt('#只回复：丙', { chat: GROUP }); await nextIn(GROUP, '群', /丙/); assert(alive(e) && await kept('alt') && await kept(GROUP));
    msg('只回复：丁', { chat: 'alt2', sender: 'alt2', from_self: false }); await nextIn('alt2', '第四个聊天', /丁/); assert(await kept('alt2')); await sleep(1500); assert(!alive(e), '超过 3 个，最早的没关'); console.log('✔ 最多留 3 个');
    const f = await kept('alt'); alt('新对话'); await nextIn('alt', '新对话', /新对话/); await until('换掉的对话关掉', () => !alive(f), 15);
    leftover = [await kept('alt2'), await kept(GROUP)]; assert(leftover.every(alive));
  },
  async quote() { // 引用主人发的那条：每条都引用、分不清时才引用、不引用；几句合成一条回
    const work = path.join(fs.realpathSync.native(dataDir), 'work'); fs.mkdirSync(work);
    const n = async (what, re, id) => { const at = nextIn.filehelper || 0; await nextIn('filehelper', what, re); const m = sent.filter(m => m.chat === 'filehelper' && !isProgress(m.text))[at]; assert.equal(m.msg_id, id, `${what}：引用错了`); };
    const set = (adminDirect, o) => save({ acc: 'boss', alts: ['alt'], groups: [GROUP], workDir: work, memory: { on: false, dir: '' }, adminDirect, ...o });
    const step = re => until('开始跑', () => { const d = path.join(dataDir, '步骤日志'); return fs.existsSync(d) && re.test(fs.readFileSync(path.join(d, fs.readdirSync(d)[0]), 'utf8')); });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).groupReply?.quote ?? 'smart', 'smart'); assert.equal((await set(true, { groupReply: { quote: 'always', at: false } })).status, 200); await n('设置通知不引用', /设置已更新/);
    msg('用量', { msg_id: 'q0' }); await n('命令的结果也引用', /用量|今天/, 'q0');
    msg('帮我算个数', { msg_id: 'q1' }); await sleep(300); msg('7 乘 8，只回复数字', { msg_id: 'q2' }); const both = await until('连着发的', () => sent.find(m => /^【AI】[^]*56/.test(m.text))); console.log(`✔ 连着发的，后一句也答了，引用的是 ${both.msg_id}`); assert.equal(both.msg_id, 'q2'); await sleep(6000); nextIn.filehelper = sent.filter(m => m.chat === 'filehelper' && !isProgress(m.text)).length;
    msg('我在测试等待，用 Bash 前台运行 sleep 25，结束后回复我“甲好了”', { msg_id: 'q3' }); await step(/"raw":"sleep 25/); 
    msg('一加一等于几？', { msg_id: 'q4' }); await sleep(300); msg('甲好了后面加一个“喵”字', { msg_id: 'q5' });
    const two = await findIn('filehelper', '中途问的当场答', /^【AI】[^]*(2|二|两)/); assert.match(two.msg_id, /^q[45]$/); // 隔得近的可能合成一条，引用后一句
    const end = await findIn('filehelper', '答案引用最开始那条', /^【AI】甲好了[^]*喵/); assert.equal(end.msg_id, 'q3');
    alt('#只回复：在', { chat: GROUP, msg_id: 'g1' }); const a = await until('群里也引用', () => sent.find(m => m.chat === GROUP && /^【AI】在/.test(m.text))); assert.equal(a.msg_id, 'g1'); console.log('✔ 群里也引用');
    assert.equal((await set(false)).status, 200); await n('改成先问', /设置已更新/);
    msg('用 Write 在当前文件夹写一个文件 一.txt，内容是 1，写好只回复：写好了', { msg_id: 'q6' }); await n('要同意也引用', /^需要你同意\n写文件/, 'q6'); msg('同意', { msg_id: 'q7' }); await n('同意后答案还是引用原来那条', /^【AI】[^]*写好了/, 'q6');
    REFUSE.add('/messages/quote'); msg('只回复：普通', { msg_id: 'q8' }); await n('微信不让引用就发普通的', /^【AI】普通/); REFUSE.clear();
    assert.equal((await set(false, { groupReply: { quote: 'off', at: false } })).status, 200); await n('关掉', /引用回复：不引用/); msg('只回复：关了', { msg_id: 'q9' }); await n('关掉就不引用', /^【AI】关了/);
    assert.match((await (await set(false, { groupReply: { quote: true, at: false } })).json()).error, /引用要选/);
    assert.equal((await set(true, { groupReply: { quote: 'smart', at: false } })).status, 200); await n('改成智能', /引用回复：智能引用/);
    msg('只回复：直接', { msg_id: 'q10' }); await n('只有这一句，直接发', /^【AI】直接/);
    msg('我在测试等待，用 Bash 前台运行 sleep 21，结束后只回复：乙好了', { msg_id: 'q11' }); await step(/"raw":"sleep 21/); msg('跟这件事无关，问你个别的：二加二等于几？', { msg_id: 'q12' });
    assert.equal((await findIn('filehelper', '同时在做两件，要引用', /^【AI】[^]*(4|四)/)).msg_id, 'q12'); assert.equal((await findIn('filehelper', '后面又说过话，要引用', /^【AI】[^]*乙好了/)).msg_id, 'q11');
    alt('#只回复：丙', { chat: GROUP, msg_id: 'g2' }); assert.equal((await until('群里没人插话', () => sent.find(m => m.chat === GROUP && /^【AI】丙/.test(m.text)))).msg_id, undefined);
    alt('#只回复：丁', { chat: GROUP, msg_id: 'g3' }); msg('我插一句', { chat: GROUP, msg_id: 'g4', sender: 'li', from_self: false }); assert.equal((await until('群里有人插话', () => sent.find(m => m.chat === GROUP && /^【AI】丁/.test(m.text)))).msg_id, 'g3'); console.log('✔ 群里有人插话才引用');
  },
  async safe() { // 设置防写坏、日志遮密码、重启说一声、自动压缩。用假的 Claude，启动前放的东西见下面
    const f = n => path.join(dataDir, n), json = n => JSON.parse(fs.readFileSync(f(n), 'utf8')), fake = n => path.join(fakeBin, n);
    await next('坏了用备份启动，说一声', /^有文件坏了[^]*设置：换成了 .+ 的备份\n用量统计：没有备份，从头开始/); lastChat('filehelper'); assert.equal(fs.readFileSync(f('state.json.坏的'), 'utf8'), '{"acc":"bo');
    await next('说哪几件断了', /^应用刚才重启了，这 2 件事没做完就断了：\n· 把三个视频剪好\n· 查天气（“我的小号”在群“测试群”里）\n\n要接着做就发“继续”/); lastChat('filehelper'); await next('小号那边也说', /^应用刚才重启了，这件事没做完就断了：\n· 写首诗\n\n要接着做就发“# 继续”/); lastChat('alt');
    msg('继续'); await next('接着做', /^【AI】接上了/); assert.match(asked().at(-1), /应用刚才重启过[^]*· 把三个视频剪好[^]*做过的别重复/); assert.equal(json('state.json').sessions.filehelper, 'old-1'); console.log('✔ 新对话的编号也找回来了');
    msg('你好'); await next('只提一次', /^【AI】接上了/); assert.doesNotMatch(asked().at(-1), /重启过/);
    fs.writeFileSync(fake('squeeze.txt'), ''); msg('再来'); await next('压缩了也照常答', /^【AI】接上了/); fs.rmSync(fake('squeeze.txt')); assert(trail(/压缩前面聊过的[^\n]*\n[^\n]*压缩好了：17\.3 万 token 变成 0\.4 万/)); assert(!trail(/压缩前面聊过的[^\n]*\n[^\n]*压缩前面聊过的/)); console.log('✔ 压缩记在步骤里，只记一次');
    const set = o => save({ acc: 'boss', alts: ['alt'], groups: [], workDir: dataDir, memory: { on: false, dir: '' }, trigger: { prefix: '#', at: true, priv: true }, ...o });
    assert.match((await (await set({ compact: 3 })).json()).error, /7 到 100/); assert.equal((await set({ compact: 0 })).status, 200); await next('能关', /上下文压缩：接近上限时/); assert.equal((await (await ui('/api/data')).json()).compact, 0);
    fs.writeFileSync(fake('slow.txt'), ''); msg('慢慢做，密码是 Slow2024pw'); await until('正在做的随时记着', () => json('doing.json')[0]?.id && json('doing.json')[0].text.startsWith('慢慢做')); assert.match(json('doing.json')[0].text, /慢慢做，密码是 （已隐藏）/); assert.equal(json('doing.json')[0].id, 'old-1'); fs.rmSync(fake('slow.txt')); await next('做完', /^【AI】接上了/); await until('做完就清掉', () => !json('doing.json').length, 5); console.log('✔ 正在做的随时记着，做完清掉');
    answer('用 Slow2024pw 登上了'); msg('登上了吗'); await next('聊天里照常说', /用 Slow2024pw 登上了/); assert(asked().some(t => t.includes('Slow2024pw'))); await sleep(500);
    const d = f('步骤日志'), all = fs.readdirSync(d).map(n => fs.readFileSync(path.join(d, n), 'utf8')).join(''); assert(!/Slow2024|Fake2024/.test(all + logs.join('\n')), '日志里还有密码'); assert.match(all, /P1='（已隐藏）' node a\.js/); assert.match(all, /没写完/); console.log('✔ 新旧日志里都没有密码');
    assert(!fs.existsSync(f('state.json.tmp'))); assert.equal(json('runs.json').length > 3, true); console.log('✔ 没留下写了一半的文件');
  },
  async v3() { // 3.0：空闲时压缩和整理记忆、新对话带要点、早报、先发进度、慢在哪、表情。用假的 Claude，启动前放的东西见下面
    const f = n => path.join(dataDir, n), json = n => JSON.parse(fs.readFileSync(f(n), 'utf8')), mem = f('mem'), n = (what, re) => nextIn('filehelper', what, re), git = args => execSync(`git ${args}`, { cwd: mem, encoding: 'utf8' });
    const rule = (name, has, text, ...lines) => fs.writeFileSync(path.join(fakeBin, `rule-${name}.txt`), [has, JSON.stringify(text), ...lines].join('\n')), more = async () => (await ui('/api/more')).json();
    const post = async (p, body) => { const r = await ui(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return r.ok ? 'ok' : (await r.json()).error; };
    await until('开始压缩', () => asked().includes('大 /compact')); await sleep(1000); fs.rmSync(path.join(fakeBin, 'slow.txt')); msg('在吗'); await n('压着的时候照常马上答', /^【AI】接上了$/); const pressed = () => fs.existsSync(f('runs.json')) && json('runs.json').some(r => /空闲时压缩/.test(r.chat) && r.end === 'ok'); assert(!pressed());
    await until('压好了', () => pressed()); assert.equal(json('state.json').sessions.filehelper, 'old-1'); assert(trail(/压缩好了：17\.3 万 token 变成 0\.4 万/)); assert.equal(sent.length, 1);
    msg('还在吗'); await n('下一句换成压好的', /^【AI】接上了$/); assert.match(asked().at(-1), /替我做了这件：\n我说：在吗\n[^]*你答：接上了）\n还在吗/); assert.equal(json('state.json').sessions.filehelper, 'copy'); console.log('✔ 中间说的也补上了，没打断，没发消息');

    await until('早报', () => sent.some(m => /^早上好\n\n▎天气\n晴$/.test(m.text)), 90); nextIn.filehelper = sent.length; assert.match(asked().find(t => /写今天的早报/.test(t)), /今天的天气[^]*昨天做了什么[^]*动态：主人想看的是：\nAI\n[^]*点子：[^]*最近聊过的：\n[^]*在吗/); console.log('✔ 早报按选的几样写');
    const file = path.join(mem, 'memory', '咖啡机.md');
    rule('1', '整理记忆', '{"notes":[{"number":0,"text":"喝美式，不加糖"},{"number":0,"text":""}],"topic":"咖啡机漏水：垫圈老化，换 8 毫米的就好","later":false}');
    rule('2', '把下面这条结论记进', '记了咖啡机漏水的原因，写在咖啡机.md', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Write', input: { file_path: file } }] } }), `@${file}|# 咖啡机 密码是 Slow2024pw`);
    msg('我喝美式不加糖，咖啡机密码是 Slow2024pw'); await n('先答', /^【AI】接上了$/); await until('空闲时记下', () => fs.existsSync(f('learned.json')) && json('learned.json').length === 2 && fs.existsSync(path.join(mem, 'memory', '微信闲聊.md')) && git('log --oneline').split('\n').length === 4, 60);
    assert.deepEqual(json('state.json').notes, { filehelper: ['喝美式，不加糖'] }); assert.equal(fs.readFileSync(file, 'utf8'), '# 咖啡机 密码是 （已隐藏）'); assert.match(fs.readFileSync(path.join(mem, 'memory', '微信闲聊.md'), 'utf8'), /## 文件传输助手\n\n- 喝美式，不加糖\n/); assert(!asked().some(t => /整理记忆/.test(t) && /Slow2024/.test(t))); assert.equal(git('-c core.quotepath=false status --short').trim(), '?? 别人的.md'); assert.equal(sent.length, nextIn.filehelper); console.log('✔ 小事记在聊天里，结论写进文件夹，只提交自己写的，密码遮掉，不出声');
    const [topic, note] = (await more()).learned; assert.match(topic.problem, /没推送上去/); assert.equal(await post('/api/undo', { id: note.id }), 'ok'); assert.equal(await post('/api/undo', { id: topic.id }), 'ok'); assert.deepEqual(json('state.json').notes, {}); assert(!fs.existsSync(file)); assert.match(await post('/api/undo', { id: topic.id }), /已经撤掉/); assert((await more()).learned.every(l => l.undone)); console.log('✔ 都能撤掉');
    for (const x of ['1', '2']) fs.rmSync(path.join(fakeBin, `rule-${x}.txt`));

    answer('哈哈哈\n[表情:1]'); msg('讲个笑话'); await n('记号不发出来', /^【AI】哈哈哈$/); await until('表情发了', () => calls.some(c => c.do === 'POST /messages/emoji' && c.xml === '<msg><emoji md5="abc"/></msg>')); answer('接上了');
    rule('3', '我要开一条新对话接着聊', '正在选咖啡豆，定了浅烘'); msg('新对话 带要点'); await n('新对话', /要点会带过来/); msg('接着选'); await n('接着聊', /^【AI】接上了$/); assert.match(asked().at(-1), /带过来的要点：\n正在选咖啡豆，定了浅烘）\n接着选/); console.log('✔ 要点带过去了');
    const set = o => post('/api/save', { acc: 'boss', auto: true, ...o }); assert.match(await set({ progressAfter: 601 }), /0 到 600/); assert.match(await set({ idle: 0 }), /1 到 120/); assert.match(await set({ quiet: { on: true, from: '9点', to: '08:00', pass: [] } }), /23:00/);
    assert.equal(await set({ progressAfter: 1, mute: ['settings', 'ask', '乱写'] }), 'ok'); assert.deepEqual(json('state.json').mute, ['settings']); fs.writeFileSync(path.join(fakeBin, 'slow.txt'), ''); msg('慢慢做'); await until('说一声', () => sent.some(m => /^还在做，\d+ 秒了，正在想怎么答。$/.test(m.text))); await n('再答', /^【AI】接上了$/); console.log('✔ 做得久的一句人话，几秒由主人定');
    await until('记进运行记录', () => (({ cost }) => cost?.think >= 5000 || cost?.boot >= 5000)(json('runs.json').at(-1))); msg('怎么这么慢'); await n('说得清慢在哪', /\d\d:\d\d 那次用了 \d+ 秒：[^\n]*(启动 AI|AI 想和写) \d+ 秒/); assert((await (await ui('/api/stats')).json()).runs.at(-1).slow); fs.rmSync(path.join(fakeBin, 'slow.txt'));

    let [job] = (await more()).jobs; assert.equal(await post('/api/job', { id: job.id, action: 'edit', time: '07:30', days: [1, 5], brief: { ...job.brief, ideas: false, city: ' 上海 ', topics: '电影\n猫' } }), 'ok'); [job] = (await more()).jobs; assert.deepEqual([job.when, job.brief.city, job.brief.ideas, job.brief.topics], ['每周一、五 07:30', '上海', false, '电影\n猫']); msg('定时'); await n('列表里看得出想看什么', /资讯：电影、猫）/);
    assert.equal(await post('/api/job', { id: job.id, action: 'pause' }), 'ok'); assert.equal((await more()).jobs[0].paused, true); assert.equal(await post('/api/job', { id: job.id, action: 'resume' }), 'ok'); assert.equal(await post('/api/job', { id: job.id, action: 'remove' }), 'ok'); assert.equal(await post('/api/job', { action: 'brief' }), 'ok'); assert.deepEqual((await more()).jobs.map(j => j.when), ['每天 08:00']); assert.match(await post('/api/job', { id: 'x', action: 'pause' }), /已经没有了/); console.log('✔ 定时能改、暂停、删，早报一键加');
    assert.equal(await post('/api/hello', {}), 'ok'); await n('引导里打个招呼', /^微信 Claude 助手已连接/);
  },
  async v3b() { // 聊太长时提醒，只说一次
    await next('更新后说明默认不询问', /会话模式现在默认是“Bypass（不询问）”/);
    msg('你好'); await next('先答', /^【AI】接上了/); await next('提醒开新对话', /^这条对话聊到 25 万 token 了[^]*发“新对话”/); msg('你好'); await next('不重复提醒', /^【AI】接上了/); await sleep(3000); assert.equal(sent.length, 4);
    msg('新对话'); await next('提醒过的默认带要点', /要点会带过来/); msg('新对话 不带要点'); await next('也能不带', /^好，已开始新对话。$/);
    const now = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).sessions.alt;
    fs.writeFileSync(path.join(fakeBin, 'rule-3.txt'), ['我要开一条新对话接着聊', JSON.stringify('正在选咖啡豆')].join('\n'));
    alt('帮我看看'); await next('隔了 9 小时自动开新对话', /隔了 9 小时没说话，已自动开新对话[^]*旧对话”能回到之前那条/); lastChat('alt'); await next('照常答', /^【AI】接上了/); lastChat('alt');
    assert.match(asked().at(-1), /带过来的要点：\n正在选咖啡豆）[^]*帮我看看/); assert.equal(now(), 'new');
    alt('再看看'); await next('刚聊过不再换', /^【AI】接上了/); assert.doesNotMatch(asked().at(-1), /带过来的要点/);
    alt('旧对话'); await next('回到旧的', /已回到之前那条对话[^]*再发“旧对话”能换回去/); assert.equal(now(), 'old-2'); alt('接着旧的'); await next('旧的里接着聊', /^【AI】接上了/); assert.equal(now(), 'old-2');
    alt('旧对话'); await next('再换回来', /已回到之前那条对话/); assert.equal(now(), 'new'); msg('旧对话'); await next('没收着', /没有收着的旧对话/); console.log('✔ 自动开新对话，新旧能来回换');
  },
  async v3real() { // 空闲时整理记忆、压缩、新对话带要点，用真的 Claude 走一遍，花一点额度
    const f = n => path.join(dataDir, n), json = n => JSON.parse(fs.readFileSync(f(n), 'utf8')), mem = path.join(fs.realpathSync.native(dataDir), 'mem'), n = (what, re) => nextIn('filehelper', what, re);
    msg('咖啡机漏水的事查清楚了，昨天换了 8 毫米的垫圈，试了一天不漏了，根因是旧垫圈老化。终于又能喝上每天早上那杯美式了，我从来不加糖。不用做什么，只回复：好的'); await n('先答', /好的/); const first = json('state.json').sessions.filehelper;
    await sleep(9000); const pressed = () => fs.existsSync(f('runs.json')) && json('runs.json').some(r => /空闲时压缩/.test(r.chat)); assert(!pressed()); msg('随口一说，我窗外刚飞过去一只海鸥。只回复：看到了'); await n('正压着时照常答', /看到了/); assert(!pressed(), '答的时候已经压完了，没测到'); await until('空闲时压缩', () => json('runs.json').some(r => /空闲时压缩/.test(r.chat) && r.end === 'ok'), 240);
    msg('刚才的垫圈是几毫米的，窗外飞过去的是什么？不要查文件，只回复这两样'); await n('压缩完前后都记得', /8[^]*海鸥/); assert.notEqual(json('state.json').sessions.filehelper, first); console.log('✔ 换成压好的那份了');
    await until('两样都记下', () => fs.existsSync(f('learned.json')) && json('learned.json').some(l => l.files) && Object.keys(json('state.json').notes).length, 240); console.log(json('learned.json').map(l => `  ${l.text}　${(l.files || []).map(x => path.relative(mem, x.file)).join('、')}`).join('\n'));
    assert(json('state.json').notes.filehelper.some(t => /美式/.test(t))); assert(json('learned.json').find(l => l.files).files.length >= 2); assert.match(fs.readFileSync(path.join(mem, '索引.md'), 'utf8'), /咖啡机/); assert.match(fs.readFileSync(path.join(mem, 'memory', '微信闲聊.md'), 'utf8'), /美式/); console.log('✔ 小事进聊天，结论照规矩写了专题和索引');
    msg('新对话 带要点'); await n('新对话', /要点会带过来/); msg('我刚才换的垫圈是几毫米的？不要查任何文件，只回复数字'); await n('新对话里也知道', /8/);
  },
  async away() { // 离开电脑：没切过去的项目也推送。用假的 Claude 和会话记录
    const home = path.join(dataDir, '.claude'), dir = path.join(home, 'projects', 'p'), other = path.join(dataDir, 'other'); for (const d of [path.join(home, 'sessions'), dir, other]) fs.mkdirSync(d, { recursive: true });
    const open = (id, name, status, pid = process.pid) => fs.writeFileSync(path.join(home, 'sessions', `${id}.json`), JSON.stringify({ pid, sessionId: id, name, status, entrypoint: 'claude-desktop', startedAt: Date.now() }));
    const say = text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } }), use = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, id: name, input }] } });
    const write = (id, title, ...lines) => fs.writeFileSync(path.join(dir, `${id}.jsonl`), [{ type: 'user', cwd: other, origin: { kind: 'human' }, timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: '开始吧' }] } }, ...lines, { type: 'custom-title', customTitle: title }].map(o => JSON.stringify(o)).join('\n'));
    write('a1', '剪视频'); write('a2', '写文章', say('写好了')); write('a3', '做表格', use('AskUserQuestion', { questions: [{ question: '几列？', options: [{ label: '三列' }] }] })); open('a1', '剪视频', 'busy'); open('a2', '写文章', 'idle'); open('a3', '做表格', 'busy');
    msg('离开电脑'); await next('打开，列出现在开着的', /^好，我盯着电脑上的 Claude 项目[^]*现在开着的：\n1\. (剪视频|做表格)（[^]*3\. 写文章[^]*回来了就发“我回来了”/);
    await next('正在等我的马上发来', /^【电脑上：做表格】\n它在等你回答：\n几列？\n1\. 三列\n\n要接着说，先发“切换 [12]”。$/); await quiet('没新动静不刷屏，早就停着的不说', () => {}); await sleep(5000);
    write('a1', '剪视频', say('剪好了，**三段**。')); open('a1', '剪视频', 'idle'); await next('做完了发来', /^【电脑上：剪视频】\n这一轮做完了。\n\n剪好了，三段。\n\n要接着说，先发“切换 [12]”。$/); const n = sent.at(-1).text.match(/切换 (\d)/)[1]; await sleep(8000); assert.equal(sent.length, next.i); console.log('✔ 只说一次');
    const app = spawn(path.join(fakeBin, 'claude.exe'), [], { stdio: ['pipe', 'ignore', 'ignore'] }); app.on('exit', () => app.gone = true); open('a1', '剪视频', 'idle', app.pid);
    msg(`切换 ${n}`); await next('按编号切过去', /^已切换到“剪视频”/); msg('加个片头'); await next('接着做', /^【AI】接上了/); assert(app.gone);
    write('a2', '写文章', say('又写了一篇')); open('a2', '写文章', 'busy'); await sleep(6000); msg('切换 写文章'); await next('切到正忙的', /^已切换到“写文章”，电脑上还在做/); open('a2', '写文章', 'idle'); await next('盯着的那份说', /^【电脑上：写文章】\n这一轮做完了[^]*直接回我就能接着做/); await sleep(12000); assert.equal(sent.length, next.i); console.log('✔ 切过去的不重复说');
    fs.rmSync(path.join(home, 'sessions', 'a3.json')); await next('没做完就关了', /^【电脑上：做表格】\n还没做完，电脑上就把它关了/);
    msg('设置'); await next('设置里看得到', /离开电脑：开，/); assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).away, 'filehelper');
    msg('我回来了'); await next('关掉', /^好，电脑上的项目不再往微信发了/); open('a1', '剪视频', 'busy'); await sleep(6000); open('a1', '剪视频', 'idle'); await sleep(11000); assert.equal(sent.length, next.i); console.log('✔ 关了就不发'); msg('我回来了'); await next('没打开时就是普通聊天', /^【AI】接上了/);
  },
  async paseo() {
    const data = async () => (await ui('/api/data')).json();
    assert.deepEqual((await data()).paseo, { sync: true, push: 'all', direct: true, pick: null });
    await until('5 个微信入口都已改名', () => commands('agent update').length === 5, 25);
    const tasks = ['owner', 'alt1', 'alt2', 'group', 'mine'].map(id => readJson(agentFile('wx-' + id)));
    assert.deepEqual(tasks.map(t => t.title), ['文件传输助手', '我的小号', '小号二', '测试群', '大号 · 周经理']);
    assert.equal(tasks[2].labels.wechat, 'alt2'); assert.equal(commands('import').length, 5);
    console.log('✔ 好友优先新备注，没有备注用昵称；群名、大号入口、文件传输助手独立；不导入其他引擎');
    writeJson(agentFile('wx-owner'), { ...tasks[0], title: '自己改的名字' });
    msg('继续聊'); await next('接着同一条会话', /^【AI】接上了/);
    await until('聊完重新载入', () => commands('agent reload').some(a => a.at(-1) === 'wx-owner'), 20);
    assert.equal(readJson(agentFile('wx-owner')).title, '自己改的名字');
    assert.equal(commands('agent update').length, 5); assert.equal(commands('import').length, 5);
    console.log('✔ 重新载入不重复登记，不覆盖手动标题');
    const set = paseo => save({ ...local, alts: ['alt', 'alt2'], groups: [GROUP], paseo });
    assert.match((await (await set({ push: 'bad' })).json()).error, /all、away 或 off/);
    assert((await set({ sync: false, push: 'off' })).ok); await next('设置已保存', /会话同步到 Paseo：关/);
    msg('新对话'); await next('换对话', /好，已开始新对话/); await sleep(6000);
    assert.equal(commands('archive').length, 0);
    assert.deepEqual((await data()).paseo, { sync: false, push: 'off', direct: true, pick: null });
    assert((await set({ sync: true, push: 'away' })).ok); await next('启用同步', /会话同步到 Paseo：开/);
    await until('归档原来的会话', () => commands('archive').length, 15);
    assert.deepEqual(commands('archive').map(a => a.at(-1)), ['wx-owner']);
    console.log('✔ 关闭同步不归档，开启后仅归档本应用登记过的旧会话');
  },
  async paseoJobs() {
    const requests = path.join(paseoHome, 'asks.json'), request = (name, id, description) => writeJson(requests, [{ name, id, agentId: 'work', description }]);
    const setTask = (id, extra) => writeJson(agentFile(id), { ...readJson(agentFile(id)), ...extra });
    msg('Paseo');
    const list = await next('只列活跃任务和最近三天的项目', /^【电脑上的项目】\n1\. ［Paseo］整理账单[^]*合计[^]*2\. ［Paseo］封面设计/);
    assert.doesNotMatch(list, /内部任务|子任务|旧任务|手动登记/);
    setTask('design', { lastStatus: 'running' });
    msg('项目 1'); await next('排序变化不改变上次列表的编号', /^［Paseo］整理账单[^]*你交代的：整理上个月的账单/);
    setTask('design', { lastStatus: 'idle' });
    msg('项目 2'); await next('其他模型也能看最后的回答', /封面设计[^]*已生成两张封面/);
    msg('切换 2'); await next('其他引擎不冒充 Claude', /不是 Claude/);
    request('Edit', 'approval-a', '调整表格标题');
    await next('等待审批会提示明确的动作', /需要你同意（Paseo：整理账单）[^]*调整表格标题/);
    msg('同意'); await next('已批准指定操作', /整理账单\n已同意/);
    assert.deepEqual(commands('permit allow')[0].slice(-2), ['work', 'approval-a']);
    request('Edit', 'approval-b', '调整表格标题');
    await next('相同动作的新请求也要再确认', /需要你同意（Paseo：整理账单）/);
    msg('项目 1 拒绝，保留原来的标题'); await next('给出拒绝理由', /已回答“整理账单”/);
    assert(commands('permit deny')[0].some(a => a.includes('保留原来的标题')));
    const input = { questions: [{ question: '颜色？', options: [{ label: '蓝' }, { label: '绿' }] }, { question: '分组？', multiSelect: true, options: [{ label: '日期' }, { label: '门店' }] }] };
    session('work-session', [{ type: 'tool_use', id: 'q', name: 'AskUserQuestion', input }]);
    request('AskUserQuestion', 'question-1', '选择');
    await next('多题分开回答', /它在等你回答[^]*颜色？[^]*分组？[^]*项目 1 你的回答/);
    msg('项目 1 2'); await next('答漏了不会提交', /有 2 道题/); assert.equal(commands('permit allow').length, 1);
    msg('项目 1 2；1，2'); await next('选项编号转换为答案', /已回答“整理账单”/);
    const json = commands('permit allow').at(-1).find(a => a.startsWith('--input=')).slice(8);
    assert.deepEqual(JSON.parse(json).answers, { '颜色？': '绿', '分组？': '日期、门店' });
    session('work-session', [{ type: 'text', text: '账单已经整理好了。' }]);
    request('Edit', 'approval-c', '补上封面'); await next('第三次申请', /需要你同意（Paseo：整理账单）[^]*补上封面/);
    writeJson(requests, []); await next('电脑上已处理就撤回待审批项', /刚才那一步已经处理了/);
    setTask('work', { lastStatus: 'idle' });
    await next('完成后发最后的回答', /【Paseo：整理账单】[^]*这一轮做完了[^]*账单已经整理好了/);
    msg('项目 2 --请改成 "A B"'); await next('发带空格、双引号的消息', /已发给“封面设计”/);
    assert(commands('send')[0].includes('--prompt=--请改成 "A B"'));
    msg('新任务 --再做一张封面'); await next('沿用最近项目设置', /已在 Paseo 里开了新任务/);
    const run = commands('run')[0]; assert(run.includes('cpr/demo') && run.includes('high') && run.at(-1) === '--再做一张封面');
    await next('短于一次轮询的新任务也有结果', /【Paseo：--再做一张封面】[^]*已生成两张封面/);
    await until('发过消息的原任务也有结果', () => sent.some(m => /【Paseo：封面设计】[^]*已生成两张封面/.test(m.text)), 15);
    assert.equal(sent.filter(m => m.text.includes('已生成两张封面') && m.text.startsWith('【Paseo：')).length, 2);
    console.log('✔ 原任务和新任务分别发一次完成通知，返回顺序不限');
    assert(!asked().length); assert.equal(sent.filter(m => m.text.includes('账单已经整理好了')).length, 1);
  },
  async relay() {
    const rule = { from: GROUP, to: 'filehelper', word: ' ABC ', who: ' 小李 ' };
    const set = relays => save({ ...local, alts: [], groups: [], relays });
    for (const [from, to, reason] of [['filehelper', 'f1', /来源要选/], ['f1', 'f1', /同一个聊天/], [GROUP, 'missing', /不在通讯录/]]) {
      assert.match((await (await set([{ from, to }])).json()).error, reason);
    }
    assert.match((await (await set(Array(31).fill(rule))).json()).error, /最多 30/);
    assert((await set([rule, { ...rule, word: 'abc' }, { from: 'f1', to: 'f4' }])).ok);
    await next('转发规则按备注显示', /消息转发：测试群 → 文件传输助手[^]*周经理 → 表姐/);
    const data = await (await ui('/api/data')).json();
    assert.equal(data.relays[0].who, '小李'); assert.equal(data.relays[0].word, 'ABC');
    const group = (text, extra) => stranger(text, { chat: GROUP, sender_group_nick: '小李', ...extra });
    group('不匹配'); group('abc 错人', { sender_group_nick: '小陈' }); group('abc 自己', { from_self: true });
    group('ＡｂＣ 开会', { msg_id: 'm1' }); group('ＡｂＣ 开会', { msg_id: 'm1' }); group('abc 补充', { msg_id: 'm2' });
    stranger('同意', { chat: 'f1', sender: 'f1' });
    stranger('日报链接', { chat: 'f1', sender: 'f1', kind: 'link', msg_id: 'link-1' });
    await findIn('filehelper', '按人和关键词匹配、合并去重，跳过自己', /^【转自 测试群】\n小李：ＡｂＣ 开会\n小李：abc 补充$/);
    await findIn('f4', '原话注明来源，转到指定好友', /^【转自 周经理】\n同意\n日报链接$/);
    await until('媒体跟随原消息', () => calls.some(c => c.do === 'POST /messages/forward' && c.chat === 'f4' && c.msg_ids === 'link-1'));
    group('abc 取消'); await sleep(150); assert((await set([])).ok); await next('删除转发规则', /消息转发：没有/);
    await quiet('已取消的规则不再发，转来的文字不作为指令', () => group('abc 再试'));
    assert.equal(calls.filter(c => c.do === 'POST /messages/forward').length, 1); assert(!asked().length);
  },
  async exports() {
    const file = async (command, ext) => {
      msg(command); const m = await findIn('filehelper', '导出 ' + ext, new RegExp('^\\[file\\].*\\.' + ext + '$'));
      await findIn('filehelper', '文件发送成功', /已导出成[^]*文件传输助手/);
      return m.data.toString('utf8');
    };
    msg('统计 群'); await next('模糊匹配有多个聊天时先区分', /不止一个/);
    msg('统计 Bob 全部'); const stats = await next('按人统计、跨页汇总', /^【聊天统计】[^]*Bob[^]*我：[^]*最长连着聊了/);
    assert(+stats.match(/共 (\d+) 条/)[1] > 1000);
    msg('统计 发布冲刺群'); await next('群聊排行', /发言的有 \d+ 人，最多的：/);
    const html = await file('导出 Bob Lin (Eng)', 'html');
    assert(html.includes('搜索这份记录') && html.includes('class="m me"') && html.includes('跨页消息1004') && html.includes('八千八'));
    assert(html.includes('&lt;script&gt;') && !html.includes('<script>')); assert.equal(html.match(/跨页消息\d+。/g).length, 1005);
    const csv = await file('导出 Bob 近30天 表格', 'csv');
    assert(csv.startsWith('\ufeff日期,时间,谁,类型,内容')); assert(csv.includes('"\u0027=1+2, ""文本""')); assert(!csv.includes('八千八'));
    const md = await file('导出 Bob 30天 MD', 'md');
    assert(md.includes('**我**') && md.includes('## ') && md.includes('&lt;script&gt;') && !md.includes('八千八'));
    assert(!asked().length); console.log('✔ 三种格式、日期范围、发言人、网页与表格转义，全程未调用 AI');
    // 设置页上的 ChatVault 操作
    const vault = async body => (await ui('/api/vault', body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ acc: 'boss', ...body }) })).json(), dir = path.join(dataDir, 'vault');
    assert(!(await vault({ action: 'block', who: ['wxid_bob'] })).error); assert.deepEqual((await vault()).blocked, ['wxid_bob']);
    next.i = sent.length; msg('统计 Bob 全部'); await next('屏蔽了就查不到', /^(?!【聊天统计】)/);
    assert(!(await vault({ action: 'block', who: [] })).error); msg('统计 Bob 全部'); await next('取消屏蔽又能查', /^【聊天统计】/);
    assert.match((await vault({ action: 'uninstall' })).error, /确认/);
    if (process.env.WX_TEST_VAULT) { // 会真的重装、卸载。程序本体跟着 APPDATA 走，只换 USERPROFILE 会卸掉这台电脑真装的那份
      for (const k of ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) assert(fs.realpathSync.native(process.env[k]).startsWith(fs.realpathSync.native(os.tmpdir()) + path.sep), `${k} 没换成临时文件夹，不跑`);
      const done = async what => { for (let i = 0; i < 180 && !(await vault()).job.done; i++) await sleep(500); const { job } = await vault(); assert(job.done && !job.error, `${what}：${job.step} ${job.error}`); console.log('✔ ' + what); };
      assert(!(await vault({ action: 'upgrade', agree: true })).error); await done('升级完还查得到');
      assert(!(await vault({ action: 'uninstall', agree: true, wipe: true })).error); await done('卸载');
      const s = await vault(); assert(!s.version && !fs.existsSync(path.join(dir, 'decrypted')) && !fs.existsSync(path.join(dir, 'keys.json'))); assert(fs.existsSync(path.join(dir, 'Documents', 'xwechat_files', 'wxid_test_self_de30', 'db_storage', 'sns', '别删我.txt')));
      await next('关掉检索', /历史消息检索/);
    }
  },
};

const portGroups = ['paseoLive','share'];
uiPort = 21800 + (portGroups.includes(only) ? 160 + portGroups.indexOf(only) : Math.max(0, Object.keys(groups).indexOf(only))) + Number(process.env.PORT_ADD || 0);
if (!only) {
  const runs = Object.keys(groups).filter(g => g !== 'view').map(g => new Promise(r => {
    let out = '';
    const c = spawn(process.execPath, [__filename, g]);
    c.stdout.on('data', d => out += d); c.stderr.on('data', d => out += d);
    c.on('close', code => { console.log(`== ${g} ${code ? '失败' : '通过'}\n${out}`); r(code); });
  }));
  Promise.all(runs).then(codes => process.exit(codes.some(Boolean) ? 1 : 0));
} else server.listen(0, '127.0.0.1', async () => {
  const start = {
    settings: { acc: 'boss', alt: { wxid: 'alt', name: '我的小号' }, groups: [{ wxid: GROUP, name: '测试群' }] },
    talks: { sessionId: crypto.randomUUID(), acc: 'boss', alts: [{ wxid: 'alt', name: '我的小号' }], groups: [] },
    admin: { acc: 'boss', alts: [{ wxid: 'alt', name: '我的小号' }], groups: [{ wxid: GROUP, name: '测试群' }] },
    extra: { acc: 'boss', alts: [{ wxid: 'alt', name: '我的小号' }], jobs: [{ key: 'filehelper', text: '交水费', next: Date.now() - 600000 }, { key: 'filehelper', text: '喝水', time: new Date(Date.now() - 7200000).toLocaleTimeString('sv').slice(0, 5), days: [], next: Date.now() - 7200000 }, { key: 'gone', text: '不该发', next: Date.now() - 1000 }].map(j => ({ ...j, reply: j.key, priv: j.key, remind: true })) },
    view: { acc: 'boss', guided: false, quiet: { on: true, from: '23:00', to: '08:00', pass: ['ask', 'job', 'trouble'] }, programs: [{ name: '备份', to: ['filehelper'], pass: false }, { name: 'nas', label: '家里的 NAS', to: ['alt'], pass: true }], notes: { filehelper: ['喝美式，不加糖'] }, jobs: [{ text: '早报', brief: { city: '杭州', weather: true, topics: 'AI', yesterday: true, held: true, feed: true, ideas: true }, time: '08:00', days: [] }, { text: '该交周报了', remind: true, time: '09:30', days: [1, 3] }].map(j => ({ key: 'filehelper', reply: 'filehelper', priv: 'filehelper', next: Date.now() + 7200000, ...j })), alts: [{ wxid: 'alt', name: '我的小号' }, { wxid: 'alt2', name: '小号二' }], groups: [{ wxid: GROUP, name: '测试群' }], admins: ['alt2'], alerts: ['开会', '快递'], anywhere: { private: true, groups: false, prefix: '#' }, chatAi: [{ wxid: GROUP, engine: 'claude', model: 'sonnet', effort: 'low' }] },
    notify: { acc: 'boss', notifyTo: ['alt'], workDir: dataDir, memory: { on: false, dir: '' } },
    desk: { acc: 'boss', workDir: dataDir, memory: { on: false, dir: '' } },
    away: { acc: 'boss', workDir: dataDir, memory: { on: false, dir: '' } },
    safe: { acc: 'boss', alts: [{ wxid: 'alt', name: '我的小号' }], trigger: { prefix: '#', at: true, priv: true }, workDir: dataDir, memory: { on: false, dir: '' } },
    v3: { acc: 'boss', autoNote: { on: true, push: true }, workDir: dataDir, memory: { on: false, dir: path.join(dataDir, 'mem') }, idle: 0.05, sessions: { filehelper: 'old-1' }, sizes: { filehelper: { n: 170000, t: 0 } }, jobs: [{ key: 'filehelper', reply: 'filehelper', priv: 'filehelper', text: '早报', brief: { city: '杭州', weather: true, topics: 'AI', yesterday: true, held: true, feed: true, ideas: true }, time: '08:00', days: [], next: Date.now() + 40000 }] },
    v3real: { acc: 'boss', autoNote: { on: true, push: false }, workDir: dataDir, memory: { on: false, dir: path.join(fs.realpathSync.native(dataDir), 'mem') }, idle: 0.05, compact: 1 },
    v3b: { acc: 'boss', alts: [{ wxid: 'alt', name: '我的小号' }], workDir: dataDir, memory: { on: false, dir: '' }, mode: undefined, talkedAt: { alt: Date.now() - 9 * 3600000 }, sessions: { filehelper: 'old-1', alt: 'old-2' }, sizes: { filehelper: { n: 250000, t: Date.now() } } },
    cue: { acc: 'boss', alts: [{ wxid: 'alt', name: '我的小号' }], trigger: { prefix: '#', at: true }, workDir: dataDir, memory: { on: false, dir: '' } },
    formats: { acc: 'boss', memory: { on: false, dir: '' } },
    auto: { acc: 'boss', alts: [{ wxid: 'alt', name: '我的小号' }], wrap: { prefix: '【AI】', suffix: '\n{模型} · 强度{强度}' }, tts: 'D:\\Remotion', voiced: { alt: true }, memory: { on: true, dir: '' } },
    repeat: { acc: 'boss', jobs: [['f3', '陈师傅装修', '不该发', 0, -600000], ['f0', '林小满', '在吗', 9, 2000], ['f1', '周经理', '红包还没领哦', 3, 9000], ['f4', '表姐', '红包还没领哦', 0, 9000]].map(([to, name, text, done, wait]) => ({ key: 'filehelper', reply: 'filehelper', priv: 'filehelper', text, remind: true, to, toName: `“${name}”`, every: 30, times: 10, done, next: Date.now() + wait })) },
    vault: { acc: 'boss', alts: [{ wxid: 'alt', name: '我的小号' }], admins: ['alt'], vault: { on: true, dir: path.join(dataDir, 'vault') }, memory: { on: false, dir: '' }, workDir: dataDir, jobs: [{ key: 'filehelper', reply: 'filehelper', priv: 'filehelper', text: '早报', brief: { reply: true }, time: '08:00', days: [], next: Date.now() + 5000 }] },
    moments: { acc: 'boss', workDir: dataDir, memory: { on: false, dir: '' } },
    momentsOld: { acc: 'boss', workDir: dataDir, memory: { on: false, dir: '' }, moments: { who: [{ wxid: 'f1', name: '周经理' }, { wxid: 'f4', name: '表姐' }], every: 30 } },
    recall: { acc: 'boss', workDir: dataDir, memory: { on: false, dir: '' } },
    paseo: { ...local, alts: [{ wxid: 'alt', name: '昵称' }, { wxid: 'alt2', name: '过期的备注' }], groups: [{ wxid: GROUP, name: '原群名' }], sessions: { filehelper: 'owner', alt: 'alt1', alt2: 'alt2', [GROUP]: 'group', 'f1|me': 'mine', 'workbuddy:alt': 'skip' } },
    paseoJobs: { ...local, away: 'filehelper' },
    share: { ...local },
    relay: { ...local },
    exports: { ...local, vault: { on: true, dir: path.join(dataDir, 'vault') } },
    flaky: { acc: 'boss', ai: { engine: 'workbuddy', model: '', effort: '' } },
  }[only];
  if (only === 'paseoLive' || (only === 'view' && process.env.WX_TEST_PIPE)) {
    fixture = await require('./local-provider.js').start(dataDir);
    fs.mkdirSync(fakeBin, { recursive: true });
    makeFakePaseo();
  }
  if (!fixture && only !== 'fresh') fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ workDir: 'D:\\Users\\Administrator\\Desktop\\Claude outputs', memory: { on: true, dir: 'D:\\AI-Memory' }, autoNote: { on: false, push: false } /* 不许往真的记忆文件夹里写 */, ai: AI, trigger: { prefix: '#', at: true, priv: false }, mode: 'ask', ...start }));
  if (FAKED) makeFakeClaude();
  if (['paseo', 'paseoJobs'].includes(only)) makeFakePaseo();
  if (only === 'momentsOld') {
    const now = Math.floor(Date.now() / 1000), post = (user_name, ago, content_desc, o) => ({ user_name, create_time: now - ago, content_desc, media: [], ...o }); fs.writeFileSync(path.join(dataDir, 'moments.json'), JSON.stringify({ since: { f1: now - 3600, f4: now - 3600 }, seen: [] }));
    READS['/moments/timeline'] = { fetched: true, items: [post('f1', 60, '新店开张'), post('f2', 90, '没盯他'), post('f4', 120, '', { media: [{}, {}], location: '黄山' }), post('f1', 7200, '两小时前的')] };
  }
  if (['vault', 'exports'].includes(only)) { demoVault(path.join(dataDir, 'vault')); CONTACTS.push({ wxid: 'wxid_alice', nickname: 'Alice', remark: 'Alice Chen (PM)', category: '好友' }, { wxid: 'wxid_bob', nickname: 'Bob', remark: 'Bob Lin (Eng)', category: '好友' }, { wxid: 'demo_team@chatroom', nickname: 'Launch Squad / 发布冲刺群', category: '群聊' }); }
  if (only === 'v3real') { // 照着真的记忆文件夹摆一个空的
    const mem = path.join(dataDir, 'mem'); fs.mkdirSync(path.join(mem, 'memory'), { recursive: true }); fs.writeFileSync(path.join(mem, '索引.md'), '# 索引\n\n每个专题一条，一两句现状，加上专题路径。\n\n## 家里\n\n（还没有）\n'); fs.writeFileSync(path.join(mem, 'memory', 'README.md'), '# 写法\n\n一个专题一个文件：`<专题名>.md`，写清楚日期、根因、关键参数、结果。写完同步更新上一层的 `索引.md`。\n');
  }
  if (only === 'v3') { // 一个用 git 管的记忆文件夹，里面有一份别人没提交的；一开始压缩就很慢
    const mem = path.join(dataDir, 'mem'), git = args => execSync(`git ${args}`, { cwd: mem }); fs.mkdirSync(path.join(mem, 'memory'), { recursive: true }); fs.writeFileSync(path.join(mem, '索引.md'), '# 索引\n');
    git('init -q'); git('config user.email t@example.com'); git('config user.name t'); git('add -A'); git('commit -qm 开始'); fs.writeFileSync(path.join(mem, '别人的.md'), 'x');
    fs.writeFileSync(path.join(fakeBin, 'slow.txt'), ''); fs.writeFileSync(path.join(fakeBin, 'rule-0.txt'), `写今天的早报\n${JSON.stringify('▎天气\n晴')}`);
    fs.writeFileSync(path.join(dataDir, 'stickers.json'), JSON.stringify([{ id: 1, key: 'abc', xml: '<msg><emoji md5="abc"/></msg>', what: '猫猫大笑', tries: 1, t: 1 }]));
  }
  if (only === 'safe') { // 设置写了一半，有备份；用量也坏了，没备份；上次有两件没做完；旧日志里有密码（编的）
    const f = n => path.join(dataDir, n), id = `${Date.now() - 86400000}-abcdef`; fs.renameSync(f('state.json'), f('state.json.bak')); fs.writeFileSync(f('state.json'), '{"acc":"bo'); fs.writeFileSync(f('usage.json'), '');
    fs.writeFileSync(f('doing.json'), JSON.stringify([{ to: 'filehelper', where: '', text: '把三个视频剪好', slot: 'filehelper', id: 'old-1' }, { to: 'filehelper', where: '“我的小号”在群“测试群”里', text: '查天气' }, { to: 'alt', where: '', text: '写首诗' }]));
    fs.mkdirSync(f('步骤日志')); fs.writeFileSync(path.join(f('步骤日志'), `${new Date(Date.now() - 86400000).toLocaleDateString('sv')}.jsonl`), [['收到：me@qq.com 密码@Fake2024x'], ['登录邮箱', "P1='@Fake2024x' node a.js"], ['没写完']].map(([say, raw]) => JSON.stringify({ id, t: 1, say, raw })).join('\n') + '\n{"id":"半');
  }
  if (only === 'view') { // 编一些用量和运行记录，好看出界面的样子
    const day = i => new Date(Date.now() - i * 86400000).toLocaleDateString('sv'), use = n => ({ n, in: n * 21000, out: n * 420 });
    fs.writeFileSync(path.join(dataDir, 'usage.json'), JSON.stringify(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [day(i), i % 6 === 5 ? {} : { filehelper: use(3 + i * 7 % 11), alt: use(1 + i * 5 % 7), [GROUP]: use(1 + i * 3 % 9), 'f1|me': use(1), ...(i % 4 ? {} : { 'workbuddy:filehelper': use(2) }) }]))));
    fs.writeFileSync(path.join(dataDir, 'runs.json'), JSON.stringify(Array.from({ length: 70 }, (_, i) => ({ t: Date.now() - (70 - i) * 5400000, chat: ['文件传输助手', '我的小号', '“我的小号”在群“测试群”里', '大号在周经理的聊天里'][i % 4], ai: 'Claude · 默认模型（Opus 5.6） · 默认强度', ms: 4000 + i * 2700, in: 21000, out: 420, cost: { boot: 2100, think: 2000 + i * 1500, tool: i * 1100, send: 700 }, end: i % 17 === 3 ? 'fail' : i % 23 === 7 ? 'stop' : 'ok', ...(i % 17 === 3 && { error: '这个模型不在会员额度里，要另外买额度' }), ...(i > 67 && { id: `${Date.now() - (70 - i) * 5400000}-00000${i - 60}` }) }))));
    const ago = m => Date.now() - m * 60000, note = (m, kind, text, state, o) => ({ id: `${ago(m)}-n`, t: ago(m), kind, to: 'filehelper', text, state, ...o });
    fs.writeFileSync(path.join(dataDir, 'notices.json'), JSON.stringify([note(300, 'program', '【通知】备份完成，用了 12 分钟', 'sent', { from: '备份' }), note(200, 'program', '【通知】到价了：目标 100', 'failed', { from: '盯盘', to: 'alt', error: '微信没成功（超时）' }), note(90, 'desktop', '【电脑上：写文章】\n这一轮做完了。', 'held'), note(20, 'program', '【通知】没人要的', 'off', { from: '测速', to: '' })]));
    fs.writeFileSync(path.join(dataDir, 'learned.json'), JSON.stringify([{ id: '1-a', t: ago(500), key: 'filehelper', text: '喝美式，不加糖' }, { id: '2-b', t: ago(400), key: 'filehelper', text: '咖啡机漏水是垫圈老化，写在咖啡机.md', files: [], problem: '已经提交在本机，还没推送上去，下次一起推' }]));
    const dir = path.join(dataDir, '步骤日志'), id = JSON.parse(fs.readFileSync(path.join(dataDir, 'runs.json'))).at(-1).id, t = Number(id.split('-')[0]); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, `${new Date(t).toLocaleDateString('sv')}.jsonl`), [['收到：帮我把桌面的视频压缩一下'], ['先回了一句收到'], ['找桌面上的视频', 'ls Desktop/*.mp4'], ['压缩第 1 个视频', 'ffmpeg -i Desktop/a.mp4 -crf 28 a-small.mp4'], ['“压缩第 1 个视频”没做成', 'No such file or directory'], ['中途收到：画质别太低（按这个调整）'], ['做完了，回答：压缩好了，三个都在桌面']].map(([say, raw], i) => JSON.stringify({ id, t: t + i * 7000, say, raw })).join('\n') + '\n');
  }
  // fresh：假装是一台没装 Claude 的新电脑
  const fresh = only === 'fresh' ? { USERPROFILE: dataDir, APPDATA: dataDir, PATH: `${path.dirname(process.execPath)};C:\\Windows\\System32` } : ['notify', 'desk', 'cue', 'safe', 'away', 'v3', 'v3b'].includes(only) ? { USERPROFILE: dataDir } : only === 'bigfile' ? { APPDATA: path.join(dataDir, 'appdata') } : {};
  if (only === 'bigfile') { const d = path.join(dataDir, 'appdata', 'Tencent', 'xwechat', 'config'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'a.ini'), path.join(fs.realpathSync.native(dataDir), '微信存储')); }
  if (only === 'flaky') {
    const bin = path.join(dataDir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin'); fs.mkdirSync(bin, { recursive: true }); fs.writeFileSync(path.join(bin, 'codebuddy'), FAKE);
    Object.assign(fresh, { PATH: `${dataDir};${process.env.PATH}`, FAKE_N: path.join(dataDir, 'n') });
  }
  const port = server.address().port;
  fresh.PASEO_HOME = paseoHome;
  // 同批跑真实联调和离线用例时，只允许显式创建了本机模拟服务商的组使用管道。
  fresh.WX_TEST_PIPE = fixture ? process.env.WX_TEST_PIPE : '';
  if (FAKED || fixture) fresh.USERPROFILE = dataDir;
  if (only === 'exports') fresh.PATH = `${path.join(os.homedir(), '.local', 'bin')};${process.env.PATH}`;
  const bot = spawn(EXE, [], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !(['fresh', 'flaky', 'bigfile'].includes(only) && (only === 'bigfile' ? /^appdata$/i : /^(path|userprofile|appdata)$/i).test(k)))), ...fresh, KPBOT_GATEWAY_URL: `http://127.0.0.1:${port}`, KPBOT_WS_URL: `ws://127.0.0.1:${port}/v1/plugin/events`, KPBOT_HANDSHAKE_CODE: 'x', KPBOT_PLUGIN_ID: 'claude.wechat.helper', KPBOT_INSTANCE_ID: 'default', KPBOT_DATA_DIR: dataDir, KPBOT_UI_PORT: String(uiPort) }, stdio: ['pipe', 'ignore', 'inherit'] });
  let failed = false;
  try {
    await until('启动', () => logs.some(l => l === '已连接，等待消息'));
    await groups[only]();
    const total = sent.length;
    await sleep(10000);
    assert.equal(sent.length, total, `多了消息：${sent.slice(total).map(m => m.text.slice(0, 100)).join('；')}`); console.log('✔ 自己的回复没有触发循环');
    if (only !== 'account') assert(sent.every(m => m.acc_wxid === 'boss'));
    if (!['relay', 'vault', 'moments', 'momentsOld', 'recall', 'warm', 'v3b', 'safe', 'cue', 'notify', 'quote', 'human', 'report', 'repeat', 'notes', 'extra', 'follow', 'v2', 'v2run', 'history', 'alt', 'settings', 'talks', 'admin', 'files', 'receive', 'operate', 'tools', 'risky', 'admins', 'direct', 'model', 'workbuddy', 'account'].includes(only)) { assert(sent.every(m => m.chat === 'filehelper')); console.log('✔ 所有回复只发到文件传输助手'); }
  } catch (e) { failed = true; console.error('✘', e.message); }

  const ps = `(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${bot.pid}' | Where-Object Name -eq 'node.exe').ProcessId`;
  const child = Number(execSync(`powershell -NoProfile -Command "${ps}"`).toString());
  bot.kill();
  await sleep(2000);
  let alive = true;
  try { process.kill(child, 0); } catch { alive = false; }
  if (leftover.some(pid => { try { process.kill(pid, 0); return true; } catch { return false; } })) alive = true;
  if (!child || alive) { failed = true; console.log('✘ 停止应用后有残留进程', child); } else console.log('✔ 停止应用后没有残留进程');
  const real = fs.realpathSync.native(dataDir);
  if (fixture) try { await fixture.close(); } catch(e) { console.error('✘ 联调清理检查：',e.message.slice(0,180)); failed=true; }
  const slug = path.join(real, 'work').replace(/[^a-zA-Z0-9]/g, '-');
  if (!process.env.KEEP) for (const d of [path.join('.claude', 'projects', slug), path.join('.claude', 'projects', slug.replace(/work$/, 'other')), path.join('.codebuddy', 'projects', slug[0].toLowerCase() + slug.slice(2))]) fs.rmSync(path.join(os.homedir(), d), { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
});
