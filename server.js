const express = require('express');
const path = require('path');

// Verify model names and URLs in each provider's docs if defaults change.
const MODELS = {
  perplexity: {
    url: 'https://api.perplexity.ai/chat/completions',
    model: 'sonar',
  },
  anthropic: {
    url: 'https://api.anthropic.com/v1/messages',
    fast: 'claude-haiku-5-5',
    strong: 'claude-sonnet-5-5',
  },
  openai: {
    url: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o-mini', // Verify current cheap default in OpenAI docs
  },
  gemini: {
    url: 'https://generativelanguage.googleapis.com/v1beta/models',
    model: 'gemini-2.0-flash', // Verify current cheap default in Gemini docs
  },
};

const ROUTE_COMMANDS = {
  '/research': 'research',
  '/code': 'coding',
  '/write': 'writing',
  '/general': 'general',
};

const BUILTIN_NAMES = ['perplexity', 'anthropic', 'openai', 'gemini'];
const ROUTES = ['research', 'coding', 'writing', 'general'];
const REQUEST_TIMEOUT_MS = 60_000;

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// In-memory rate limiter: 30 requests/minute per IP
const rateMap = new Map();
function rateLimit(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const entry = rateMap.get(ip);
  if (!entry || now > entry.resetAt) {
    rateMap.set(ip, { count: 1, resetAt: now + 60_000 });
    return next();
  }
  if (entry.count >= 30) {
    return res.status(429).json({ error: 'Rate limit exceeded (30 requests/minute). Please wait a moment.' });
  }
  entry.count += 1;
  next();
}

function validateCustomBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return 'Invalid custom base URL.';
  }
  if (parsed.protocol !== 'https:') {
    return 'Custom base URL must use https://.';
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '::1' ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return 'Custom base URL host is not allowed.';
  }
  return null;
}

function normalizeMessages(messages) {
  return messages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content }));
}

async function fetchJson(url, options) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Provider returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || data?.error || `HTTP ${res.status}`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return data;
}

async function callPerplexity(apiKey, messages) {
  const data = await fetchJson(MODELS.perplexity.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: MODELS.perplexity.model, messages }),
  });
  return {
    reply: data.choices?.[0]?.message?.content || '',
    model: MODELS.perplexity.model,
    sources: Array.isArray(data.citations) ? data.citations : [],
  };
}

async function callAnthropic(apiKey, model, messages, maxTokens = 4096) {
  const data = await fetchJson(MODELS.anthropic.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model, max_tokens: maxTokens, messages }),
  });
  const reply = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return { reply, model, sources: [] };
}

async function callOpenAI(apiKey, messages, maxTokens) {
  const body = { model: MODELS.openai.model, messages };
  if (maxTokens) body.max_tokens = maxTokens;
  const data = await fetchJson(MODELS.openai.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
  return { reply: data.choices?.[0]?.message?.content || '', model: MODELS.openai.model, sources: [] };
}

async function callGemini(apiKey, messages, maxTokens) {
  const url = `${MODELS.gemini.url}/${MODELS.gemini.model}:generateContent`;
  const contents = messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));
  const body = { contents };
  if (maxTokens) body.generationConfig = { maxOutputTokens: maxTokens };
  const data = await fetchJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
  });
  const reply = data.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
  return { reply, model: MODELS.gemini.model, sources: [] };
}

async function callCustomProvider(provider, messages, maxTokens) {
  const urlErr = validateCustomBaseUrl(provider.baseUrl);
  if (urlErr) throw new Error(`${provider.name}: ${urlErr}`);

  const base = provider.baseUrl.replace(/\/+$/, '');
  if (provider.format === 'Anthropic-style') {
    const data = await fetchJson(`${base}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': provider.key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model: provider.model, max_tokens: maxTokens || 4096, messages }),
    });
    const reply = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    return { reply, model: provider.model, sources: [] };
  }

  const body = { model: provider.model, messages };
  if (maxTokens) body.max_tokens = maxTokens;
  const data = await fetchJson(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.key}` },
    body: JSON.stringify(body),
  });
  return {
    reply: data.choices?.[0]?.message?.content || '',
    model: provider.model,
    sources: Array.isArray(data.citations) ? data.citations : [],
  };
}

async function classifyMessage(text, keys, customProviders) {
  const prompt = `Classify this user message into exactly one word: research, coding, writing, or general.\nMessage: "${text.slice(0, 500)}"\nCategory:`;
  const msgs = [{ role: 'user', content: prompt }];
  try {
    let res;
    if (keys.anthropic) res = await callAnthropic(keys.anthropic, MODELS.anthropic.fast, msgs, 5);
    else if (keys.openai) res = await callOpenAI(keys.openai, msgs, 5);
    else if (keys.gemini) res = await callGemini(keys.gemini, msgs, 5);
    else if (customProviders.length > 0) res = await callCustomProvider(customProviders[0], msgs, 5);
    else return 'general';

    const word = (res.reply || '').trim().toLowerCase().replace(/[^a-z]/g, '');
    return ROUTES.includes(word) ? word : 'general';
  } catch {
    return 'general';
  }
}

