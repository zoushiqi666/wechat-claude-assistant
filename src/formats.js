// 自定义模型的接口格式。Claude Code 只会说 Anthropic 的格式，别的格式在这里来回转换：请求换成对方的，回答再换回来
const crypto = require('node:crypto');
const FORMATS = { anthropic: 'Claude', openai: 'OpenAI', responses: 'OpenAI Responses', gemini: 'Gemini' };

// 用户填的地址五花八门，收拾成统一的开头
function cleanUrl(format, url) {
  url = url.trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
  if (format === 'auto') return url; // 试出是哪种再整理
  if (format === 'anthropic') return url.replace(/\/v1(\/messages|\/models)?$/, '');
  if (format === 'gemini') return url.replace(/\/v1(beta)?(\/models.*)?$/, '');
  url = url.replace(/\/(chat\/completions|responses|models)$/, '');
  return /\/v\d+[a-z]*(\/openai)?$/.test(url) ? url : `${url}/v1`; // 智谱是 /v4，Gemini 的兼容地址是 /v1beta/openai
}
const authOf = (format, key) => format === 'gemini' ? { 'x-goog-api-key': key } : { Authorization: `Bearer ${key}`, ...(format === 'anthropic' && { 'x-api-key': key, 'anthropic-version': '2023-06-01' }) };

