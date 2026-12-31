import {
  InMemoryCredentialStore,
  createModels,
  defaultProviderAuthContext,
  fauxProvider,
} from '@earendil-works/pi-ai';
import { fail } from '../host/errors.mjs';
import { installChatFauxScript } from './chat-faux-script.mjs';
import { builtinRegistry } from './providers.mjs';

function parseChatConfig(config) {
  const providerId = typeof config?.provider === 'string' ? config.provider.trim() : '';
  if (!providerId) fail('E_CONFIG', 'provider is not configured', { field: 'provider' });
  const modelId = typeof config?.model === 'string' ? config.model.trim() : '';
  if (!modelId) fail('E_CONFIG', 'model is not configured', { field: 'model' });
  const entry = config.providers?.[providerId];
  if (entry !== undefined && entry !== null && (typeof entry !== 'object' || Array.isArray(entry))) {
    fail('E_CONFIG', `config.providers.${providerId} must be an object`, { provider: providerId });
  }
  const apiKeyEnv =
    typeof entry?.api_key_env === 'string' && entry.api_key_env.trim() ? entry.api_key_env.trim() : null;
  const baseUrl = typeof entry?.base_url === 'string' && entry.base_url.trim() ? entry.base_url.trim() : null;
  return { providerId, modelId, apiKeyEnv, baseUrl };
}

function authContextFor(env) {
  if (env === undefined || env === process.env) return defaultProviderAuthContext();
  return {
    env: async (name) => (typeof env[name] === 'string' && env[name].length > 0 ? env[name] : undefined),
    fileExists: async () => false,
  };
}

function wrapProvider(provider, baseUrl) {
  if (!baseUrl) return provider;
  const overrideModel = (model) => ({ ...model, baseUrl });
  return {
    ...provider,
    baseUrl,
    getModels: () => provider.getModels().map(overrideModel),
    ...(provider.getAllModels ? { getAllModels: () => provider.getAllModels().map(overrideModel) } : {}),
  };
}

function findModelOrFail(models, providerId, modelId) {
  const model = models.getModel(providerId, modelId);
  if (model) return model;
  const available = models.getModels(providerId).map((entry) => entry.id);
  fail('E_CONFIG', `model "${modelId}" is not available for provider "${providerId}"`, {
    provider: providerId,
    model: modelId,
    available: available.slice(0, 20),
  });
}

/**
 * Resolve provider/model/key from config.json + env + secrets.json and build pi-ai models.
 * Key order: env (api_key_env, else provider default env) -> secrets.json.
 * POC_* env vars are never consulted here.
 */
export async function resolveChatSetup({ config, secrets = null, env = process.env } = {}) {
  const { providerId, modelId, apiKeyEnv, baseUrl } = parseChatConfig(config);

  if (providerId === 'faux') {
    const faux = fauxProvider({ tokensPerSecond: 3000 });
    installChatFauxScript(faux);
    const models = createModels();
    models.setProvider(faux.provider);
    const model = findModelOrFail(models, 'faux', modelId);
    return { models, provider: 'faux', modelId: model.id, model, mode: 'faux', auth_source: 'faux' };
  }

  const baseProvider = builtinRegistry().getProvider(providerId);
  if (!baseProvider) fail('E_CONFIG', `unknown provider "${providerId}"`, { provider: providerId });
  const provider = wrapProvider(baseProvider, baseUrl);
  const envValues = env ?? process.env;

  let credential = null;
  let defaultAuth = null;
  let authSource = null;

  if (apiKeyEnv) {
    const value = envValues[apiKeyEnv];
    if (typeof value === 'string' && value.length > 0) {
      credential = { type: 'api_key', key: value };
      authSource = `env:${apiKeyEnv}`;
    }
  }

  if (!credential) {
    const probe = createModels({ authContext: authContextFor(env) });
    probe.setProvider(provider);
    try {
      defaultAuth = await probe.getAuth(providerId);
    } catch {
      defaultAuth = null;
    }
    if (defaultAuth) authSource = defaultAuth.source ?? 'env';
  }

  if (!credential && !defaultAuth) {
    const secretKey = secrets && typeof secrets.get === 'function' ? secrets.get(providerId) : undefined;
    if (typeof secretKey === 'string' && secretKey.length > 0) {
      credential = { type: 'api_key', key: secretKey };
      authSource = 'secrets.json';
    }
  }

  if (!credential && !defaultAuth) {
    fail('E_NO_CREDENTIAL', `no API key configured for provider "${providerId}"`, {
      provider: providerId,
      ...(apiKeyEnv ? { api_key_env: apiKeyEnv } : {}),
    });
  }

  let credentials = null;
  if (credential) {
    credentials = new InMemoryCredentialStore();
    await credentials.modify(providerId, async () => credential);
  }
  const models = createModels({
    authContext: authContextFor(env),
    ...(credentials ? { credentials } : {}),
  });
  models.setProvider(provider);
  const model = findModelOrFail(models, providerId, modelId);
  return {
    models,
    provider: providerId,
    modelId: model.id,
    model,
    mode: 'real',
    auth_source: authSource ?? 'env',
  };
}
