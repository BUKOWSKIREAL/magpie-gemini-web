import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { stripCites, CiteFilter, citeStream, citeJSON, dropLateReasoning } from '../lib/cite.mjs';
import { forward, settings } from '../lib/backend.mjs';

const REPLY = '已将网页保存到本地，并在默认浏览器中打开了预览[cite: 1]：\n\n- **路径**：`/tmp/a.html` [cite: 1, 2]\n- [cite_start]按钮可随时切换[cite: 3]。';
const CLEAN = '已将网页保存到本地，并在默认浏览器中打开了预览：\n\n- **路径**：`/tmp/a.html`\n- 按钮可随时切换。';

function chunk(delta, extra = {}) {
  return { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gemini-4-argon', choices: [{ index: 0, delta, ...extra }] };
}

function sse(events) {
  return events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
}

// streamOf is a body giving text in pieces of the given sizes, the last one taking the rest.
function streamOf(text, sizes) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      let at = 0;
      for (const n of sizes) {
        if (at >= bytes.length) break;
        controller.enqueue(bytes.slice(at, at + n));
        at += n;
      }
      if (at < bytes.length) controller.enqueue(bytes.slice(at));
      controller.close();
    }
  });
}

function parseEvents(text) {
  // an SSE comment goes on as it came, kept as its text
  return text.split('\n\n').filter(Boolean).map(e => (e.startsWith(':') ? e : e.replace(/^data: /, '')))
    .map(d => (d === '[DONE]' || d.startsWith(':') ? d : JSON.parse(d)));
}

async function readEvents(body) {
  return parseEvents(await new Response(body).text());
}

async function textOf(body) {
  return new Response(body).text();
}

function textAt(events, index, field) {
  let out = '';
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    for (const choice of event.choices ?? []) {
      if ((choice?.index ?? 0) !== index) continue;
      const value = choice.delta?.[field];
      if (typeof value === 'string') out += value;
    }
  }
  return out;
}

function deltaFields(events) {
  const fields = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    for (const choice of event.choices ?? []) {
      for (const field of ['reasoning_content', 'reasoning', 'content']) {
        if (typeof choice?.delta?.[field] === 'string') fields.push(field);
      }
    }
  }
  return fields;
}

const joined = (events, pick) => events.filter(e => typeof e === 'object').map(pick).filter(v => v !== undefined).join('');