// ---------- 读模型列表 ----------
const LISTS = { 'dashscope.aliyuncs.com': '/compatible-mode/v1/models', 'open.bigmodel.cn': '/api/paas/v4/models' }; // 这两家的 Claude 格式地址下面没有列表
async function fetchModels({ format, url, key }) {
  if (format === 'auto') { // 都读一遍，按最像的顺序取第一个读到的
    const all = await Promise.allSettled(likely(url).map(f => fetchModels({ format: f, url: cleanUrl(f, url), key })));
    const hit = all.find(r => r.status === 'fulfilled');
    if (hit) return hit.value;
    throw (all.find(r => r.reason.message.includes('密钥')) || all[0]).reason;
  }
  const { origin, hostname } = new URL(url);
  const places = format === 'gemini' ? [`${url}/v1beta/models?pageSize=1000`] : format !== 'anthropic' ? [`${url}/models`]
    : LISTS[hostname] ? [origin + LISTS[hostname]] : [...new Set([`${url}/v1/models`, `${url.replace(/\/anthropic$/, '')}/v1/models`])];
  let refused, offline;
  for (const place of places) {
    const r = await fetch(place, { headers: authOf(format, key), redirect: 'error', signal: AbortSignal.timeout(15000) }).catch(() => { offline = true; });
    if ([401, 403].includes(r?.status)) refused = true;
    const body = r?.ok && await r.json().catch(() => null), list = body?.data || body?.models;
    if (!Array.isArray(list)) continue;
    const names = list.filter(m => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent')).map(m => String(m.id || m.name || '').replace(/^models\//, '')).filter(Boolean);
    if (names.length) return [...new Set(names)].sort();
  }
  throw new Error(refused ? '没读到模型列表：密钥不对，或者没有权限' : offline ? '没读到模型列表：连不上这个接口地址' : '没读到模型列表：地址或格式不对，或者这家不提供。可以直接打模型名');
}

// ---------- 请求：Anthropic 格式 → 中间的样子 → 对方的格式 ----------
const blocksOf = c => typeof c === 'string' ? [{ type: 'text', text: c }] : c || [];
const textOf = c => blocksOf(c).filter(b => b.type === 'text').map(b => b.text).join('\n');
const partOf = b => b.type === 'text' ? { text: b.text } : b.type === 'image' && b.source?.data ? { mime: b.source.media_type, data: b.source.data } : { text: `（这里有一个附件，类型是 ${b.type}，这种接口格式传不过去）` };
// [{ role 'user', parts }, { role 'assistant', text, think, calls [{ id, name, input }] }, { role 'tool', id, name, text }]
function unpack(messages) {
  const list = [], names = new Map();
  for (const { role, content } of messages) {
    const all = blocksOf(content);
    if (role === 'assistant') {
      const calls = all.filter(b => b.type === 'tool_use');
      for (const c of calls) names.set(c.id, c.name);
      list.push({ role, text: textOf(all), think: all.filter(b => b.type === 'thinking').map(b => b.thinking).join('\n'), calls });
      continue;
    }
    const rest = []; // 工具结果里的图片，多数接口只收文字，挪到后面当用户发的图
    for (const b of all.filter(b => b.type === 'tool_result')) {
      const inner = blocksOf(b.content);
      list.push({ role: 'tool', id: b.tool_use_id, name: names.get(b.tool_use_id), text: `${b.is_error ? '出错了：' : ''}${textOf(inner)}` || '（没有文字内容）' });
      rest.push(...inner.filter(p => p.type !== 'text'));
    }
    const parts = [...rest, ...all.filter(b => b.type !== 'tool_result')].map(partOf);
    if (list.at(-1)?.role === 'user') list.at(-1).parts.push(...parts); // 有的模型要求一问一答，连着的几条并成一条
    else if (parts.length) list.push({ role: 'user', parts });
  }
  return list;
}

const kept = new Map(); // 工具编号 → 对方要求下次原样带回去的东西（Gemini 的签名），只在内存里
function keep(id, value) { kept.set(id, value); if (kept.size > 5000) kept.delete(kept.keys().next().value); }
const dataUrl = p => `data:${p.mime};base64,${p.data}`;

const REQUEST = {
  openai: ({ model, system, list, tools, effort }) => ['/chat/completions', {
    model, ...(effort && { reasoning_effort: effort }), stream: true, stream_options: { include_usage: true }, // 不写最多回答多长：各家上限和叫法不一样，写了反而报错
    messages: [...(system ? [{ role: 'system', content: system }] : []), ...list.map(m => m.role === 'tool' ? { role: 'tool', tool_call_id: m.id, content: m.text }
      : m.role === 'user' ? { role: 'user', content: m.parts.every(p => !p.data) ? m.parts.map(p => p.text).join('\n') : m.parts.map(p => p.data ? { type: 'image_url', image_url: { url: dataUrl(p) } } : { type: 'text', text: p.text }) }
      : { role: 'assistant', content: m.text || (m.calls.length ? null : ''), ...(m.think && { reasoning_content: m.think }), // DeepSeek、Kimi 用工具时，想的内容不带回去会报错
        ...(m.calls.length && { tool_calls: m.calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) }, ...kept.get(c.id) })) }) })],
    ...(tools.length && { tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })) }),
  }],
  responses: ({ model, system, list, tools, effort }) => ['/responses', {
    model, ...(effort && { reasoning: { effort } }), stream: true, store: false, ...(system && { instructions: system }),
    input: list.flatMap(m => m.role === 'tool' ? [{ type: 'function_call_output', call_id: m.id, output: m.text }]
      : m.role === 'user' ? [{ role: 'user', content: m.parts.map(p => p.data ? { type: 'input_image', image_url: dataUrl(p) } : { type: 'input_text', text: p.text }) }]
      : [...(m.text ? [{ role: 'assistant', content: m.text }] : []), ...m.calls.map(c => ({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.input) }))]),
    ...(tools.length && { tools: tools.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.input_schema, strict: false })) }),
  }],
  gemini: ({ model, system, list, tools, effort }) => {
    const contents = [];
    for (const m of list) {
      const role = m.role === 'assistant' ? 'model' : 'user';
      const parts = m.role === 'tool' ? [{ functionResponse: { ...(kept.get(m.id)?.id && { id: m.id }), name: m.name || 'tool', response: { result: m.text } } }]
        : m.role === 'user' ? m.parts.map(p => p.data ? { inlineData: { mimeType: p.mime, data: p.data } } : { text: p.text })
        : [...(m.text ? [{ text: m.text }] : []), ...m.calls.map(c => { // 重启过，签名没了，就用官方给的“跳过检查”
          const k = kept.get(c.id) || { sign: 'skip_thought_signature_validator' };
          return { functionCall: { ...(k.id && { id: c.id }), name: c.name, args: c.input }, ...(k.sign && { thoughtSignature: k.sign }) };
        })];
      if (!parts.length) continue;
      if (contents.at(-1)?.role === role) contents.at(-1).parts.push(...parts); else contents.push({ role, parts }); // 同时用几个工具，结果要放在一条里
    }
    return [`/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      contents, ...(effort && { generationConfig: { thinkingConfig: { thinkingLevel: effort } } }), ...(system && { systemInstruction: { parts: [{ text: system }] } }),
      ...(tools.length && { tools: [{ functionDeclarations: tools.map(({ name, description, input_schema: { $schema, ...parametersJsonSchema } }) => ({ name, description, parametersJsonSchema })) }] }),
    }];
  },
};

// ---------- 回答：对方的格式 → { text, think, calls [{ id, name, args }], full 写满了被截断, in, cached, out } ----------
async function* eventsOf(res) { // 一段一段来的，或者一次给完的，都认
  if (!/event-stream/.test(res.headers.get('content-type'))) {
    const body = await res.json().catch(() => { throw new Error('404 接口地址不对，返回的不是 AI 的回答'); });
    yield* [body].flat();
    return;
  }
  const decoder = new TextDecoder();
  let left = '';
  const read = function* (lines) { for (const l of lines) { const d = l.startsWith('data:') && l.slice(5).trim(); if (d && d !== '[DONE]') yield JSON.parse(d); } };
  for await (const part of res.body) {
    const lines = (left + decoder.decode(part, { stream: true })).split(/\r?\n/);
    left = lines.pop();
    yield* read(lines);
  }
  yield* read([left + decoder.decode()]);
}
const check = e => { if (e.error) throw new Error(e.error.message || JSON.stringify(e.error)); };

const ANSWER = {
  async openai(events) {
    const a = { text: '', think: '', calls: [] };
    for await (const e of events) {
      check(e);
      if (e.usage) { a.cached = e.usage.prompt_tokens_details?.cached_tokens || 0; a.in = (e.usage.prompt_tokens || 0) - a.cached; a.out = e.usage.completion_tokens; }
      const choice = e.choices?.[0], d = choice?.delta || choice?.message;
      if (choice?.finish_reason === 'length') a.full = true;
      if (!d) continue;
      a.text += d.content || '';
      a.think += d.reasoning_content || d.reasoning || '';
      for (const t of d.tool_calls || []) {
        let i = t.index ?? a.calls.length;
        if (t.id && a.calls[i]?.id && a.calls[i].id !== t.id) i = a.calls.length; // 有的中转站每个都写第 0 个
        const c = a.calls[i] ||= { id: t.id, name: '', args: '' };
        c.name ||= t.function?.name || '';
        c.args += t.function?.arguments || '';
        if (t.extra_content) c.keep = { extra_content: t.extra_content };
      }
    }
    a.text = a.text.replace(/^\s*<think>[^]*?<\/think>\s*/, ''); // 有的把想的内容混在回答里
    return a;
  },
  async responses(events) {
    const a = { text: '', calls: [] };
    let items = [], streamed = '';
    for await (const e of events) {
      const r = e.response || (e.object === 'response' ? e : null);
      if (e.type === 'error') throw new Error(e.message || e.error?.message || '出错了');
      if (r) check(r); else check(e);
      if (e.type === 'response.failed' || ['failed', 'cancelled'].includes(r?.status)) throw new Error('服务商未完成本次请求');
      if (e.type === 'response.output_item.done') items.push(e.item);
      if (e.type === 'response.output_text.delta' && typeof e.delta === 'string') streamed += e.delta;
      if (r?.usage) { a.cached = r.usage.input_tokens_details?.cached_tokens || 0; a.in = r.usage.input_tokens - a.cached; a.out = r.usage.output_tokens; }
      if (r?.status === 'incomplete') a.full = true;
      if (!items.length && r?.output?.length) items = r.output;
    }
    a.text = items.filter(i => i.type === 'message').flatMap(i => i.content || []).map(c => c.text || c.refusal || '').join('') || streamed;
    a.calls = items.filter(i => i.type === 'function_call').map(i => ({ id: i.call_id, name: i.name, args: i.arguments }));
    return a;
  },
  async gemini(events) {
    const a = { text: '', calls: [] };
    for await (const e of events) {
      check(e);
      if (e.promptFeedback?.blockReason) throw new Error(`400 Gemini 不肯回答：${e.promptFeedback.blockReason}`);
      const u = e.usageMetadata, choice = e.candidates?.[0];
      if (u) { a.cached = u.cachedContentTokenCount || 0; a.in = (u.promptTokenCount || 0) - a.cached; a.out = (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0); }
      if (choice?.finishReason === 'MAX_TOKENS') a.full = true;
      for (const p of choice?.content?.parts || []) {
        if (p.functionCall) a.calls.push({ id: p.functionCall.id, name: p.functionCall.name, args: JSON.stringify(p.functionCall.args || {}), keep: { id: !!p.functionCall.id, sign: p.thoughtSignature } });
        else if (p.text && !p.thought) a.text += p.text;
      }
    }
    return a;
  },
};

function pack(a) { // 换回 Anthropic 的内容块
  const content = [];
  if (a.think) content.push({ type: 'thinking', thinking: a.think, signature: 'local' });
  if (a.text) content.push({ type: 'text', text: a.text });
  const calls = a.calls.filter(c => c?.name);
  for (const c of calls) {
    const id = c.id || `call_${crypto.randomBytes(9).toString('hex')}`;
    if (c.keep) keep(id, c.keep);
    let input = {};
    try { input = JSON.parse(c.args || '{}'); } catch { /* 写坏了就当没写，它看到缺参数会重来 */ }
    content.push({ type: 'tool_use', id, name: c.name, input });
  }
  if (!a.text && !calls.length) content.push({ type: 'text', text: '（做完了，没有文字回复）' });
  return { content, stop_reason: calls.length ? 'tool_use' : a.full ? 'max_tokens' : 'end_turn', usage: { input_tokens: a.in || 0, cache_read_input_tokens: a.cached || 0, cache_creation_input_tokens: 0, output_tokens: a.out || 0 } };
}

// Claude Code 发来一次请求：转给对方，等它答完再换回来。url 是去掉暗号以后的部分
async function convert({ format, url: base, key, model, effort }, req, res, url, raw) {
  const json = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  const fail = (status, message) => json(status, { type: 'error', error: { type: 'api_error', message: String(message).slice(0, 1000) } });
  if (req.method !== 'POST' || !/^\/v1\/messages(\/count_tokens)?(\?|$)/.test(url)) return json(404, {});
  if (url.includes('count_tokens')) return json(200, { input_tokens: Math.ceil(raw.length / 3) }); // 估个大概
  const body = JSON.parse(raw);
  // Paseo 的自定义 Claude 格式也通过回环网关，真实密钥仅在转发时加入。
  if (format === 'anthropic') {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const headers = { 'Content-Type': 'application/json', ...authOf(format, key) };
      if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta'];
      const upstream = await fetch(base + '/v1/messages', { method: 'POST', headers, body: JSON.stringify({ ...body, model }), redirect: 'error', signal: controller.signal });
      if (!upstream.ok) { await upstream.body?.cancel(); return fail(upstream.status, '上游 Claude 接口返回 ' + upstream.status); }
      res.writeHead(200, { 'Content-Type': upstream.headers.get('content-type') || 'application/json' });
      for await (const data of upstream.body) res.write(data);
      return res.end();
    } catch { return res.headersSent ? res.destroy() : fail(502, 'Claude 接口连接中断'); }
  }
  const tools = (body.tools || []).filter(t => t.input_schema);
  if (tools.length < (body.tools || []).length) return fail(400, '这种接口格式不带联网搜索');
  const system = blocksOf(body.system).map(b => b.text).filter(t => t && !t.startsWith('x-anthropic-billing-header')).join('\n\n');
  const [place, ask] = REQUEST[format]({ model, system, list: unpack(body.messages), tools, effort });
  const stop = new AbortController();
  res.on('close', () => stop.abort()); // 主人叫停了，那边也别再答
  let up;
  try {
    up = await fetch(base + place, { method: 'POST', headers: { 'Content-Type': 'application/json', ...authOf(format, key) }, body: JSON.stringify(ask), redirect: 'error', signal: stop.signal });
  } catch (e) { return stop.signal.aborted ? undefined : fail(502, `连不上：fetch failed ${e.cause?.code || e.message}`); }
  if (!up.ok) return fail(up.status, await up.text().catch(() => ''));

  const head = { id: `msg_${crypto.randomBytes(9).toString('hex')}`, type: 'message', role: 'assistant', model, stop_sequence: null };
  if (!body.stream) {
    try { return json(200, { ...head, ...pack(await ANSWER[format](eventsOf(up))) }); } catch (e) { return fail(400, e.message); }
  }
  const send = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  send('message_start', { message: { ...head, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  const alive = setInterval(() => send('ping', {}), 10000); // 想得久时，免得那头以为断了
  try {
    const { content, stop_reason, usage } = pack(await ANSWER[format](eventsOf(up)));
    content.forEach((b, index) => {
      const [empty, ...deltas] = b.type === 'text' ? [{ type: 'text', text: '' }, { type: 'text_delta', text: b.text }]
        : b.type === 'thinking' ? [{ type: 'thinking', thinking: '', signature: '' }, { type: 'thinking_delta', thinking: b.thinking }, { type: 'signature_delta', signature: b.signature }]
        : [{ ...b, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(b.input) }];
      send('content_block_start', { index, content_block: empty });
      for (const delta of deltas) send('content_block_delta', { index, delta });
      send('content_block_stop', { index });
    });
    send('message_delta', { delta: { stop_reason, stop_sequence: null }, usage });
    send('message_stop', {});
  } catch (e) { if (!stop.signal.aborted) send('error', { error: { type: 'api_error', message: e.message.slice(0, 1000) } }); }
  clearInterval(alive);
  res.end();
}

// ---------- 自动选择格式 ----------
// 四种都有可能，从地址和模型名看最像哪种，排在最前面先试
function likely(url, model = '') {
  const first = /\/anthropic(\/|$)|\/messages$|\/\/api\.meta\.ai/.test(url) ? 'anthropic' : /\/responses$|\/\/api\.openai\.com/.test(url) ? 'responses'
    : /\/chat\/completions$|\/openai$|\/compatible-mode\/|\/paas\//.test(url) ? 'openai' : /googleapis\.com|\/v1beta(\/|$)/.test(url) ? 'gemini'
    : /claude/i.test(model) ? 'anthropic' : /gemini/i.test(model) ? 'gemini' : 'openai';
  return [...new Set([first, 'openai', 'anthropic', 'responses', 'gemini'])];
}
// 挨个发一句短的，带上一个工具（不支持工具的干不了活），第一个答得出来的就是。返回 { format, url }
async function detect({ url, key, model }) {
  const text = '只回复：好', tools = [{ name: 'noop', description: '试用的，不要用', input_schema: { type: 'object', properties: {} } }], errors = [];
  for (const format of likely(url, model)) {
    const base = cleanUrl(format, url);
    try {
      const [place, body] = format === 'anthropic' ? ['/v1/messages', { model, max_tokens: 1024, tools, messages: [{ role: 'user', content: text }] }] : REQUEST[format]({ model, system: '', list: [{ role: 'user', parts: [{ text }] }], tools });
      const headers = { 'Content-Type': 'application/json', ...(format === 'anthropic' ? { Authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01' } : authOf(format, key)) }; // 和 Claude Code 发的一样
      const res = await fetch(base + place, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 500)}`);
      const a = format === 'anthropic' ? await res.json() : await ANSWER[format](eventsOf(res));
      if (format === 'anthropic' ? a.type === 'message' : a.text || a.think || a.calls.length) return { format, url: base };
      throw new Error('404 答的不是这种格式');
    } catch (e) { errors.push(e.message); }
  }
  throw new Error(errors.find(e => !/^40[45]\b/.test(e)) || errors[0]); // 地址不存在的不说明问题，先说别的原因
}

module.exports = { FORMATS, cleanUrl, fetchModels, detect, convert };
