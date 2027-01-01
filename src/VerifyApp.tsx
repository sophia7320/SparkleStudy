import { useEffect, useRef, useState } from 'react';
import panelHtml from './panel.html?raw';
import { runVerification, type VerificationResults } from './verify';
import { PanelWorkspace } from './PanelWorkspace';
import { PocPanel } from './PocPanel';
import { AssetPanel } from './AssetPanel';
import { WorkspacePanel } from './WorkspacePanel';
import './styles.css';

type Theme = 'mocha' | 'latte';

/** Legacy verification page, mounted only with VITE_AUTOCLOSE=1 / VITE_POC_AUTORUN=1 / ?verify=1. */
export function VerifyApp() {
  const [theme, setTheme] = useState<Theme>(() =>
    document.documentElement.dataset.theme === 'latte' ? 'latte' : 'mocha',
  );
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const started = useRef(false);
  const [running, setRunning] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [results, setResults] = useState<VerificationResults | null>(null);
  const [workspaceDir, setWorkspaceDir] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const showWorkspacePicker = pickerOpen || workspaceDir === null;
  const workspaceLabel = workspaceDir
    ? (workspaceDir.split('/').filter(Boolean).at(-1) ?? workspaceDir)
    : '未设置工作区';

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const log = (message: string) => {
    setLogs((prev) => [...prev, `${new Date().toISOString().slice(11, 23)} ${message}`]);
  };

  const run = async () => {
    const iframe = iframeRef.current;
    if (!iframe || running) return;
    setRunning(true);
    setResults(null);
    setLogs([]);
    try {
      const res = await runVerification(iframe, log);
      setResults(res);
    } catch (e) {
      log(`fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    } finally {
      setRunning(false);
    }
  };

  return (
    <main>
      <header className="topbar">
        <div>
          <h1>SparkelStudy · Tauri 2 minimal verification</h1>
          <p>React 19 + Vite + TS host · sandboxed iframe panel · Node sidecar</p>
        </div>
        <div className="topbar-actions">
          <span className="workspace-pill" title={workspaceDir ?? '未设置工作区'}>
            工作区：{workspaceLabel}
          </span>
          <button
            type="button"
            className="theme-toggle"
            onClick={() => setPickerOpen(true)}
            aria-label="切换工作区 / Switch workspace"
          >
            {workspaceDir ? '切换工作区' : '选择工作区'}
          </button>
          <button
            type="button"
            className="theme-toggle"
            onClick={() => setTheme((t) => (t === 'mocha' ? 'latte' : 'mocha'))}
            aria-label="切换主题 / Toggle theme"
          >
            {theme === 'mocha' ? '浅色 / Light' : '深色 / Dark'}
          </button>
          <button type="button" onClick={() => void run()} disabled={running}>
            {running ? 'Running…' : '重新运行 / Re-run'}
          </button>
        </div>
      </header>

      <PanelWorkspace theme={theme} workspaceDir={workspaceDir} subject={null} />

      <section className="grid">
        <div className="panel">
          <div className="panel-label">Host React app · sandboxed iframe below (sandbox="allow-scripts")</div>
          <iframe
            ref={iframeRef}
            title="AI workspace panel"
            sandbox="allow-scripts"
            srcDoc={panelHtml}
            onLoad={() => {
              if (started.current) return;
              started.current = true;
              void run();
            }}
          />
        </div>

        <div className="side">
          <div className="panel-label">Self-check logs</div>
          <pre className="logs">{logs.join('\n') || 'starting…'}</pre>
          {results && (
            <div className={`summary ${results.allPass ? 'ok' : 'fail'}`}>
              {results.allPass ? 'ALL PASS' : 'SOME CHECKS FAILED'}
            </div>
          )}
          {results && <pre className="json">{JSON.stringify(results, null, 2)}</pre>}
        </div>
      </section>

      <PocPanel />

      <AssetPanel />

      {showWorkspacePicker && (
        <WorkspacePanel
          configured={workspaceDir !== null}
          currentDir={workspaceDir}
          onConfigured={(dir) => {
            setWorkspaceDir(dir);
            setPickerOpen(false);
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </main>
  );
}
