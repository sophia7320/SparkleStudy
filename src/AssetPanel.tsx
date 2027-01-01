import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveSidecarBase, rpc, SidecarRpcError } from './sidecar-rpc';

interface AssetItem {
  asset_id: string;
  name: string;
  mime: string;
  kind: string;
  size: number;
  extract_status?: string;
  page_count?: number;
  subject?: string;
}

const KIND_LABEL: Record<string, string> = { text: '文本', image: '图片', pdf: 'PDF' };
const STATUS_LABEL: Record<string, string> = {
  ok: '抽取完成',
  partial: '部分抽取',
  no_text: '无可抽文本',
  none: '原图留存',
  missing: '未抽取',
};

function readBase64(file: File): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const reader = new FileReader();
  reader.onload = () => {
    const result = typeof reader.result === 'string' ? reader.result : '';
    const comma = result.indexOf(',');
    resolve(comma >= 0 ? result.slice(comma + 1) : '');
  };
  reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'));
  reader.readAsDataURL(file);
  return promise;
}

export function AssetPanel() {
  const [base, setBase] = useState<string | null>(null);
  const [assets, setAssets] = useState<AssetItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async (targetBase: string) => {
    try {
      const res = await rpc<{ assets: AssetItem[] }>(targetBase, 'asset_list', {});
      setAssets(res.assets ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    let alive = true;
    resolveSidecarBase()
      .then((resolved) => {
        if (!alive) return;
        setBase(resolved);
        void refresh(resolved);
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, [refresh]);

  const upload = async (file: File) => {
    if (!base) return;
    setUploading(true);
    setError(null);
    try {
      const data_base64 = await readBase64(file);
      await rpc(base, 'asset.upload', { name: file.name, mime: file.type || '', data_base64 });
      await refresh(base);
    } catch (e) {
      setError(e instanceof SidecarRpcError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  return (
    <section className="asset-panel">
      <div className="asset-panel-head">
        <div>
          <div className="panel-label">资料摄入</div>
          <div className="asset-panel-meta">文本 / 图片 / PDF 上传与抽取</div>
        </div>
        <div>
          <input
            ref={inputRef}
            id="asset-upload-input"
            className="asset-file"
            type="file"
            accept=".txt,.md,.json,.csv,.js,.ts,.log,.pdf,.png,.jpg,.jpeg,.webp,.gif,text/*,application/pdf,image/*"
            disabled={!base || uploading}
            onChange={(ev) => {
              const file = ev.target.files?.[0];
              if (file) void upload(file);
            }}
          />
          <label className={`asset-upload-btn${!base || uploading ? ' disabled' : ''}`} htmlFor="asset-upload-input">
            {uploading ? '上传中…' : '添加附件'}
          </label>
        </div>
      </div>

      {error && <div className="asset-panel-error">{error}</div>}

      <div className="asset-list" aria-live="polite">
        {assets.length === 0 ? (
          <div className="asset-panel-empty">暂无素材。选择文件上传后显示素材列表与抽取状态。</div>
        ) : (
          assets.map((asset) => (
            <div className="asset-item" key={asset.asset_id}>
              <div className="asset-item-head">
                <span className="asset-name" title={asset.name}>
                  {asset.name}
                </span>
                <span className="asset-kind">{KIND_LABEL[asset.kind] ?? asset.kind}</span>
                <span className={`asset-status ${asset.extract_status ?? 'none'}`}>
                  {STATUS_LABEL[asset.extract_status ?? 'none'] ?? asset.extract_status}
                  {asset.kind === 'pdf' && asset.page_count ? ` · ${asset.page_count} 页` : ''}
                </span>
              </div>
              <div className="asset-item-meta">
                {asset.asset_id} · {asset.mime} · {Math.max(1, Math.round(asset.size / 1024))} KB
                {asset.subject ? ` · ${asset.subject}` : ''}
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
