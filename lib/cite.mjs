// Gemini's web app marks the sentences it grounds in a source with [cite_start] … [cite: 1, 2],
// which its page turns into citation chips. The context an agent sends counts as the source.
// The optimized backend strips the same markers before it parses a ```tool_call``` fence, so a
// marker inside or beside the fence cannot make the tool JSON fail. This layer strips them
// again from every chat completion, streamed or whole: content, reasoning, and tool-call
// arguments, including when an older backend still forwards the raw text.
//
// dropLateReasoning, further down, is not citation stripping. The Gemini Web adapter applies
// it to every chat stream, including when stripping is off.

const MARKER = /[ \t]*\[cite:\s*\d+(?:\s*,\s*\d+)*\s*\]|\[cite_(?:start|end)\]/g;
// The end of a piece that may be the start of a marker the next piece finishes, with the blanks
// before it, which go with a [cite: n].
const PARTIAL = /[ \t]*(?:\[(?:c(?:i(?:t(?:e(?:_(?:s(?:t(?:a(?:r(?:t)?)?)?)?|e(?:n(?:d)?)?)?|:[\d,\s]*)?)?)?)?)?)?$/;

export function stripCites(text) {
  return typeof text === 'string' ? text.replace(MARKER, '') : text;
}

// CiteFilter strips one streamed text: push gives what can go now, holding back an end that may
// be a marker's start; flush gives what it held.
export class CiteFilter {
  held = '';

  push(piece) {
    const text = stripCites(this.held + piece);
    const tail = PARTIAL.exec(text)[0];
    this.held = tail;
    return text.slice(0, text.length - tail.length);
  }

  flush() {
    const rest = this.held;
    this.held = '';
    return rest;
  }
}

// The streamed texts of a chat completion chunk: each choice's content and reasoning, and
// each tool call's arguments.
function* texts(chunk) {
  for (const choice of Array.isArray(chunk?.choices) ? chunk.choices : []) {
    const d = choice?.delta;
    if (!d || typeof d !== 'object') continue;
    const at = choice.index ?? 0;
    for (const field of ['content', 'reasoning_content', 'reasoning']) {
      if (typeof d[field] === 'string') yield { key: `${at}:${field}`, get: () => d[field], set: v => { d[field] = v; } };
    }
    for (const call of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
      const fn = call?.function;
      if (typeof fn?.arguments === 'string') {
        yield { key: `${at}:tool:${call.index ?? 0}`, get: () => fn.arguments, set: v => { fn.arguments = v; } };
      }
    }
  }
}

// heldChunk is a chunk carrying what the filters still hold, for the end of a stream, made
// after last, the stream's last chunk.
function heldChunk(filters, last) {
  const choices = new Map();
  for (const [key, f] of filters) {
    const rest = f.flush();
    if (!rest) continue;
    const [at, kind, call] = key.split(':');
    const index = Number(at);
    if (!choices.has(index)) choices.set(index, { index, delta: {} });
    const delta = choices.get(index).delta;
    if (kind === 'tool') (delta.tool_calls ??= []).push({ index: Number(call), function: { arguments: rest } });
    else delta[kind] = rest;
  }
  if (!choices.size) return null;
  const { id, object, created, model } = last || {};
  return { id, object, created, model, choices: [...choices.values()] };
}

// mergeHeld adds what the filters hold to chunk, in the choices it names (others get their own).
function mergeHeld(chunk, filters) {
  const held = heldChunk(filters, chunk);
  for (const h of held?.choices ?? []) {
    const c = chunk.choices.find(x => (x?.index ?? 0) === h.index);
    if (!c) {
      chunk.choices.push(h);
      continue;
    }
    const d = (c.delta ??= {});
    for (const [field, rest] of Object.entries(h.delta)) {
      if (field !== 'tool_calls') {
        d[field] = (typeof d[field] === 'string' ? d[field] : '') + rest;
        continue;
      }
      for (const call of rest) {
        const same = (d.tool_calls ??= []).find(x => (x?.index ?? 0) === call.index);
        if (same) (same.function ??= {}).arguments = (same.function.arguments ?? '') + call.function.arguments;
        else d.tool_calls.push(call);
      }
    }
  }
}

// citeStream strips the markers from an SSE stream of chat completion chunks. An event that
// isn't a chunk goes on as it came; what the filters hold goes out before the stream ends.
export function citeStream(body) {
  const filters = new Map();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let last = null;

  const event = data => encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
  const flushAll = controller => {
    const chunk = heldChunk(filters, last);
    if (chunk) controller.enqueue(event(chunk));
  };

  const handle = (raw, controller) => {
    const data = /^data: ?(.*)$/s.exec(raw)?.[1];
    if (data === undefined) return controller.enqueue(encoder.encode(raw + '\n\n'));
    if (data.trim() === '[DONE]') {
      flushAll(controller);
      return controller.enqueue(encoder.encode(raw + '\n\n'));
    }
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return controller.enqueue(encoder.encode(raw + '\n\n'));
    }
    last = chunk;
    for (const t of texts(chunk)) {
      if (!filters.has(t.key)) filters.set(t.key, new CiteFilter());
      t.set(filters.get(t.key).push(t.get()));
    }
    // a client may take the chunk that finishes a choice for its end: what is held goes in it
    if (Array.isArray(chunk.choices) && chunk.choices.some(c => c?.finish_reason)) mergeHeld(chunk, filters);
    controller.enqueue(event(chunk));
  };

  return body.pipeThrough(new TransformStream({
    transform(piece, controller) {
      buffer += decoder.decode(piece, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop();
      for (const raw of events) if (raw) handle(raw, controller);
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.trim()) handle(buffer.replace(/\s+$/, ''), controller);
      flushAll(controller);
    }
  }));
}

