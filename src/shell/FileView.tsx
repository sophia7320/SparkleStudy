import { useCallback, useEffect, useRef, useState } from 'react';
import { rpc, SidecarRpcError } from '../sidecar-rpc';
import { MarkdownText } from './MarkdownText';

const ROOT_FILES = ['AGENTS.md', 'SOUL.md', 'preferences.md'];

interface TextResult {
  kind: 'text';
  content: string;
  version: number;
  truncated?: boolean;
}

interface ImageResult {
  kind: 'image';
  mime: string;
  data_base64: string;
  size?: number;
  version?: number;
}

interface BinaryResult {
  kind: 'binary';
  size: number;
  version?: number;
}

type ReadResult = TextResult | ImageResult | BinaryResult;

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

const HTML_PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; script-src 'unsafe-inline'";

function previewKindFor(path: string): 'markdown' | 'html' | null {
  if (/\.(md|markdown)$/i.test(path)) return 'markdown';
  if (/\.html?$/i.test(path)) return 'html';
  return null;
}

// CSP meta must precede any preview content script; keep doctype first so rendering stays in standards mode.
function htmlPreviewDocument(content: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(content);
  const at = doctype ? doctype[0].length : 0;
  return `${content.slice(0, at)}${meta}${content.slice(at)}`;
}

