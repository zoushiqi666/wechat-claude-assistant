const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
// 主目录换成临时文件夹，不碰这台电脑上装好的 ChatVault
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-')), real = { USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA, PATH: process.env.PATH };
Object.assign(process.env, { USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), PATH: 'C:\\Windows\\System32' });
const vault = require('../src/vault.js');
test.after(() => { Object.assign(process.env, real); fs.rmSync(home, { recursive: true, force: true }); });
const put = (file, text = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };

test('按大号找微信的聊天文件：换过位置的也认，几个文件夹时取最近用的', async () => {
  const root = path.join(home, '微信 数据'), ini = path.join(process.env.APPDATA, 'Tencent', 'xwechat', 'config', 'a.ini');
  const db = name => path.join(root, 'xwechat_files', name, 'db_storage');
  put(ini, root);
  for (const name of ['wxid_boss_1a2b', 'wxid_boss_3c4d', 'wxid_bossy_9999']) fs.mkdirSync(path.join(db(name), 'message'), { recursive: true });
  fs.utimesSync(path.join(db('wxid_boss_1a2b'), 'message'), 1, 1);
  assert.equal(await vault.storageOf('wxid_boss'), db('wxid_boss_3c4d'));
  await assert.rejects(vault.storageOf('wxid_nobody'), /没找到这个大号/);
});
test('屏蔽名单：群和人分开存，别的设置不动；名单不对就不写', async () => {
  const dir = path.join(home, '库'), config = path.join(dir, 'config.json'), read = () => JSON.parse(fs.readFileSync(config, 'utf8'));
  put(config, JSON.stringify({ db_dir: 'D:\\原来的', excluded_contacts: '张三, 李四', excluded_groups: ['老群名'] }));
  assert.deepEqual((await vault.status(dir)).blocked, ['张三', '李四', '老群名']);
  vault.block(dir, ['张三', '老群名', '123@chatroom']);
  assert.deepEqual(read(), { db_dir: 'D:\\原来的', excluded_contacts: ['张三'], excluded_groups: ['老群名', '123@chatroom'] });
  for (const bad of ['张三', [''], [1]]) assert.throws(() => vault.block(dir, bad), /屏蔽名单不对/);
  assert.deepEqual(read().excluded_contacts, ['张三']);
});
test('卸载：不勾就留着副本；勾了也只删它自己的，不碰微信原文件和文件夹里别的东西', async () => {
  const dir = path.join(home, '库2'), origin = put(path.join(home, '微信原文件', 'sns.db')), mine = put(path.join(dir, '我的笔记.txt'));
  put(path.join(dir, 'config.json'), '{}'); put(path.join(dir, 'keys.json')); put(path.join(dir, 'decrypted', 'message', 'a.db'));
  fs.symlinkSync(path.dirname(origin), path.join(dir, 'decrypted', 'sns'), 'junction');
  const steps = [], report = s => steps.push(s);
  await vault.uninstall({ dir, wipe: false, report }); assert(fs.existsSync(path.join(dir, 'keys.json')));
  await vault.uninstall({ dir, wipe: true, report });
  assert.deepEqual(fs.readdirSync(dir), ['我的笔记.txt']); assert(fs.existsSync(mine)); assert(fs.existsSync(origin));
  assert.deepEqual(steps, ['卸载 ChatVault', '卸载 ChatVault', '删除聊天副本']);
});
