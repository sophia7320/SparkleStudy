import { useEffect, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { SidecarRpcError, isTauri, resolveSidecarBase, rpc } from './sidecar-rpc';

interface WorkspaceGetResult {
  workspace_dir: string | null;
  configured: boolean;
  stored?: string | null;
}

interface InspectResult {
  path: string;
  exists: boolean;
  is_dir: boolean;
  non_empty: boolean;
  is_git_repo: boolean;
}

interface UseResult {
  workspace_dir: string;
  created: boolean;
  non_empty: boolean;
  git: { reused: boolean; initialized: boolean };
  gitignore: { created: boolean };
}

interface Props {
  configured: boolean;
  currentDir: string | null;
  onConfigured: (dir: string) => void;
  onClose: () => void;
}

function errorText(err: unknown): string {
  if (err instanceof SidecarRpcError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

export function WorkspacePanel({ configured, currentDir, onConfigured, onClose }: Props) {
  const [base, setBase] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pathInput, setPathInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [pending, setPending] = useState<InspectResult | null>(null);

  const checkInitial = async () => {
    setLoading(true);
    setError(null);
    try {
      const resolved = await resolveSidecarBase();
      setBase(resolved);
      if (currentDir === null) {
        const res = await rpc<WorkspaceGetResult>(resolved, 'workspace.get');
        if (res.configured && res.workspace_dir) onConfigured(res.workspace_dir);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void checkInitial();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const browse = async () => {
    if (!isTauri()) {
      setError('文件夹选择器仅在 Tauri 应用内可用；请直接输入路径');
      return;
    }
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: '选择工作区文件夹（可在对话框内新建文件夹）',
      });
      if (typeof selected === 'string') {
        setPathInput(selected);
        setPending(null);
        setError(null);
        setSuccess(null);
      }
    } catch (e) {
      setError(`无法打开文件夹选择器：${errorText(e)}（可直接输入路径）`);
    }
  };

  const useWorkspace = async (target: string, confirm: boolean) => {
    if (!base) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await rpc<UseResult>(
        base,
        'workspace.use',
        confirm ? { path: target, confirm: true } : { path: target },
      );
      setPending(null);
      setSuccess(
        `${res.git.initialized ? '已 git init' : '复用已有 git 仓库'}${
          res.gitignore.created ? '，已写入默认 .gitignore' : '，保留已有 .gitignore'
        }`,
      );
      onConfigured(res.workspace_dir);
    } catch (e) {
      if (e instanceof SidecarRpcError && e.code === 'E_CONFIRM_REQUIRED') {
        try {
          const info = await rpc<InspectResult>(base, 'workspace.inspect', { path: target });
          setPending(info);
        } catch {
          // keep original error
        }
      }
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const target = pathInput.trim();
    if (!target || busy || !base) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const info = await rpc<InspectResult>(base, 'workspace.inspect', { path: target });
      if (info.exists && !info.is_dir) {
        setPending(null);
        setError('该路径不是文件夹');
        setBusy(false);
        return;
      }
      if (info.exists && info.non_empty) {
        setPending(info);
        setBusy(false);
        return;
      }
      setBusy(false);
      await useWorkspace(target, false);
    } catch (e) {
      setBusy(false);
      setError(errorText(e));
    }
  };

  return (
    <div className="ws-overlay" role="dialog" aria-modal="true" aria-labelledby="ws-title">
      <div className="ws-card">
        <h2 id="ws-title">选择工作区</h2>
        <p className="ws-hint">
          工作区没有默认位置。选择已有文件夹，或输入不存在的路径以新建文件夹。宿主会按需
          git init 并写入默认 .gitignore（已有 .gitignore 不覆盖）。
        </p>
        {currentDir && <p className="ws-current">当前：{currentDir}</p>}

        {loading ? (
          <p className="ws-hint">读取工作区配置…</p>
        ) : (
          <form onSubmit={(ev) => void onSubmit(ev)}>
            <label className="ws-label" htmlFor="ws-path">
              工作区文件夹路径
            </label>
            <div className="ws-row">
              <input
                id="ws-path"
                value={pathInput}
                onChange={(ev) => {
                  setPathInput(ev.target.value);
                  setPending(null);
                  setError(null);
                }}
                placeholder="/home/user/study-workspace"
                disabled={busy}
                autoFocus
              />
              <button type="button" className="ws-secondary" onClick={() => void browse()} disabled={busy}>
                浏览…
              </button>
            </div>
            <div className="ws-actions">
              <button type="submit" disabled={busy || !pathInput.trim() || !base}>
                {busy ? '处理中…' : '使用此工作区'}
              </button>
              {configured && (
                <button type="button" className="ws-secondary" onClick={onClose} disabled={busy}>
                  取消
                </button>
              )}
              {!base && !error && (
                <button type="button" className="ws-secondary" onClick={() => void checkInitial()}>
                  重试连接
                </button>
              )}
            </div>
          </form>
        )}

        {pending && (
          <div className="ws-confirm">
            <p>
              目录非空：{pending.path}
              {pending.is_git_repo ? '（已是 git 仓库，将复用）' : '（将在此执行 git init）'}
            </p>
            <p>确认使用该文件夹作为工作区？</p>
            <div className="ws-actions">
              <button type="button" onClick={() => void useWorkspace(pending.path, true)} disabled={busy}>
                确认使用
              </button>
              <button type="button" className="ws-secondary" onClick={() => setPending(null)} disabled={busy}>
                取消
              </button>
            </div>
          </div>
        )}

        {success && <div className="ws-success">{success}</div>}
        {error && (
          <div className="ws-error" role="alert">
            {error}
            {!base && (
              <button type="button" className="ws-secondary" onClick={() => void checkInitial()}>
                重试
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
