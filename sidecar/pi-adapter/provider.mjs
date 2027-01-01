import fs from 'node:fs';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import { buildPoc4Response } from './poc4-script.mjs';

const PROVIDERS = {
  deepseek: { env: ['DEEPSEEK_API_KEY'], defaultModel: 'deepseek-flash' },
  openai: { env: ['OPENAI_API_KEY'], defaultModel: 'gpt-4o' },
  anthropic: { env: ['ANTHROPIC_API_KEY', 'ANTHROPIC_OAUTH_TOKEN'], defaultModel: '' },
  google: { env: ['GEMINI_API_KEY'], defaultModel: 'gemini-2.5-flash' },
  openrouter: { env: ['OPENROUTER_API_KEY'], defaultModel: '' },
  groq: { env: ['GROQ_API_KEY'], defaultModel: '' },
  mistral: { env: ['MISTRAL_API_KEY'], defaultModel: '' },
  xai: { env: ['XAI_API_KEY'], defaultModel: '' },
  together: { env: ['TOGETHER_API_KEY'], defaultModel: '' },
  fireworks: { env: ['FIREWORKS_API_KEY'], defaultModel: '' },
  cerebras: { env: ['CEREBRAS_API_KEY'], defaultModel: '' },
  moonshotai: { env: ['MOONSHOT_API_KEY'], defaultModel: '' },
  opencode: { env: ['OPENCODE_API_KEY'], defaultModel: '' },
};

const EXTRA_ENV_NAMES = ['NVIDIA_API_KEY', 'ZAI_API_KEY', 'HF_TOKEN', 'AI_GATEWAY_API_KEY'];

const COMMON_ENV_NAMES = [
  ...new Set([...Object.values(PROVIDERS).flatMap((p) => p.env), ...EXTRA_ENV_NAMES]),
];

const PROVIDER_FACTORY = {
  deepseek: async () => (await import('@earendil-works/pi-ai/providers/deepseek')).deepseekProvider(),
  openai: async () => (await import('@earendil-works/pi-ai/providers/openai')).openaiProvider(),
  anthropic: async () => (await import('@earendil-works/pi-ai/providers/anthropic')).anthropicProvider(),
  google: async () => (await import('@earendil-works/pi-ai/providers/google')).googleProvider(),
  openrouter: async () => (await import('@earendil-works/pi-ai/providers/openrouter')).openrouterProvider(),
  groq: async () => (await import('@earendil-works/pi-ai/providers/groq')).groqProvider(),
  mistral: async () => (await import('@earendil-works/pi-ai/providers/mistral')).mistralProvider(),
  xai: async () => (await import('@earendil-works/pi-ai/providers/xai')).xaiProvider(),
  together: async () => (await import('@earendil-works/pi-ai/providers/together')).togetherProvider(),
  fireworks: async () => (await import('@earendil-works/pi-ai/providers/fireworks')).fireworksProvider(),
  cerebras: async () => (await import('@earendil-works/pi-ai/providers/cerebras')).cerebrasProvider(),
  moonshotai: async () => (await import('@earendil-works/pi-ai/providers/moonshotai')).moonshotaiProvider(),
  opencode: async () => (await import('@earendil-works/pi-ai/providers/opencode')).opencodeProvider(),
};

function presentEnv(env, names) {
  return names.filter((name) => typeof env[name] === 'string' && env[name].length > 0);
}

/**
 * Resolve provider + model from env (POC_PROVIDER/POC_MODEL) or a JSON config file (POC_CONFIG).
 * Only env variable names are surfaced; values are never read into results or logged.
 */
