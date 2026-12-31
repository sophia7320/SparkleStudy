import { builtinModels } from '@earendil-works/pi-ai/providers/all';

let registryCache = null;

export function builtinRegistry() {
  if (!registryCache) registryCache = builtinModels();
  return registryCache;
}

/** Real pi-ai builtin provider/model catalog for RPC providers.list. */
export function listProviders() {
  const models = builtinRegistry();
  return models
    .getProviders()
    .map((provider) => ({
      id: provider.id,
      name: provider.name ?? provider.id,
      models: models.getModels(provider.id).map((model) => ({
        id: model.id,
        name: model.name ?? model.id,
      })),
    }))
    .filter((provider) => provider.models.length > 0);
}