describe('29. Gemini citation markers are taken out of replies', () => {
  it('strips [cite: n], [cite: n, m], [cite_start] and [cite_end], with the blanks before a [cite: n]', () => {
    assert.equal(stripCites(REPLY), CLEAN);
    assert.equal(stripCites('a[cite:12]b [cite_end]c'), 'ab c');
    assert.equal(stripCites('see [1] and [citation] and [cite: x]'), 'see [1] and [citation] and [cite: x]');
    assert.equal(stripCites(null), null);
  });

  it('strips markers split across streamed pieces at every point', () => {
    for (let cut = 0; cut <= REPLY.length; cut++) {
      for (let cut2 = cut; cut2 <= REPLY.length; cut2 += 7) {
        const f = new CiteFilter();
        const out = f.push(REPLY.slice(0, cut)) + f.push(REPLY.slice(cut, cut2)) + f.push(REPLY.slice(cut2)) + f.flush();
        assert.equal(out, CLEAN, `cut at ${cut} and ${cut2}`);
      }
    }
  });

  it('gives back an unfinished marker-looking end when the stream stops', () => {
    const f = new CiteFilter();
    assert.equal(f.push('array[ci'), 'array');
    assert.equal(f.flush(), '[ci');
    assert.equal(f.push('x[') + f.push('0]'), 'x[0]');
  });

  it('strips an SSE stream, the markers split across events and bytes, and keeps other events', async () => {
    const pieces = ['已将网页保存', '到本地，并在默认浏览器中打开了预览[ci', 'te: 1]：\n\n- **路径**：`/tmp/a.html` [', 'cite: 1, 2]\n- [cite_', 'start]按钮可随时切换[cite: 3', ']。'];
    const text = sse([
      chunk({ role: 'assistant', reasoning_content: '想一想[cite: 1]' }),
      ...pieces.map(p => chunk({ content: p })),
      chunk({ tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'write', arguments: '{"text":"hi[cite' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: ': 1]"}' } }] }),
      { id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 3 } },
      '[DONE]'
    ]) + ': keep-alive\n\n';
    for (const sizes of [[text.length], [1, 2, 3, 5, 8, 13, 21, 34, 55, 89], Array(400).fill(3)]) {
      const events = await readEvents(citeStream(streamOf(text, sizes)));
      assert.equal(joined(events, e => e.choices?.[0]?.delta?.content), CLEAN);
      assert.equal(joined(events, e => e.choices?.[0]?.delta?.reasoning_content), '想一想');
      assert.equal(joined(events, e => e.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments), '{"text":"hi"}');
      assert.equal(events.find(e => e?.usage)?.usage.total_tokens, 3);
      assert.deepEqual(events.slice(-2), ['[DONE]', ': keep-alive']);
    }
  });

  it('puts what it holds in the chunk that finishes the choice, not after it', async () => {
    const text = sse([
      chunk({ content: 'see a[ci' }),
      chunk({ tool_calls: [{ index: 0, id: 't1', function: { name: 'w', arguments: '{"x":"[' } }] }),
      chunk({}, { finish_reason: 'tool_calls' }),
      '[DONE]'
    ]);
    const events = await readEvents(citeStream(streamOf(text, [text.length])));
    const finish = events.findIndex(e => e?.choices?.[0]?.finish_reason);
    assert.equal(finish, events.length - 2);
    assert.equal(events[finish].choices[0].delta.content, '[ci');
    assert.equal(events[finish].choices[0].delta.tool_calls[0].function.arguments, '[');
    assert.equal(joined(events, e => e.choices?.[0]?.delta?.content), 'see a[ci');
  });

  it('sends what it holds when a stream ends without a finish', async () => {
    const events = await readEvents(citeStream(streamOf(sse([chunk({ content: 'x = a[ci' })]), [5])));
    assert.equal(joined(events, e => e.choices?.[0]?.delta?.content), 'x = a[ci');
  });

  it('strips a whole reply and leaves what is not JSON alone', () => {
    const body = JSON.parse(citeJSON(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: REPLY, reasoning_content: 'r[cite: 2]', tool_calls: [{ function: { name: 'w', arguments: '{"a":"b[cite: 1]"}' } }] } }]
    })));
    assert.equal(body.choices[0].message.content, CLEAN);
    assert.equal(body.choices[0].message.reasoning_content, 'r');
    assert.equal(body.choices[0].message.tool_calls[0].function.arguments, '{"a":"b"}');
    assert.equal(citeJSON('not json [cite: 1]'), 'not json [cite: 1]');
  });

  describe('through forward()', () => {
    let server;
    let handler;
    let baseURL;

    before(async () => {
      server = http.createServer((req, res) => handler(req, res));
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      baseURL = `http://127.0.0.1:${server.address().port}/v1`;
    });

    after(() => new Promise(resolve => server.close(resolve)));

    const ask = (stream, options = {}) => forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-4-argon', stream, messages: [{ role: 'user', content: 'hi' }] })
    }, async () => ({ type: 'api', key: 'k', metadata: { baseURL } }), settings({ baseURL, ...options }));

    it('strips a streamed and a whole reply, and leaves an error as it came', async () => {
      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(sse([chunk({ content: 'done[ci' })]));
        setTimeout(() => res.end(sse([chunk({ content: 'te: 1].' }, { finish_reason: 'stop' }), '[DONE]'])), 10);
      };
      const streamed = await readEvents((await ask(true)).body);
      assert.equal(joined(streamed, e => e.choices?.[0]?.delta?.content), 'done.');

      handler = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok[cite: 1]' } }] }));
      };
      assert.equal((await (await ask(false)).json()).choices[0].message.content, 'ok');
      assert.equal((await (await ask(false, { stripCitations: false })).json()).choices[0].message.content, 'ok[cite: 1]');

      handler = (req, res) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{"error":{"message":"x [cite: 1]"}}');
      };
      const failed = await ask(false);
      assert.equal(failed.status, 500);
      assert.equal(await failed.text(), '{"error":{"message":"x [cite: 1]"}}');
    });
  });
});