// citeJSON strips the markers from a whole chat completion.
export function citeJSON(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return text;
  }
  for (const choice of Array.isArray(body?.choices) ? body.choices : []) {
    const m = choice?.message;
    if (!m || typeof m !== 'object') continue;
    for (const field of ['content', 'reasoning_content', 'reasoning']) m[field] = stripCites(m[field]);
    for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
      if (call?.function) call.function.arguments = stripCites(call.function.arguments);
    }
  }
  return JSON.stringify(body);
}

const REASONING_FIELDS = ['reasoning_content', 'reasoning'];
const CHUNK_ENVELOPE = new Set(['id', 'object', 'created', 'model', 'choices']);
const DROP = Symbol('dropLateReasoning');

function nonEmptyContent(delta) {
  return typeof delta?.content === 'string' && delta.content.length > 0;
}

// A choice that only carried late reasoning is omitted. finish_reason null is the backend's
// ordinary "not finished" mark, so it does not by itself keep the choice; a real finish does.
function choiceKept(choice, delta) {
  if (Object.keys(delta).length > 0) return true;
  if (choice.finish_reason != null) return true;
  return Object.keys(choice).some(key => key !== 'index' && key !== 'delta' && key !== 'finish_reason');
}

function chunkKept(chunk, choices) {
  if (choices.length > 0) return true;
  return Object.keys(chunk).some(key => !CHUNK_ENVELOPE.has(key));
}

function scrubChoice(choice, started) {
  if (!choice || typeof choice !== 'object') return choice;
  const delta = choice.delta;
  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) return choice;
  const index = choice.index ?? 0;
  const late = started.has(index);
  let next = delta;
  if (late && REASONING_FIELDS.some(field => Object.hasOwn(delta, field))) {
    next = { ...delta };
    for (const field of REASONING_FIELDS) delete next[field];
  }
  // The answer starts only after this choice's reasoning has been kept or dropped, so reasoning
  // that shares a chunk with the first answer text is still the pre-answer phase.
  if (nonEmptyContent(next)) started.add(index);
  if (next === delta) return choice;
  if (!choiceKept(choice, next)) return DROP;
  return { ...choice, delta: next };
}

function scrubChunk(chunk, started) {
  if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk) || !Array.isArray(chunk.choices)) return chunk;
  let changed = false;
  const choices = [];
  for (const choice of chunk.choices) {
    const next = scrubChoice(choice, started);
    if (next === DROP) {
      changed = true;
      continue;
    }
    if (next !== choice) changed = true;
    choices.push(next);
  }
  if (!changed) return chunk;
  if (!chunkKept(chunk, choices)) return DROP;
  return { ...chunk, choices };
}

// dropLateReasoning removes reasoning that arrives after a choice has already streamed a
// non-empty answer. Gemini Web sends the answer as it grows, then may send a further reasoning
// delta for the part of the final summary that was not in the streamed prefix. A client that
// opens a section per reasoning span then folds the earlier answer away. Reasoning from before
// the answer stays. An empty content string does not count as the answer. Each choice index is
// tracked on its own. Events that are not chat chunks — comments, [DONE], usage — pass through.
export function dropLateReasoning(body) {
  const started = new Set();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';

  const handle = (raw, controller) => {
    const data = /^data: ?(.*)$/s.exec(raw)?.[1];
    if (data === undefined || data.trim() === '[DONE]') {
      controller.enqueue(encoder.encode(raw + '\n\n'));
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      controller.enqueue(encoder.encode(raw + '\n\n'));
      return;
    }
    const next = scrubChunk(chunk, started);
    if (next === chunk) {
      controller.enqueue(encoder.encode(raw + '\n\n'));
      return;
    }
    if (next !== DROP) controller.enqueue(encoder.encode(`data: ${JSON.stringify(next)}\n\n`));
  };

  return body.pipeThrough(new TransformStream({
    transform(piece, controller) {
      buffer += decoder.decode(piece, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop();
      for (const raw of events) if (raw) handle(raw, controller);
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.trim()) handle(buffer.replace(/\s+$/, ''), controller);
    }
  }));
}
