// ChatVault 的安装、升级、取密钥、卸载和屏蔽名单。只有在设置页点了才会动，平时查聊天在 bot.js
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { execFile } = require('child_process');

const WANT = '0.13.0', NAME = 'popcornnn-chatvault-mcp'; // 只装测过的这一版，不自动追最新
const UV = { file: 'packages/ac/d8/0b4fdfb56c79a307237295f8a0f7c64a34d5d1e8c090fab0bc1201cab2a8/uv-0.12.15-py3-none-win_amd64.whl', hash: '39af7d437b6d1f962f11c0b77f891d302ea675a0ebbcfe9792f633d843740a25' };
const HOSTS = ['https://files.pythonhosted.org/', 'https://pypi.tuna.tsinghua.edu.cn/']; // 官方的下不动再用国内镜像
const MIRROR = { UV_DEFAULT_INDEX: 'https://pypi.tuna.tsinghua.edu.cn/simple', UV_PYTHON_INSTALL_MIRROR: 'https://mirror.nju.edu.cn/github-release/astral-sh/python-build-standalone' };
const DATA = ['config.json', 'keys.json', '.keys.json.lock', 'decrypted', 'runtime', 'decoded_images', 'media_export', 'decoded_audio', 'recall-archive.sqlite', 'recall-archive.sqlite-wal', 'recall-archive.sqlite-shm'];

const BIN = () => path.join(os.homedir(), '.local', 'bin');
const lookup = name => [BIN(), ...(process.env.PATH || '').split(';').filter(Boolean)].map(d => path.join(d, name)).find(f => fs.existsSync(f));
const tool = () => lookup('chatvault-mcp.exe');
const configOf = dir => path.join(dir, 'config.json');
const readConfig = dir => JSON.parse(fs.readFileSync(configOf(dir), 'utf8'));
function writeConfig(dir, config) {
  fs.writeFileSync(`${configOf(dir)}.new`, JSON.stringify(config, null, 2));
  fs.renameSync(`${configOf(dir)}.new`, configOf(dir));
}
// 出错只带最后一行；里面万一有密钥样子的长串，盖掉
const run = (exe, args, what, { timeout = 60000, env } = {}) => new Promise((resolve, reject) => execFile(exe, args, { windowsHide: true, timeout, maxBuffer: 2 ** 26, env: { ...process.env, PYTHONUTF8: '1', ...env } }, (e, out, err) => {
  if (!e) return resolve(out);
  const last = String(err).trim().split('\n').at(-1).trim().replace(/[0-9a-f]{32,}/gi, '……').slice(0, 200);
  reject(new Error(`${what}失败：${e.killed ? '等太久了' : last || `退出码 ${e.code}`}`));
}));

let known = {}; // 问一次版本要半秒，文件没变就用上次的
async function version() {
  const exe = tool();
  if (!exe) return '';
  const at = fs.statSync(exe).mtimeMs;
  if (known.exe !== exe || known.at !== at) known = { exe, at, version: (await run(exe, ['--version'], '读取 ChatVault 版本').catch(() => '')).match(/\d+\.\d+\.\d+/)?.[0] || '未知' };
  return known.version;
}