export function resolvePocProvider({ env = process.env } = {}) {
  const checkedEnvNames = COMMON_ENV_NAMES.slice();
  const presentEnvNames = presentEnv(env, COMMON_ENV_NAMES);
  let config = {};
  const configPath = env.POC_CONFIG || null;
  if (configPath) {
    let raw;
    try {
      raw = fs.readFileSync(configPath, 'utf8');
    } catch (e) {
      throw new Error(`cannot read POC_CONFIG ${configPath}: ${e.message}`);
    }
    try {
      config = JSON.parse(raw);
    } catch (e) {
      throw new Error(`invalid JSON in POC_CONFIG ${configPath}: ${e.message}`);
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error(`POC_CONFIG ${configPath} must contain a JSON object`);
    }
  }

  const base = {
    checkedEnvNames,
    presentEnvNames,
    configPath,
    requestedProvider: null,
    requestedModel: null,
  };

  let provider = (env.POC_PROVIDER || config.provider || '').toString().trim().toLowerCase() || undefined;
  let modelId = (env.POC_MODEL || config.model || '').toString().trim() || undefined;
  const configReason = env.POC_PROVIDER ? 'POC_PROVIDER' : config.provider ? 'POC_CONFIG' : null;
  if (provider) {
    base.requestedProvider = provider;
    base.requestedModel = modelId ?? null;
    base.providerSource = configReason;
  }
  if (modelId) {
    base.requestedModel = modelId;
    base.modelSource = env.POC_MODEL ? 'POC_MODEL' : config.model ? 'POC_CONFIG' : null;
  }

  if (provider === 'mock' || provider === 'faux') {
    return {
      ...base,
      mode: 'mock',
      provider: 'faux',
      modelId: 'faux-1',
      reason: `explicit mock mode${configReason ? ` via ${configReason}` : ''}`,
    };
  }

  if (!provider) {
    const hit = Object.keys(PROVIDERS).find((p) => presentEnv(env, PROVIDERS[p].env).length > 0);
    if (!hit) {
      return {
        ...base,
        mode: 'mock',
        provider: 'faux',
        modelId: 'faux-1',
        reason: 'no POC provider configured and no known provider API key env var set',
      };
    }
    provider = hit;
    base.resolvedBy = 'api-key-env';
    if (!modelId) modelId = PROVIDERS[hit].defaultModel || undefined;
  }

  if (!PROVIDERS[provider]) {
    throw new Error(
      `unsupported POC provider "${provider}"; supported: ${Object.keys(PROVIDERS).join(', ')}, mock`,
    );
  }

  const presentKeys = presentEnv(env, PROVIDERS[provider].env);
  if (presentKeys.length === 0) {
    return {
      ...base,
      mode: 'mock',
      provider: 'faux',
      modelId: 'faux-1',
      configuredProvider: provider,
      reason: `no API key env var set for ${provider} (${PROVIDERS[provider].env.join(' | ')})`,
    };
  }

  return {
    ...base,
    mode: 'real',
    provider,
    modelId: modelId || PROVIDERS[provider].defaultModel || undefined,
    presentProviderEnvKeys: presentKeys,
  };
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
}

function buildMockResponse(context) {
  const messages = context.messages ?? [];
  let userIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      userIndex = i;
      break;
    }
  }
  const turn = userIndex >= 0 ? messages.slice(userIndex + 1) : messages;
  const results = turn.filter((m) => m.role === 'toolResult');
  const names = results.map((m) => m.toolName);
  const userText = userIndex >= 0 ? contentText(messages[userIndex].content).trim() : '';

  if (userText.startsWith('POC_GRANT_STEAL:')) {
    const lease = userText.slice('POC_GRANT_STEAL:'.length).trim();
    const taskRes = results.find((m) => m.toolName === 'task');
    if (!taskRes) {
      return fauxAssistantMessage(
        [fauxText('POC grant steal test'), fauxToolCall('task', { prompt: 'CHILD', name: 'steal', grants: [lease] })],
        { stopReason: 'toolUse' },
      );
    }
    return fauxAssistantMessage(`POC_GRANT_STEAL_RESULT:${contentText(taskRes.content).trim()}`, { stopReason: 'stop' });
  }

  if (userText.startsWith('POC_DELETE:')) {
    const target = userText.slice('POC_DELETE:'.length).trim();
    const del = results.find((m) => m.toolName === 'fs_delete');
    if (!del) {
      return fauxAssistantMessage(
        [fauxText('POC 删除测试'), fauxToolCall('fs_delete', { path: target })],
        { stopReason: 'toolUse' },
      );
    }
    return fauxAssistantMessage(`POC_DELETE_RESULT:${contentText(del.content).trim()}`, { stopReason: 'stop' });
  }

  if (!names.includes('poc_echo') || !names.includes('poc_fs_write')) {
    return fauxAssistantMessage(
      [
        fauxText('POC mock: 调用 poc_echo 与 poc_fs_write。'),
        fauxToolCall('poc_echo', { text: 'hello from mock' }),
        fauxToolCall('poc_fs_write', { name: 'poc-note.txt', content: 'mock file content' }),
      ],
      { stopReason: 'toolUse' },
    );
  }

  if (!names.includes('poc_fs_read')) {
    return fauxAssistantMessage(
      [
        fauxText('POC mock: 读回刚写入的文件。'),
        fauxToolCall('poc_fs_read', { name: 'poc-note.txt' }),
      ],
      { stopReason: 'toolUse' },
    );
  }

  const byName = new Map(results.map((m) => [m.toolName, contentText(m.content).trim()]));
  const finalText = `POC mock 完成：${byName.get('poc_echo') ?? 'echo?'}；写入并读回：${byName.get('poc_fs_read') ?? 'read?'}。`;
  return fauxAssistantMessage(finalText, { stopReason: 'stop' });
}

