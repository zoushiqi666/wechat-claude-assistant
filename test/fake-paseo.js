// 由测试复制到临时的 Paseo 安装目录。只接受模拟环境，不调用外部程序。
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert');
const root = process.env.PASEO_HOME;
assert(root && fs.existsSync(path.join(root, 'fixture')));
assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1');
assert(!process.env.PASEO_AGENT_ID && !process.env.KPBOT_DATA_DIR);
const [mode, cli, ...args] = process.argv.slice(2);
assert.equal(mode, 'node-script'); assert(cli.endsWith('index.js'));
assert(args.includes('--json'));
const val = k => args.find(s => s.startsWith(k + '='))?.slice(k.length + 1) ?? (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const cmd = args.slice(0, args.indexOf('--json')).join(' '), id = args.at(-1);
const file = id => path.join(root, 'agents', 'aa', id + '.json');
const read = f => JSON.parse(fs.readFileSync(f, 'utf8')), save = (f, value) => fs.writeFileSync(f, JSON.stringify(value));
const askFile = path.join(root, 'asks.json');
const create = (agentId, sessionId, props) => {
  save(file(agentId), { id: agentId, provider: 'claude', cwd: val('--cwd'), persistence: { sessionId }, lastStatus: 'idle', lastActivityAt: new Date().toISOString(), ...props });
  return { agentId };
};
let answer = {};
switch (cmd) {
  case 'status':
    answer = process.env.WX_TEST_PIPE ? { connectedDaemon: 'reachable', ownerEndpoint: process.env.WX_TEST_PIPE } : { connectedDaemon: 'unreachable' };
    break;
  case 'agent open':
    answer = { agentId: id };
    break;
  case 'import':
    assert.equal(val('--provider'), 'claude');
    assert(val('--label').startsWith('wechat='));
    answer = create('wx-' + id, id, { labels: { wechat: val('--label').slice(7) } });
    break;
  case 'agent update':
    save(file(id), { ...read(file(id)), title: val('--name') });
    break;
  case 'archive':
    save(file(id), { ...read(file(id)), archivedAt: new Date().toISOString() });
    break;
  case 'agent reload':
    assert(read(file(id)));
    break;
  case 'permit ls':
    answer = read(askFile);
    break;
  case 'permit allow':
  case 'permit deny': {
    const list = read(askFile), ask = list.find(a => a.id === id && a.agentId === args.at(-2));
    assert(ask, '请求已过期');
    save(askFile, list.filter(a => a !== ask));
    break;
  }
  case 'send':
    assert(args.includes('--no-wait') && val('--prompt') && read(file(id)));
    break;
  case 'run':
    assert(args.includes('--no-wait') && args.at(-2) === '--');
    answer = create('new-task', 'external-session', { title: val('--title'), provider: val('--provider').split('/')[0] });
    break;
  case 'logs':
    answer = { items: [{ type: 'assistant_message', text: '已生成两张封面。' }] };
    break;
  default: throw new Error('意外的命令：' + cmd);
}
fs.appendFileSync(path.join(root, 'commands.jsonl'), JSON.stringify({ cmd, args }) + '\n');
console.log(JSON.stringify(answer));