async function getUv() {
  const have = lookup('uv.exe');
  if (have) return have;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-uv-')), file = path.join(tmp, 'uv.zip');
  try {
    let data;
    for (const host of HOSTS) {
      try {
        const res = await fetch(host + UV.file, { signal: AbortSignal.timeout(180000) });
        const got = res.ok && Buffer.from(await res.arrayBuffer());
        if (got && crypto.createHash('sha256').update(got).digest('hex') === UV.hash) { data = got; break; }
      } catch {} // 换下一个地址
    }
    if (!data) throw new Error('下载安装工具 uv 失败，检查网络后再试');
    fs.writeFileSync(file, data);
    await run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', tmp, '*/scripts/uv.exe'], '解压 uv');
    fs.mkdirSync(BIN(), { recursive: true });
    fs.copyFileSync(path.join(tmp, 'uv-0.12.15.data', 'scripts', 'uv.exe'), path.join(BIN(), 'uv.exe'));
    return path.join(BIN(), 'uv.exe');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function checkFree() { // 正在用的程序换不了，硬换会把它弄坏
  const exe = tool();
  if (!exe) return;
  try { fs.closeSync(fs.openSync(exe, 'r+')); } catch { throw new Error('ChatVault 正在被别的程序使用。关掉连着它的程序（例如 Claude Code、Claude 桌面版）再试'); }
}
async function put(want) {
  checkFree();
  const uv = await getUv(), args = ['tool', 'install', '--python', '3.12', `${NAME}==${want}`], env = { UV_TOOL_BIN_DIR: BIN() };
  await run(uv, args, '安装 ChatVault', { timeout: 180000, env }).catch(() => run(uv, args, '安装 ChatVault', { timeout: 900000, env: { ...env, ...MIRROR } }));
  known = {};
}

// 微信把聊天文件存在哪：换过位置的记在它自己的 ini 里，没换过就在“文档”
async function storageOf(acc) {
  const roots = [], list = dir => { try { return fs.readdirSync(dir); } catch { return []; } };
  const ini = path.join(process.env.APPDATA || '', 'Tencent', 'xwechat', 'config');
  for (const name of list(ini).filter(n => n.endsWith('.ini'))) {
    const raw = fs.readFileSync(path.join(ini, name));
    let text; try { text = new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { text = new TextDecoder('gbk').decode(raw); }
    if (path.isAbsolute(text.trim())) roots.push(text.trim());
  }
  const docs = (await run('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', '/v', 'Personal'], '查找文档文件夹').catch(() => '')).match(/REG_\w+\s+(.+)/)?.[1].trim();
  roots.push(docs ? docs.replace(/%(\w+)%/g, (all, k) => process.env[k] || all) : path.join(os.homedir(), 'Documents'));
  const found = [...new Set(roots)].flatMap(r => list(path.join(r, 'xwechat_files')).map(name => ({ name, db: path.join(r, 'xwechat_files', name, 'db_storage') }))).filter(a => fs.existsSync(path.join(a.db, 'message')));
  const mine = found.filter(a => a.name === acc || a.name.startsWith(`${acc}_`)), used = a => fs.statSync(path.join(a.db, 'message')).mtimeMs;
  const one = mine.sort((a, b) => used(b) - used(a))[0] || (found.length === 1 && found[0]);
  if (!one) throw new Error('没找到这个大号在电脑微信里的聊天文件。请先用 4.x 版电脑微信登录它');
  return one.db;
}

async function makeDir(dir) { // 里面会有聊天副本和密钥，只留自己、管理员组和系统能看
  fs.mkdirSync(dir, { recursive: true });
  await run('icacls.exe', [dir, '/inheritance:r', '/grant:r', `${process.env.USERDOMAIN}\\${process.env.USERNAME}:(OI)(CI)F`, '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'], '设置文件夹权限');
}
const command = (dir, args, what, timeout) => run(tool(), [...args, '--config', configOf(dir)], what, { timeout });
const takeKeys = (dir, report) => { report('读取密钥'); const c = readConfig(dir); return command(dir, ['keys', '--method', 'vm', '--output', c.keys_file, '--db-dir', c.db_dir], '读取密钥', 300000); }; // 输出里可能有密钥，不看也不记
async function sync(dir, report) {
  report('同步聊天记录');
  if (/Failed:\s+[1-9]/.test(await command(dir, ['sync', '--core-only'], '同步聊天记录', 1800000))) throw new Error('同步聊天记录失败：密钥对不上，重新取一次密钥再试');
}

async function install({ dir, acc, report }) {
  report('查找微信的聊天文件');
  const db = await storageOf(acc);
  dir = path.resolve(dir || path.join(os.homedir(), 'ChatVault'));
  const had = fs.existsSync(configOf(dir)), old = had ? readConfig(dir) : {};
  if (!had && fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`这个文件夹里有别的文件，请换一个空的：${dir}`);
  if (await version() !== WANT) { report('下载并安装 ChatVault'); await put(WANT); }
  if (!had) { report('创建文件夹'); await makeDir(dir); }
  const at = name => path.join(dir, name), same = old.db_dir && path.resolve(old.db_dir) === path.resolve(db);
  const config = {
    keys_file: at('keys.json'), decrypted_dir: at('decrypted'), runtime_dir: at('runtime'), decoded_image_dir: at('decoded_images'), media_export_dir: at('media_export'), audio_export_dir: at('decoded_audio'),
    recall_archive_path: at('recall-archive.sqlite'), send_api_url: null, excluded_contacts: [], excluded_groups: [], excluded_tags: [], ...old, db_dir: db,
  };
  writeConfig(dir, config);
  // 以前取过密钥就先用着，用不了再取，少读一次微信
  if (same && fs.existsSync(config.keys_file) && await sync(dir, report).then(() => true, () => false)) return dir;
  await takeKeys(dir, report);
  await sync(dir, report);
  return dir;
}
async function upgrade({ report, test }) { // 换上新的查不了，就换回原来那版
  const old = await version();
  report(`升级到 ${WANT}`);
  try { await put(WANT); report('试查一次'); await test(); }
  catch (e) {
    if (await version() === old) throw e;
    report(`退回 ${old}`);
    await put(old);
    throw new Error(`升级没成，已退回 ${old}：${e.message}`);
  }
}
async function rekey({ dir, report }) { await takeKeys(dir, report); await sync(dir, report); }
async function uninstall({ dir, wipe, report }) {
  report('卸载 ChatVault');
  if (tool()) { checkFree(); await run(await getUv(), ['tool', 'uninstall', NAME], '卸载 ChatVault'); known = {}; }
  if (!wipe || !dir || !fs.existsSync(configOf(dir))) return;
  report('删除聊天副本');
  for (const name of DATA) fs.rmSync(path.join(dir, name), { recursive: true, force: true }); // 只删它自己的，文件夹里别的东西不碰
  if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
}

const listed = v => Array.isArray(v) ? v : typeof v === 'string' ? v.split(',').map(s => s.trim()).filter(Boolean) : [];
const blocked = dir => { const c = readConfig(dir); return [...listed(c.excluded_contacts), ...listed(c.excluded_groups)]; };
function block(dir, who) {
  if (!Array.isArray(who) || who.length > 2000 || who.some(w => typeof w !== 'string' || !w.trim() || w.length > 200)) throw new Error('屏蔽名单不对');
  const c = readConfig(dir), groups = listed(c.excluded_groups), isGroup = w => w.endsWith('@chatroom') || groups.includes(w);
  writeConfig(dir, { ...c, excluded_contacts: who.filter(w => !isGroup(w)), excluded_groups: who.filter(isGroup) });
}
const status = async dir => { const ready = !!dir && fs.existsSync(configOf(dir)); return { version: await version(), want: WANT, ready, blocked: ready ? blocked(dir) : [] }; };

module.exports = { tool, status, install, upgrade, rekey, uninstall, block, storageOf, version, WANT };
