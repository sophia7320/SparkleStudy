import { useEffect, useState } from 'react';
import { rpc, SidecarRpcError } from '../sidecar-rpc';

export interface AppConfig {
  provider: string | null;
  model: string | null;
  providers: Record<string, { base_url?: string; api_key_env?: string }>;
  workspace_dir: string | null;
  theme?: 'mocha' | 'latte';
  font_size?: number;
}

interface ProviderInfo {
  id: string;
  name?: string;
  models: { id: string; name?: string }[];
}

interface Props {
  base: string;
  config: AppConfig | null;
  onSaved: (config: AppConfig) => void;
  onClose: () => void;
}

function errorText(err: unknown): string {
  if (err instanceof SidecarRpcError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

export function SettingsModal({ base, config, onSaved, onClose }: Props) {
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [provider, setProvider] = useState(config?.provider ?? '');
  const [model, setModel] = useState(config?.model ?? '');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(
    config?.provider ? (config.providers?.[config.provider]?.base_url ?? '') : '',
  );
  const [fontSize, setFontSize] = useState(String(config?.font_size ?? 16));
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void rpc<ProviderInfo[]>(base, 'providers.list')
      .then((list) => {
        if (!alive) return;
        setProviders(list);
        setProvider((prev) => {
          if (prev) return prev;
          return list[0]?.id ?? '';
        });
      })
      .catch((e) => {
        if (alive) setError(errorText(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [base]);

  const current = providers.find((p) => p.id === provider);
  const modelIds = (current?.models ?? []).map((m) => m.id);
  const initialModel = config?.provider === provider ? config?.model : null;

  useEffect(() => {
    if (!provider) return;
    const options = providers.find((p) => p.id === provider)?.models ?? [];
    if (model && options.some((m) => m.id === model)) return;
    if (initialModel && options.some((m) => m.id === initialModel)) {
      setModel(initialModel);
      return;
    }
    setModel(options[0]?.id ?? '');
    setBaseUrl(config?.providers?.[provider]?.base_url ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, providers]);

  const onProviderChange = (next: string) => {
    setProvider(next);
    setModel('');
    setBaseUrl(config?.providers?.[next]?.base_url ?? '');
    setError(null);
  };

  const save = async () => {
    if (saving) return;
    if (!provider.trim() || !model.trim()) {
      setError('请先选择 provider 与 model');
      return;
    }
    const size = Number(fontSize);
    if (!Number.isFinite(size) || size < 12 || size > 22) {
      setError('字号需在 12–22 px 之间');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (apiKey.trim()) {
        await rpc(base, 'secrets.set', { provider, api_key: apiKey.trim() });
      }
      const updated = await rpc<AppConfig>(base, 'config.update', {
        provider,
        model,
        providers: { [provider]: { base_url: baseUrl.trim() || null } },
        font_size: size,
      });
      setApiKey('');
      onSaved(updated);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const unconfigured = config && (!config.provider || !config.model);

  return (
    <div className="ws-overlay" role="dialog" aria-modal="true" aria-labelledby="settings-title">
      <div className="ws-card">
        <h2 id="settings-title">设置 · Provider / 模型 / 密钥 / 字号</h2>
        {unconfigured && (
          <p className="ws-hint">
            尚未配置 provider/model。请选择 provider 与模型，并填写 API key（环境变量已提供时可留空，例如
            DEEPSEEK_API_KEY）。
          </p>
        )}
        {loading ? (
          <p className="ws-hint">加载 providers…</p>
        ) : (
          <>
            <label className="ws-label" htmlFor="settings-provider">
              Provider
            </label>
            <select
              id="settings-provider"
              className="settings-input"
              value={provider}
              onChange={(ev) => onProviderChange(ev.target.value)}
              disabled={saving}
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name ? `${p.name} (${p.id})` : p.id}
                </option>
              ))}
            </select>

            <label className="ws-label" htmlFor="settings-model">
              Model
            </label>
            <select
              id="settings-model"
              className="settings-input"
              value={model}
              onChange={(ev) => setModel(ev.target.value)}
              disabled={saving}
            >
              {model && !modelIds.includes(model) && <option value={model}>{model}</option>}
              {modelIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>

            <label className="ws-label" htmlFor="settings-key">
              API Key（不回显；留空保持现有密钥）
            </label>
            <input
              id="settings-key"
              className="settings-input"
              type="password"
              autoComplete="off"
              value={apiKey}
              placeholder="留空保持现有密钥"
              onChange={(ev) => setApiKey(ev.target.value)}
              disabled={saving}
            />

            <label className="ws-label" htmlFor="settings-baseurl">
              Base URL（可选）
            </label>
            <input
              id="settings-baseurl"
              className="settings-input"
              value={baseUrl}
              placeholder="默认官方端点；自定义网关时填写"
              onChange={(ev) => setBaseUrl(ev.target.value)}
              disabled={saving}
            />

            <label className="ws-label" htmlFor="settings-font-size">
              界面字号（12–22 px）
            </label>
            <input
              id="settings-font-size"
              className="settings-input"
              type="number"
              min={12}
              max={22}
              step={1}
              value={fontSize}
              onChange={(ev) => setFontSize(ev.target.value)}
              disabled={saving}
            />

            {error && (
              <div className="ws-error" role="alert">
                {error}
              </div>
            )}

            <div className="ws-actions">
              <button type="button" onClick={() => void save()} disabled={saving || !provider || !model}>
                {saving ? '保存中…' : '保存'}
              </button>
              <button type="button" className="ws-secondary" onClick={onClose} disabled={saving}>
                取消
              </button>
            </div>
          </>
        )}
        {loading && error && (
          <div className="ws-error" role="alert">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}