function getAvailableProviders(keys, customProviders) {
  const available = [];
  customProviders.forEach((p) => available.push({ type: 'custom', provider: p }));
  if (keys.anthropic) available.push({ type: 'builtin', name: 'anthropic' });
  if (keys.openai) available.push({ type: 'builtin', name: 'openai' });
  if (keys.gemini) available.push({ type: 'builtin', name: 'gemini' });
  if (keys.perplexity) available.push({ type: 'builtin', name: 'perplexity' });
  return available;
}

function pickProviderForRoute(route, keys, customProviders) {
  const available = getAvailableProviders(keys, customProviders);
  if (available.length === 0) return null;

  if (route === 'research') {
    if (keys.perplexity) return { type: 'builtin', name: 'perplexity' };
    const customResearch = customProviders.find((p) => Array.isArray(p.useFor) && p.useFor.includes('research'));
    if (customResearch) return { type: 'custom', provider: customResearch };
    return available[0];
  }

  const customMatch = customProviders.find((p) => Array.isArray(p.useFor) && p.useFor.includes(route));
  if (customMatch) return { type: 'custom', provider: customMatch };

  if (keys.anthropic) {
    return { type: 'builtin', name: 'anthropic', tier: route === 'coding' || route === 'writing' ? 'strong' : 'fast' };
  }
  if (keys.openai) return { type: 'builtin', name: 'openai' };
  if (keys.gemini) return { type: 'builtin', name: 'gemini' };
  if (customProviders.length > 0) return { type: 'custom', provider: customProviders[0] };
  return { type: 'builtin', name: 'perplexity' };
}

app.post('/api/chat', rateLimit, async (req, res) => {
  try {
    const { messages: rawMessages, keys = {}, customProviders: rawCustom = [], override } = req.body || {};
    const messages = normalizeMessages(Array.isArray(rawMessages) ? rawMessages : []);
    if (messages.length === 0 || messages[messages.length - 1].role !== 'user') {
      return res.status(400).json({ error: 'Request must include at least one user message.' });
    }

    const customProviders = (Array.isArray(rawCustom) ? rawCustom : []).filter(
      (p) => p && p.enabled && p.name && p.key && p.baseUrl && p.model
    );

    const lastIdx = messages.length - 1;
    const latestText = messages[lastIdx].content.trim();
    const cmdMatch = latestText.match(/^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/i);

    let route = 'general';
    let target = null;

    if (override && ROUTES.includes(override)) {
      route = override;
    } else if (cmdMatch) {
      const cmd = `/${cmdMatch[1].toLowerCase()}`;
      const name = cmdMatch[1].toLowerCase();
      const stripped = (cmdMatch[2] || '').trim();

      if (ROUTE_COMMANDS[cmd]) {
        route = ROUTE_COMMANDS[cmd];
        messages[lastIdx] = { role: 'user', content: stripped || latestText };
      } else if (BUILTIN_NAMES.includes(name)) {
        if (!keys[name]) {
          return res.status(400).json({ error: `Missing API key for ${name}. Add it in Settings.` });
        }
        route = name === 'perplexity' ? 'research' : 'general';
        target = { type: 'builtin', name, tier: name === 'anthropic' ? 'strong' : undefined };
        messages[lastIdx] = { role: 'user', content: stripped || latestText };
      } else {
        const custom = customProviders.find((p) => p.name.toLowerCase() === name);
        if (custom) {
          route = custom.useFor?.[0] || 'general';
          target = { type: 'custom', provider: custom };
          messages[lastIdx] = { role: 'user', content: stripped || latestText };
        }
      }
    }

    if (!target) {
      if (!override && (!cmdMatch || !ROUTE_COMMANDS[`/${cmdMatch[1].toLowerCase()}`])) {
        route = await classifyMessage(messages[lastIdx].content, keys, customProviders);
      }
      target = pickProviderForRoute(route, keys, customProviders);
    }

    if (!target) {
      return res.status(400).json({ error: 'Add at least one API key in Settings to start chatting.' });
    }

    let result;
    let providerLabel;
    if (target.type === 'custom') {
      providerLabel = target.provider.name;
      result = await callCustomProvider(target.provider, messages);
    } else {
      providerLabel = target.name;
      const key = keys[target.name];
      if (target.name === 'perplexity') result = await callPerplexity(key, messages);
      else if (target.name === 'anthropic') {
        const model = target.tier === 'strong' ? MODELS.anthropic.strong : MODELS.anthropic.fast;
        result = await callAnthropic(key, model, messages);
      } else if (target.name === 'openai') result = await callOpenAI(key, messages);
      else if (target.name === 'gemini') result = await callGemini(key, messages);
    }

    const payload = {
      reply: result.reply,
      route,
      provider: providerLabel,
      model: result.model,
      sources: result.sources || [],
    };
    if (route === 'research' && providerLabel !== 'perplexity') {
      payload.note = 'Answered without live web search. Add a Perplexity key for sources.';
    }
    res.json(payload);
  } catch (err) {
    res.status(502).json({ error: err.message || 'Provider request failed.' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Multi-AI router running on http://localhost:${PORT}`);
});