function installMockScript(faux) {
  // pi-ai faux shifts one step per request; prefill enough copies so concurrent requests never starve.
  const step = async (context, options) => {
    const p4 = await buildPoc4Response(context, options);
    if (p4) return p4;
    return buildMockResponse(context);
  };
  faux.setResponses(Array.from({ length: 5000 }, () => step));
}

export async function createPocModels(resolved, { tokensPerSecond = 60 } = {}) {
  const models = createModels();

  if (resolved.mode === 'mock') {
    const envTps = Number(process.env.POC_MOCK_TPS);
    const faux = fauxProvider({
      tokensPerSecond: Number.isFinite(envTps) && envTps > 0 ? envTps : tokensPerSecond,
    });
    installMockScript(faux);
    models.setProvider(faux.provider);
    return {
      models,
      mode: 'mock',
      provider: 'faux',
      modelId: 'faux-1',
      model: faux.getModel(),
      faux,
    };
  }

  const factory = PROVIDER_FACTORY[resolved.provider];
  if (!factory) throw new Error(`no factory for POC provider ${resolved.provider}`);
  const provider = await factory();
  models.setProvider(provider);

  let model = resolved.modelId ? models.getModel(resolved.provider, resolved.modelId) : undefined;
  if (!model) {
    const available = models.getModels(resolved.provider).map((m) => m.id);
    if (resolved.requestedModel) {
      throw new Error(
        `model "${resolved.requestedModel}" not found for provider ${resolved.provider}; available: ${available.slice(0, 12).join(', ')}`,
      );
    }
    const first = models.getModels(resolved.provider)[0];
    if (!first) throw new Error(`provider ${resolved.provider} has no chat models in catalog`);
    model = first;
  }

  return {
    models,
    mode: 'real',
    provider: model.provider,
    modelId: model.id,
    model,
  };
}

export async function probeRealProvider(resolved, { timeoutMs = 30_000 } = {}) {
  if (resolved.mode !== 'real') {
    return {
      skipped: true,
      ok: false,
      reason: resolved.reason ?? 'resolved provider is mock',
      provider: resolved.provider,
      model: resolved.modelId ?? null,
    };
  }
  const startedAt = Date.now();
  try {
    const setup = await createPocModels(resolved);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const message = await setup.models.completeSimple(
        setup.model,
        { messages: [{ role: 'user', content: 'Reply with the single word OK.', timestamp: Date.now() }] },
        { maxTokens: 32, signal: controller.signal },
      );
      const text = contentText(message.content).trim();
      const ok = message.stopReason !== 'error' && message.stopReason !== 'aborted' && text.length > 0;
      return {
        skipped: false,
        ok,
        provider: setup.provider,
        model: setup.modelId,
        stopReason: message.stopReason,
        text: text.slice(0, 120),
        error: message.errorMessage ?? null,
        latencyMs: Date.now() - startedAt,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return {
      skipped: false,
      ok: false,
      provider: resolved.provider,
      model: resolved.modelId ?? null,
      error: e instanceof Error ? e.message : String(e),
      latencyMs: Date.now() - startedAt,
    };
  }
}