export function FileView({ base, path, onBack, onError }: Props) {
  const segments = path.split('/');
  const forbidden = segments.includes('.git');
  const sparkel = segments.includes('.sparkel');
  const structure = path === 'STRUCTURE.md' || path.endsWith('/STRUCTURE.md');
  const editable = !forbidden && !sparkel && !structure;
  const deletable = editable && path.includes('/');
  const [kind, setKind] = useState<'text' | 'image' | 'binary'>('text');
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [binarySize, setBinarySize] = useState(0);
  const [content, setContent] = useState('');
  const [original, setOriginal] = useState('');
  const [version, setVersion] = useState<number | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [missing, setMissing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview');
  const previewKind = previewKindFor(path);
  const opSeqRef = useRef(0);

  const load = useCallback(async () => {
    if (!base) {
      setLoading(false);
      return;
    }
    if (forbidden) {
      setLoading(false);
      const message = '禁止访问 .git';
      setError(message);
      onError(message);
      return;
    }
    const seq = ++opSeqRef.current;
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await rpc<ReadResult>(base, 'user_read', { path });
      if (seq !== opSeqRef.current) return;
      setKind(res.kind);
      if (res.kind === 'text') {
        setContent(res.content);
        setOriginal(res.content);
        setVersion(res.version);
        setTruncated(res.truncated === true);
        setImageUrl(null);
        setBinarySize(0);
      } else if (res.kind === 'image') {
        setContent('');
        setOriginal('');
        setVersion(res.version ?? null);
        setTruncated(false);
        setImageUrl(`data:${res.mime};base64,${res.data_base64}`);
        setBinarySize(res.size ?? 0);
      } else {
        setContent('');
        setOriginal('');
        setVersion(res.version ?? null);
        setTruncated(false);
        setImageUrl(null);
        setBinarySize(res.size);
      }
      setMissing(false);
    } catch (e) {
      if (seq !== opSeqRef.current) return;
      if (e instanceof SidecarRpcError && e.code === 'E_NOT_FOUND' && editable) {
        setKind('text');
        setContent('');
        setOriginal('');
        setVersion(null);
        setTruncated(false);
        setImageUrl(null);
        setBinarySize(0);
        setMissing(true);
      } else {
        const message = describeError(e);
        setError(message);
        onError(message);
      }
    } finally {
      if (seq === opSeqRef.current) setLoading(false);
    }
  }, [base, path, editable, forbidden, onError]);

  useEffect(() => {
    opSeqRef.current += 1;
    setKind('text');
    setImageUrl(null);
    setBinarySize(0);
    setContent('');
    setOriginal('');
    setVersion(null);
    setTruncated(false);
    setMissing(false);
    setError(null);
    setNotice(null);
    setSaving(false);
    setViewMode('preview');
    void load();
  }, [load]);

  const save = async () => {
    if (!base || saving) return;
    const seq = opSeqRef.current;
    const savePath = path;
    const saveContent = content;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      // No writer field => host records actor "user" (root_file_edit / preference_edit).
      const res = await rpc<{ version: number }>(base, 'fs_write', { path: savePath, content: saveContent, mode: 'upsert' });
      if (seq !== opSeqRef.current) return;
      setOriginal(saveContent);
      setVersion(res.version);
      setMissing(false);
      setNotice(`已保存（v${res.version}）`);
    } catch (e) {
      if (seq === opSeqRef.current) setError(describeError(e));
    } finally {
      if (seq === opSeqRef.current) setSaving(false);
    }
  };

  const remove = async () => {
    if (!base || saving) return;
    if (!window.confirm(`确认删除 ${path}？此操作不可撤销。`)) return;
    const seq = opSeqRef.current;
    const removePath = path;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await rpc(base, 'fs_delete', { path: removePath });
      if (seq === opSeqRef.current) onBack();
    } catch (e) {
      if (seq === opSeqRef.current) setError(describeError(e));
    } finally {
      if (seq === opSeqRef.current) setSaving(false);
    }
  };

  const dirty = content !== original;

  useEffect(() => {
    if (!editable) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (!(ev.ctrlKey || ev.metaKey) || ev.altKey || ev.key.toLowerCase() !== 's') return;
      ev.preventDefault();
      if (dirty && !saving) void save();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editable, dirty, saving, save]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (ev: BeforeUnloadEvent) => {
      ev.preventDefault();
      ev.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const handleBack = () => {
    if (dirty && !window.confirm('有未保存的更改，确定放弃并返回？')) return;
    onBack();
  };
  const canPreview = previewKind !== null && kind === 'text' && !missing && !loading;
  const tagLabel = forbidden
    ? '禁止访问'
    : sparkel
      ? '.sparkel（只读）'
      : structure
        ? 'STRUCTURE.md（只读）'
        : ROOT_FILES.includes(path)
          ? '根文件，可编辑'
          : '可编辑';

  return (
    <section className="file-view">
      <header className="file-head">
        <button type="button" className="ws-secondary shell-small-btn" onClick={handleBack}>
          返回面板
        </button>
        <span className="file-path" title={path}>
          {path}
        </span>
        <span className="file-tag">{tagLabel}</span>
        {version !== null && <span className="file-version">v{version}</span>}
        {dirty && <span className="file-dirty">● 未保存</span>}
        <div className="file-actions">
          {canPreview && (
            <div className="file-mode-toggle" role="group" aria-label="查看模式">
              <button
                type="button"
                className={viewMode === 'preview' ? 'is-active' : undefined}
                aria-pressed={viewMode === 'preview'}
                onClick={() => setViewMode('preview')}
              >
                预览
              </button>
              <button
                type="button"
                className={viewMode === 'source' ? 'is-active' : undefined}
                aria-pressed={viewMode === 'source'}
                onClick={() => setViewMode('source')}
              >
                源码
              </button>
            </div>
          )}
          {(editable || sparkel) && (
            <>
              {editable && kind === 'text' && (
                <button type="button" onClick={() => void save()} disabled={!base || saving || !dirty}>
                  {saving ? '保存中…' : '保存'}
                </button>
              )}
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
      ) : kind === 'image' && imageUrl ? (
        <div className="file-image-wrap">
          <img className="file-image" src={imageUrl} alt={path} />
        </div>
      ) : kind === 'binary' ? (
        <div className="panel-placeholder">二进制文件（{binarySize} 字节），无法以文本显示。</div>
      ) : previewKind && kind === 'text' && !missing && viewMode === 'preview' ? (
        previewKind === 'markdown' ? (
          <div className="file-md">
            <MarkdownText text={content} base={base} />
          </div>
        ) : (
          <iframe
            className="file-html-frame"
            title={`预览 ${path}`}
            sandbox="allow-scripts"
            srcDoc={htmlPreviewDocument(content)}
          />
        )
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
