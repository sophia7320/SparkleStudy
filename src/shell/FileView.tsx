import { useCallback, useEffect, useState } from 'react';
import { rpc, SidecarRpcError } from '../sidecar-rpc';

const ROOT_FILES = ['AGENTS.md', 'SOUL.md', 'preferences.md'];
const HIDDEN_SEGMENTS = ['.sparkel', '.git'];

interface ReadResult {
  content: string;
  version: number;
  truncated?: boolean;
  writing?: { writer: string } | null;
}

interface Props {
  base: string | null;
  path: string;
  onBack: () => void;
  onError: (message: string) => void;
}

function describeError(err: unknown): string {
  if (err instanceof SidecarRpcError) {
    if (err.code === 'E_LOCK_TIMEOUT') return `面板正被 AI 写入（${err.code}：${err.message}）`;
    return `${err.code}: ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export function FileView({ base, path, onBack, onError }: Props) {
  const forbidden = path.split('/').some((seg) => HIDDEN_SEGMENTS.includes(seg));
  const structure = path === 'STRUCTURE.md' || path.endsWith('/STRUCTURE.md');
  const editable = !forbidden && !structure;
  const deletable = editable && path.includes('/');
  const [content, setContent] = useState('');
  const [original, setOriginal] = useState('');
  const [version, setVersion] = useState<number | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [missing, setMissing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!base) {
      setLoading(false);
      return;
    }
    if (forbidden) {
      setLoading(false);
      const message = '禁止访问 .sparkel / .git';
      setError(message);
      onError(message);
      return;
    }
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await rpc<ReadResult>(base, 'fs_read', { path });
      setContent(res.content);
      setOriginal(res.content);
      setVersion(res.version);
      setTruncated(res.truncated === true);
      setMissing(false);
    } catch (e) {
      if (e instanceof SidecarRpcError && e.code === 'E_NOT_FOUND' && editable) {
        setContent('');
        setOriginal('');
        setVersion(null);
        setTruncated(false);
        setMissing(true);
      } else {
        const message = describeError(e);
        setError(message);
        onError(message);
      }
    } finally {
      setLoading(false);
    }
  }, [base, path, editable, forbidden, onError]);

  useEffect(() => {
    setContent('');
    setOriginal('');
    setVersion(null);
    setTruncated(false);
    setMissing(false);
    setError(null);
    setNotice(null);
    void load();
  }, [load]);

  const save = async () => {
    if (!base || saving) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      // No writer field => host records actor "user" (root_file_edit / preference_edit).
      const res = await rpc<{ version: number }>(base, 'fs_write', { path, content, mode: 'upsert' });
      setOriginal(content);
      setVersion(res.version);
      setMissing(false);
      setNotice(`已保存（v${res.version}）`);
    } catch (e) {
      const message = describeError(e);
      setError(message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!base || saving) return;
    if (!window.confirm(`确认删除 ${path}？此操作不可撤销。`)) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await rpc(base, 'fs_delete', { path });
      onBack();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setSaving(false);
    }
  };

  const dirty = content !== original;
  const tagLabel = forbidden
    ? '禁止访问'
    : structure
      ? 'STRUCTURE.md（只读）'
      : ROOT_FILES.includes(path)
        ? '根文件 · 可编辑'
        : '可编辑';

  return (
    <section className="file-view">
      <header className="file-head">
        <button type="button" className="ws-secondary shell-small-btn" onClick={onBack}>
          ← 面板
        </button>
        <span className="file-path" title={path}>
          {path}
        </span>
        <span className="file-tag">{tagLabel}</span>
        {version !== null && <span className="file-version">v{version}</span>}
        {dirty && <span className="file-dirty">● 未保存</span>}
        <div className="file-actions">
          {editable && (
            <>
              <button type="button" onClick={() => void save()} disabled={!base || saving || !dirty}>
                {saving ? '保存中…' : '保存'}
              </button>
              <button type="button" className="ws-secondary shell-small-btn" onClick={() => void load()} disabled={saving}>
                重新载入
              </button>
            </>
          )}
          {deletable && !missing && (
            <button
              type="button"
              className="ws-secondary shell-small-btn file-delete"
              onClick={() => void remove()}
              disabled={!base || saving}
            >
              删除
            </button>
          )}
        </div>
      </header>

      {error && (
        <div className="panel-error" role="alert">
          {error}
        </div>
      )}
      {notice && <div className="file-notice">{notice}</div>}
      {truncated && <div className="file-notice">文件超过 256KB，仅显示前部内容。</div>}
      {missing && <div className="file-notice">文件尚不存在；编辑后点击保存将创建 {path}。</div>}

      {loading ? (
        <div className="panel-placeholder">加载文件…</div>
      ) : editable ? (
        <textarea
          className="file-editor"
          value={content}
          onChange={(ev) => setContent(ev.target.value)}
          spellCheck={false}
          aria-label={`编辑 ${path}`}
        />
      ) : (
        <pre className="file-content">{content || '（空文件）'}</pre>
      )}
    </section>
  );
}
