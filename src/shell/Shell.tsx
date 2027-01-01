import { useEffect, useRef, useState } from 'react';
import { PanelWorkspace } from '../PanelWorkspace';
import { WorkspacePanel } from '../WorkspacePanel';
import { resolveSidecarBase, rpc, SidecarRpcError } from '../sidecar-rpc';
import { Sidebar } from './Sidebar';
import { FileView } from './FileView';
import { EventView } from './EventView';
import { ChatPage } from './ChatPage';
import { SettingsModal, type AppConfig } from './SettingsModal';

export type Theme = 'mocha' | 'latte';

function errorText(err: unknown): string {
  if (err instanceof SidecarRpcError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

export function Shell() {
  const [base, setBase] = useState<string | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [theme, setTheme] = useState<Theme>(() =>
    document.documentElement.dataset.theme === 'latte' ? 'latte' : 'mocha',
  );
  const [workspaceDir, setWorkspaceDir] = useState<string | null>(null);
  const [wsLoaded, setWsLoaded] = useState(false);
  const [subjects, setSubjects] = useState<string[]>([]);
  const [subject, setSubject] = useState<string | null>(null);
  const [filePath, setFilePath] = useState<string | null>(null);
  const [eventsOpen, setEventsOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [page, setPage] = useState<'panel' | 'chat'>('panel');
  const [running, setRunning] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const chatControl = useRef<{ stop?: () => void }>({});

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const size = config?.font_size;
    if (typeof size === 'number' && Number.isFinite(size)) {
      document.documentElement.style.setProperty('--font-size-base', `${size}px`);
    }
  }, [config?.font_size]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const b = await resolveSidecarBase();
        if (!alive) return;
        setBase(b);
        try {
          const cfg = await rpc<AppConfig>(b, 'config.get');
          if (!alive) return;
          setConfig(cfg);
          if (cfg.theme === 'mocha' || cfg.theme === 'latte') setTheme(cfg.theme);
        } catch (e) {
          if (alive) setBanner(errorText(e));
        }
        try {
          const ws = await rpc<{ configured: boolean; workspace_dir: string | null }>(b, 'workspace.get');
          if (!alive) return;
          setWorkspaceDir(ws.configured ? ws.workspace_dir : null);
        } catch (e) {
          if (alive) setBanner(errorText(e));
        }
      } catch (e) {
        if (alive) setBanner(errorText(e));
      } finally {
        if (alive) setWsLoaded(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!base || !workspaceDir) {
      setSubjects([]);
      return;
    }
    let alive = true;
    void rpc<{ entries: { name: string; type: string }[] }>(base, 'fs_list', { path: '.' })
      .then((res) => {
        if (!alive) return;
        const dirs = res.entries
          .filter((e) => e.type === 'dir' && !e.name.includes('/'))
          .map((e) => e.name);
        setSubjects(dirs);
        setSubject((prev) => (prev && dirs.includes(prev) ? prev : (dirs[0] ?? null)));
      })
      .catch((e) => {
        if (alive) setBanner(errorText(e));
      });
    return () => {
      alive = false;
    };
  }, [base, workspaceDir]);

  const toggleTheme = () => {
    const next: Theme = theme === 'mocha' ? 'latte' : 'mocha';
    setTheme(next);
    if (base) void rpc(base, 'config.update', { theme: next }).catch(() => undefined);
  };

  const modelLabel =
    config?.provider && config?.model ? `${config.provider}/${config.model}` : '未配置模型';

  const showWorkspacePicker = pickerOpen || (wsLoaded && workspaceDir === null);

  return (
    <div className="app-shell">
      <header className="shell-topbar">
        <div className="shell-topbar-group">
          <button
            type="button"
            className="ws-secondary shell-icon-btn"
            onClick={() => setSidebarOpen((v) => !v)}
            title={sidebarOpen ? '收起侧栏' : '展开侧栏'}
            aria-label="切换侧栏"
          >
            ☰
          </button>
          <span className="workspace-pill" title={workspaceDir ?? '未设置工作区'}>
            {workspaceDir ?? '未设置工作区'}
          </span>
          <button
            type="button"
            className="ws-secondary shell-small-btn"
            onClick={() => setPickerOpen(true)}
          >
            {workspaceDir ? '切换工作区' : '选择工作区'}
          </button>
          <select
            className="shell-select"
            aria-label="当前科目"
            title={subject ?? '根（无科目）'}
            value={subject ?? ''}
            onChange={(ev) => {
              setSubject(ev.target.value || null);
              setFilePath(null);
            }}
            disabled={!workspaceDir}
          >
            <option value="">根（无科目）</option>
            {subjects.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>

        <div className="shell-topbar-group">
          <span className="shell-model" title={modelLabel}>
            {modelLabel}
          </span>
          <button
            type="button"
            className="ws-secondary shell-small-btn"
            onClick={() => setSettingsOpen(true)}
            disabled={!base}
          >
            设置
          </button>
          <span className={`run-dot${running ? ' running' : ''}`} aria-label="agent 状态" />
          <span className="shell-run-label">{running ? '运行中' : '空闲'}</span>
          <button
            type="button"
            className="shell-small-btn shell-stop-btn"
            onClick={() => chatControl.current.stop?.()}
            disabled={!running}
          >
            停止
          </button>
          <button type="button" className="ws-secondary shell-small-btn" onClick={toggleTheme}>
            {theme === 'mocha' ? '浅色' : '深色'}
          </button>
        </div>
      </header>

      {banner && (
        <div className="shell-banner" role="alert">
          <span>{banner}</span>
          <button type="button" className="ws-secondary shell-small-btn" onClick={() => setBanner(null)}>
            关闭
          </button>
        </div>
      )}

      <div className="shell-body">
        {sidebarOpen && (
          <Sidebar
            base={base}
            workspaceDir={workspaceDir}
            subject={subject}
            subjects={subjects}
            onSelectSubject={(s) => {
              setSubject(s);
              setFilePath(null);
            }}
            onOpenFile={(p) => {
              setFilePath(p);
              setEventsOpen(false);
            }}
            activeFile={filePath}
            eventsOpen={eventsOpen}
            onOpenEvents={() => {
              setEventsOpen(true);
              setFilePath(null);
            }}
            onError={setBanner}
          />
        )}
        <div className="shell-main">
          <div className="shell-page-tabs" role="tablist" aria-label="主区页面">
            <button
              type="button"
              role="tab"
              id="page-tab-panel"
              aria-selected={page === 'panel'}
              aria-controls="page-panel"
              className={`shell-page-tab${page === 'panel' ? ' active' : ''}`}
              onClick={() => setPage('panel')}
            >
              面板
            </button>
            <button
              type="button"
              role="tab"
              id="page-tab-chat"
              aria-selected={page === 'chat'}
              aria-controls="page-chat"
              className={`shell-page-tab${page === 'chat' ? ' active' : ''}`}
              onClick={() => setPage('chat')}
            >
              聊天
            </button>
          </div>
          <div
            id="page-panel"
            role="tabpanel"
            aria-labelledby="page-tab-panel"
            className="shell-page shell-page-panel"
            hidden={page !== 'panel'}
            inert={page !== 'panel'}
          >
            {eventsOpen ? (
              <EventView
                base={base}
                workspaceDir={workspaceDir}
                subject={subject}
                onBack={() => setEventsOpen(false)}
                onError={setBanner}
              />
            ) : filePath ? (
              <FileView
                base={base}
                path={filePath}
                onBack={() => setFilePath(null)}
                onError={setBanner}
              />
            ) : (
              <PanelWorkspace theme={theme} workspaceDir={workspaceDir} subject={subject} />
            )}
          </div>
          <div
            id="page-chat"
            role="tabpanel"
            aria-labelledby="page-tab-chat"
            className="shell-page shell-page-chat"
            hidden={page !== 'chat'}
          >
            <ChatPage
              base={base}
              workspaceDir={workspaceDir}
              subject={subject}
              control={chatControl}
              onRunningChange={setRunning}
            />
          </div>
        </div>
      </div>

      {settingsOpen && base && (
        <SettingsModal
          base={base}
          config={config}
          onSaved={(cfg) => {
            setConfig(cfg);
            if (cfg.theme === 'mocha' || cfg.theme === 'latte') setTheme(cfg.theme);
            setSettingsOpen(false);
          }}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {showWorkspacePicker && (
        <WorkspacePanel
          configured={workspaceDir !== null}
          currentDir={workspaceDir}
          onConfigured={(dir) => {
            setWorkspaceDir(dir);
            setFilePath(null);
            setEventsOpen(false);
            setSubject(null);
            setPickerOpen(false);
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}