describe('30. Gemini Web drops reasoning that arrives after the answer', () => {
  const reporter = (extra = {}) => [
    chunk({ reasoning_content: 'initial' }, extra),
    chunk({ content: 'A' }, extra),
    chunk({ reasoning_content: 'repeated' }, extra),
    chunk({ content: 'B' }, extra),
    '[DONE]'
  ];

  it('drops the reporter sequence and keeps the earlier reasoning, the body, and [DONE]', async () => {
    for (const extra of [{}, { finish_reason: null }]) {
      const events = reporter(extra);
      const text = sse(events) + ': ping\n\n';
      const expected = sse([events[0], events[1], events[3], events[4]]) + ': ping\n\n';
      for (const sizes of [[text.length], [1], [5, 7, 11]]) {
        const out = await textOf(dropLateReasoning(streamOf(text, sizes)));
        assert.equal(out, expected);
        assert.deepEqual(deltaFields(parseEvents(out)), ['reasoning_content', 'content', 'content']);
        assert.equal(joined(parseEvents(out), e => e.choices?.[0]?.delta?.content), 'AB');
        assert.equal(joined(parseEvents(out), e => e.choices?.[0]?.delta?.reasoning_content), 'initial');
        assert.deepEqual(parseEvents(out).slice(-2), ['[DONE]', ': ping']);
      }
      const crlf = text.replace(/\n/g, '\r\n');
      assert.equal(await textOf(dropLateReasoning(streamOf(crlf, [3, 8, 1]))), expected);
    }
  });

  it('does not treat an empty content string as the answer', async () => {
    const text = sse([
      chunk({ content: '', reasoning_content: 'still' }),
      chunk({ reasoning_content: 'more' }),
      chunk({ content: ' ' }),
      chunk({ reasoning_content: 'after-space' }),
      chunk({ content: '' }),
      chunk({ reasoning_content: 'still-late' }),
      chunk({ reasoning_content: 'pre', content: 'A' }),
      chunk({ reasoning_content: 'post', content: 'B' }),
      '[DONE]'
    ]);
    const events = await readEvents(dropLateReasoning(streamOf(text, [4, 9, 2])));
    // A single space is already an answer, so reasoning that arrives after it is dropped,
    // including reasoning that shares a later chunk with more answer text.
    assert.equal(joined(events, e => e.choices?.[0]?.delta?.reasoning_content), 'stillmore');
    assert.equal(joined(events, e => e.choices?.[0]?.delta?.content), ' AB');
    assert.equal(events.at(-1), '[DONE]');
    for (const gone of ['after-space', 'still-late', 'post', '"pre"']) {
      assert.equal(JSON.stringify(events).includes(gone), false, gone);
    }
  });

  it('keeps reasoning that shares a chunk with the first non-empty answer', async () => {
    const events = await readEvents(dropLateReasoning(streamOf(sse([
      chunk({ reasoning_content: 'pre', content: 'A' }),
      chunk({ reasoning_content: 'post', content: 'B' }),
      '[DONE]'
    ]), [6, 1, 8])));
    assert.deepEqual(deltaFields(events), ['reasoning_content', 'content', 'content']);
    assert.equal(joined(events, e => e.choices?.[0]?.delta?.reasoning_content), 'pre');
    assert.equal(joined(events, e => e.choices?.[0]?.delta?.content), 'AB');
    assert.equal(events.at(-1), '[DONE]');
  });

  it('tracks each choice index, including a choice that omits index', async () => {
    const text = sse([
      { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [
        { index: 0, delta: { reasoning_content: 'r0' } },
        { index: 1, delta: { reasoning_content: 'r1' } }
      ] },
      { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [
        { delta: { content: 'A' } },
        { index: 1, delta: { reasoning_content: 'r1b' } }
      ] },
      { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [
        { index: 0, delta: { reasoning_content: 'late0' } },
        { index: 1, delta: { reasoning_content: 'r1c', content: 'C' } }
      ] },
      { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [
        { index: 1, delta: { reasoning_content: 'late1' } },
        { index: 0, delta: { content: 'B' } }
      ] },
      '[DONE]'
    ]);
    const events = await readEvents(dropLateReasoning(streamOf(text, [2, 5, 9])));
    assert.equal(textAt(events, 0, 'reasoning_content'), 'r0');
    assert.equal(textAt(events, 0, 'content'), 'AB');
    assert.equal(textAt(events, 1, 'reasoning_content'), 'r1r1br1c');
    assert.equal(textAt(events, 1, 'content'), 'C');
    assert.equal(JSON.stringify(events).includes('late0'), false);
    assert.equal(JSON.stringify(events).includes('late1'), false);
    assert.equal(events.at(-1), '[DONE]');
  });

  it('keeps finish_reason, usage, role, tool calls, comments, and [DONE]', async () => {
    const text = sse([
      chunk({ role: 'assistant' }, { finish_reason: null }),
      chunk({ reasoning_content: '初想' }, { finish_reason: null }),
      chunk({ content: 'A' }, { finish_reason: null }),
      chunk({ reasoning_content: 'repeated' }, { finish_reason: null }),
      chunk({ content: 'B' }, { finish_reason: null }),
      chunk({ reasoning: 'alias-late' }, { finish_reason: null }),
      chunk({
        reasoning_content: 'beside-tool',
        tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'write', arguments: '{}' } }]
      }, { finish_reason: null }),
      {
        id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gemini-4-argon',
        choices: [{ index: 0, delta: { reasoning_content: 'with-finish' }, finish_reason: 'stop' }],
        usage: { total_tokens: 3 }
      },
      {
        id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gemini-4-argon',
        choices: [{ index: 0, delta: { reasoning_content: 'usage-late' } }],
        usage: { total_tokens: 5 }
      },
      {
        id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gemini-4-argon',
        choices: [],
        usage: { total_tokens: 4 }
      },
      '[DONE]'
    ]) + ': ping\n\n';
    const events = await readEvents(dropLateReasoning(streamOf(text, [2, 3, 5])));
    assert.equal(events[0].choices[0].delta.role, 'assistant');
    assert.equal(textAt(events, 0, 'reasoning_content'), '初想');
    assert.equal(textAt(events, 0, 'content'), 'AB');
    assert.equal(textAt(events, 0, 'reasoning'), '');
    const tool = events.find(e => e?.choices?.[0]?.delta?.tool_calls);
    assert.equal(tool.choices[0].delta.tool_calls[0].function.name, 'write');
    assert.equal(tool.choices[0].delta.tool_calls[0].function.arguments, '{}');
    assert.equal(tool.choices[0].delta.reasoning_content, undefined);
    const finish = events.find(e => e?.choices?.[0]?.finish_reason === 'stop');
    assert.equal(finish.choices[0].delta.reasoning_content, undefined);
    assert.equal(finish.usage.total_tokens, 3);
    const lateUsage = events.find(e => e?.usage?.total_tokens === 5);
    assert.deepEqual(lateUsage.choices, []);
    assert.equal(events.find(e => e?.usage?.total_tokens === 4).usage.total_tokens, 4);
    assert.deepEqual(events.slice(-2), ['[DONE]', ': ping']);
    const dumped = JSON.stringify(events);
    for (const gone of ['repeated', 'alias-late', 'beside-tool', 'with-finish', 'usage-late']) {
      assert.equal(dumped.includes(gone), false, gone);
    }
  });

  describe('through forward()', () => {
    let server;
    let handler;
    let baseURL;

    before(async () => {
      server = http.createServer((req, res) => handler(req, res));
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      baseURL = `http://127.0.0.1:${server.address().port}/v1`;
    });

    after(() => new Promise(resolve => server.close(resolve)));

    const ask = (options = {}) => forward(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-4-argon', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    }, async () => ({ type: 'api', key: 'k', metadata: { baseURL } }), settings({ baseURL, ...options }));

    const script = (status, type, body) => {
      handler = (req, res) => {
        res.writeHead(status, { 'Content-Type': type });
        res.end(body);
      };
    };

    it('filters when citation stripping is on and when it is off', async () => {
      const events = [
        chunk({ reasoning_content: 'initial[cite: 2]' }),
        chunk({ content: 'A[cite: 1]' }),
        chunk({ reasoning_content: 'repeated[cite: 3]' }),
        chunk({ content: 'B' }),
        '[DONE]'
      ];
      const text = sse(events);
      script(200, 'text/event-stream; charset=utf-8', text);

      const stripped = parseEvents(await (await ask()).text());
      assert.deepEqual(deltaFields(stripped), ['reasoning_content', 'content', 'content']);
      assert.equal(joined(stripped, e => e.choices?.[0]?.delta?.reasoning_content), 'initial');
      assert.equal(joined(stripped, e => e.choices?.[0]?.delta?.content), 'AB');
      assert.equal(stripped.at(-1), '[DONE]');

      const raw = sse([events[0], events[1], events[3], events[4]]);
      script(200, 'text/event-stream; charset=utf-8', text);
      assert.equal(await (await ask({ stripCitations: false })).text(), raw);
    });

    it('still flushes a citation hold from reasoning that arrived before the answer', async () => {
      script(200, 'text/event-stream', sse([
        chunk({ reasoning_content: 'hello [ci' }),
        chunk({ content: 'A' }),
        chunk({ reasoning_content: 'repeated' }),
        '[DONE]'
      ]));
      const events = parseEvents(await (await ask()).text());
      assert.equal(joined(events, e => e.choices?.[0]?.delta?.reasoning_content), 'hello [ci');
      assert.equal(joined(events, e => e.choices?.[0]?.delta?.content), 'A');
      assert.equal(JSON.stringify(events).includes('repeated'), false);
      assert.equal(events.at(-1), '[DONE]');
    });

    it('leaves a whole chat completion untouched, reasoning included', async () => {
      const raw = JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: 'AB', reasoning_content: 'initial repeated' } }]
      });
      script(200, 'application/json', raw);
      assert.equal(await (await ask({ stripCitations: false })).text(), raw);
      script(200, 'application/json', raw);
      const body = await (await ask()).json();
      assert.equal(body.choices[0].message.content, 'AB');
      assert.equal(body.choices[0].message.reasoning_content, 'initial repeated');
    });

    it('does not filter an AI Studio stream', async () => {
      const text = sse(reporter({ finish_reason: null })) + ': ping\n\n';
      script(200, 'text/event-stream', text);
      const studio = { ...settings({ baseURL, stripCitations: false }), nativeThinking: true };
      const res = await forward(`${baseURL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-argon', stream: true, messages: [{ role: 'user', content: 'hi' }] })
      }, async () => ({ type: 'api', key: 'k', metadata: { baseURL } }), studio);
      assert.equal(await res.text(), text);
    });

    it('does not filter an error stream', async () => {
      const text = sse(reporter());
      script(500, 'text/event-stream', text);
      const failed = await ask();
      assert.equal(failed.status, 500);
      assert.equal(await failed.text(), text);
    });
  });
});
