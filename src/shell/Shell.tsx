import { useCallback, useEffect, useRef, useState } from 'react';
import { PanelWorkspace } from '../PanelWorkspace';
import { WorkspacePanel } from '../WorkspacePanel';
import { resolveSidecarBase, rpc, SidecarRpcError } from '../sidecar-rpc';
import { Sidebar } from './Sidebar';
import { FileView } from './FileView';
import { EventView } from './EventView';
import { ChatPage } from './ChatPage';
import { KnowledgePage } from './KnowledgePage';
import { SettingsModal, type AppConfig } from './SettingsModal';

export type Theme = 'mocha' | 'latte';

const ROOT_FILES = ['AGENTS.md', 'SOUL.md', 'preferences.md'];
const ONBOARDING_MESSAGE =
  '请查看当前工作区，按你的理解创建 AGENTS.md、SOUL.md、preferences.md，并建立第一个科目目录与 STRUCTURE.md';
const onboardingDismissedKey = (dir: string) => `sparkel.onboarding.dismissed:${dir}`;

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
  const [rootInfo, setRootInfo] = useState<{ loaded: boolean; subjects: string[]; missing: string[] }>({
    loaded: false,
    subjects: [],
    missing: ROOT_FILES,
  });
  const [subject, setSubject] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const [onboardingMessage, setOnboardingMessage] = useState(ONBOARDING_MESSAGE);
  const [queuedPrompt, setQueuedPrompt] = useState<{ subject: string | null; text: string } | null>(null);
  const [filePath, setFilePath] = useState<string | null>(null);
  const [eventsOpen, setEventsOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [page, setPage] = useState<'panel' | 'chat' | 'knowledge'>('panel');
  const [running, setRunning] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const [panelOpenRequest, setPanelOpenRequest] = useState<{ path: string; seq: number } | null>(null);
  const [chatTask, setChatTask] = useState<{
    seq: number;
    subject: string | null;
    knowledge: { id: string; statement: string };
  } | null>(null);
  const chatControl = useRef<{ stop?: () => void }>({});
  const taskSeq = useRef(0);
  const createSeq = useRef(0);
  const autoSelectSubject = useRef(true);
  const subjects = rootInfo.subjects;
  const refreshWorkspace = useCallback(() => setRefreshToken((t) => t + 1), []);
  const consumeQueuedPrompt = useCallback(() => setQueuedPrompt(null), []);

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
    autoSelectSubject.current = true;
    setRootInfo({ loaded: false, subjects: [], missing: ROOT_FILES });
  }, [base, workspaceDir]);

  useEffect(() => {
    if (!workspaceDir) {
      setOnboardingDismissed(false);
      return;
    }
    try {
      setOnboardingDismissed(localStorage.getItem(onboardingDismissedKey(workspaceDir)) === '1');
    } catch {
      setOnboardingDismissed(false);
    }
  }, [workspaceDir]);

  useEffect(() => {
    if (!base || !workspaceDir) return;
    let alive = true;
    void rpc<{ entries: { name: string; type: string }[] }>(base, 'fs_list', { path: '.' })
      .then((res) => {
        if (!alive) return;
        const dirs = res.entries
          .filter((e) => e.type === 'dir' && !e.name.includes('/'))
          .map((e) => e.name);
        const present = new Set(
          res.entries.filter((e) => e.type === 'file' && !e.name.includes('/')).map((e) => e.name),
        );
        setRootInfo({
          loaded: true,
          subjects: dirs,
          missing: ROOT_FILES.filter((name) => !present.has(name)),
        });
        if (autoSelectSubject.current) {
          autoSelectSubject.current = false;
          setSubject((prev) => (prev && dirs.includes(prev) ? prev : (dirs[0] ?? null)));
          return;
        }
        setSubject((prev) => {
          if (prev && dirs.includes(prev)) return prev;
          if (prev === null) return null;
          return dirs[0] ?? null;
        });
      })
      .catch((e) => {
        if (alive) setBanner(errorText(e));
      });
    return () => {
      alive = false;
    };
  }, [base, workspaceDir, refreshToken]);

  const toggleTheme = () => {
    const next: Theme = theme === 'mocha' ? 'latte' : 'mocha';
    setTheme(next);
    if (base) void rpc(base, 'config.update', { theme: next }).catch(() => undefined);
  };

  useEffect(() => {
    createSeq.current += 1;
    setCreateOpen(false);
    setCreateDraft('');
    setCreateError(null);
    setCreating(false);
  }, [workspaceDir]);

  const openCreateSubject = () => {
    setCreateOpen(true);
    setCreateDraft('');
    setCreateError(null);
  };

  const closeCreateSubject = () => {
    createSeq.current += 1;
    setCreateOpen(false);
    setCreateDraft('');
    setCreateError(null);
    setCreating(false);
  };

  const submitCreateSubject = async () => {
    if (!base || !workspaceDir || creating) return;
    const name = createDraft.trim();
    if (!name) {
      setCreateError('请输入科目名称');
      return;
    }
    const seq = createSeq.current + 1;
    createSeq.current = seq;
    setCreating(true);
    setCreateError(null);
    try {
      const res = await rpc<{ subject: string }>(base, 'workspace.create_subject', { name });
      if (seq !== createSeq.current) return;
      autoSelectSubject.current = false;
      setSubject(res.subject);
      setQueuedPrompt(null);
      setFilePath(null);
      setCreateOpen(false);
      setCreateDraft('');
      setCreating(false);
      refreshWorkspace();
    } catch (e) {
      if (seq !== createSeq.current) return;
      setCreating(false);
      setCreateError(errorText(e));
    }
  };

  const modelLabel =
    config?.provider && config?.model ? `${config.provider}/${config.model}` : '未配置模型';

  const openWorkspacePicker = async () => {
    if (base && workspaceDir) {
      try {
        const res = await rpc<{ panels: { dirty?: boolean }[] }>(base, 'panel_list');
        const dirty = res.panels.filter((p) => p.dirty === true).length;
        if (dirty > 0 && !window.confirm(`有 ${dirty} 个未保存的面板草稿，切换工作区会丢弃它们，继续？`)) return;
      } catch {
        // best-effort check: never block the picker when panel_list fails
      }
    }
    setPickerOpen(true);
  };

  const showWorkspacePicker = pickerOpen || (wsLoaded && workspaceDir === null);

  const onboardingVisible =
    workspaceDir !== null &&
    rootInfo.loaded &&
    !onboardingDismissed &&
    (rootInfo.missing.length > 0 || subjects.length === 0);
  const onboardingMissing = [
    rootInfo.missing.length > 0 ? `缺少根文件 ${rootInfo.missing.join('、')}` : null,
    subjects.length === 0 ? '尚无科目目录' : null,
  ]
    .filter(Boolean)
    .join('，');

  const dismissOnboarding = () => {
    setOnboardingDismissed(true);
    if (!workspaceDir) return;
    try {
      localStorage.setItem(onboardingDismissedKey(workspaceDir), '1');
    } catch {
      // dismissal also holds for this session without storage
    }
  };

  const startOnboarding = () => {
    const message = onboardingMessage.trim();
    if (!message) return;
    autoSelectSubject.current = false;
    setSubject(null);
    setFilePath(null);
    setEventsOpen(false);
    setPage('chat');
    setQueuedPrompt({ subject: null, text: message });
  };

  const openKnowledgeDetail = (targetPath: string) => {
    setEventsOpen(false);
    setFilePath(targetPath);
    setPage('panel');
  };

  const openKnowledgePanel = (panelPath: string) => {
    const owner = panelPath.includes('/') ? panelPath.split('/')[0] : null;
    autoSelectSubject.current = false;
    setSubject(owner);
    setQueuedPrompt(null);
    setFilePath(null);
    setEventsOpen(false);
    setPage('panel');
    setPanelOpenRequest((prev) => ({ path: panelPath, seq: (prev?.seq ?? 0) + 1 }));
  };

  const askKnowledge = (taskSubject: string | null, knowledge: { id: string; statement: string }) => {
    autoSelectSubject.current = false;
    setSubject(taskSubject);
    setQueuedPrompt(null);
    setFilePath(null);
    setEventsOpen(false);
    setPage('chat');
    taskSeq.current += 1;
    setChatTask({ seq: taskSeq.current, subject: taskSubject, knowledge });
  };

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
            onClick={() => void openWorkspacePicker()}
          >
            {workspaceDir ? '切换工作区' : '选择工作区'}
          </button>
          <select
            className="shell-select"
            aria-label="当前科目"
            title={subject ?? '根（无科目）'}
            value={subject ?? ''}
            onChange={(ev) => {
              autoSelectSubject.current = false;
              setSubject(ev.target.value || null);
              setQueuedPrompt(null);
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
          <button
            type="button"
            className="ws-secondary shell-small-btn"
            onClick={openCreateSubject}
            disabled={!base || !workspaceDir || creating}
            aria-label="新建科目"
          >
            ＋ 新建科目
          </button>
          {createOpen && (
            <form
              className="subject-create-form"
              onSubmit={(ev) => {
                ev.preventDefault();
                void submitCreateSubject();
              }}
            >
              <input
                className="subject-create-input"
                type="text"
                value={createDraft}
                onChange={(ev) => {
                  setCreateDraft(ev.target.value);
                  if (createError) setCreateError(null);
                }}
                onKeyDown={(ev) => {
                  if (ev.key === 'Escape' && !creating) {
                    ev.preventDefault();
                    closeCreateSubject();
                  }
                }}
                placeholder="输入科目名称（1–64 字）"
                aria-label="新科目名称"
                aria-invalid={createError ? true : undefined}
                disabled={creating}
                autoFocus
              />
              <button type="submit" className="ws-secondary shell-small-btn" disabled={creating}>
                {creating ? '创建中…' : '创建'}
              </button>
              <button
                type="button"
                className="ws-secondary shell-small-btn"
                onClick={closeCreateSubject}
                disabled={creating}
              >
                取消
              </button>
              {createError && (
                <span className="subject-create-error" role="alert">
                  {createError}
                </span>
              )}
            </form>
          )}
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
            refreshToken={refreshToken}
            onSelectSubject={(s) => {
              autoSelectSubject.current = false;
              setSubject(s);
              setQueuedPrompt(null);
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
            <button
              type="button"
              role="tab"
              id="page-tab-knowledge"
              aria-selected={page === 'knowledge'}
              aria-controls="page-knowledge"
              className={`shell-page-tab${page === 'knowledge' ? ' active' : ''}`}
              onClick={() => setPage('knowledge')}
            >
              知识点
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
            ) : onboardingVisible ? (
              <section className="onboarding-card" aria-label="工作区引导">
                <div className="onboarding-head">
                  <h2>工作区尚未初始化</h2>
                  <button
                    type="button"
                    className="ws-secondary shell-small-btn"
                    onClick={dismissOnboarding}
                    title="关闭引导（可继续手动使用）"
                  >
                    忽略
                  </button>
                </div>
                <p className="onboarding-hint">
                  当前工作区尚无初始化文件（{onboardingMissing}）。可以让 AI 按自己的理解创建和整理这些文件；也可以忽略此提示自行操作。
                </p>
                <textarea
                  className="onboarding-input"
                  rows={3}
                  value={onboardingMessage}
                  onChange={(ev) => setOnboardingMessage(ev.target.value)}
                  aria-label="首条消息"
                />
                <div className="onboarding-actions">
                  <button type="button" onClick={startOnboarding} disabled={!onboardingMessage.trim() || !base}>
                    让 AI 初始化工作区
                  </button>
                  <span className="onboarding-note">点击后切到聊天页并发送上面的消息（可在发送前修改）。</span>
                </div>
              </section>
            ) : (
              <PanelWorkspace
                theme={theme}
                workspaceDir={workspaceDir}
                subject={subject}
                refreshToken={refreshToken}
                openRequest={panelOpenRequest}
              />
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
              onWorkspaceChanged={refreshWorkspace}
              queuedPrompt={queuedPrompt}
              onQueuedPromptConsumed={consumeQueuedPrompt}
              chatTask={chatTask}
            />
          </div>
          <div
            id="page-knowledge"
            role="tabpanel"
            aria-labelledby="page-tab-knowledge"
            className="shell-page shell-page-knowledge"
            hidden={page !== 'knowledge'}
          >
            <KnowledgePage
              base={base}
              workspaceDir={workspaceDir}
              subject={subject}
              refreshToken={refreshToken}
              active={page === 'knowledge'}
              onOpenDetail={openKnowledgeDetail}
              onOpenPanel={openKnowledgePanel}
              onAskAi={askKnowledge}
              onError={setBanner}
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
            chatControl.current.stop?.();
            autoSelectSubject.current = true;
            setWorkspaceDir(dir);
            setQueuedPrompt(null);
            setFilePath(null);
            setEventsOpen(false);
            setSubject(null);
            setPanelOpenRequest(null);
            setChatTask(null);
            setPickerOpen(false);
            if (base) {
              void rpc<AppConfig>(base, 'config.get')
                .then((cfg) => {
                  setConfig(cfg);
                  if (cfg.theme === 'mocha' || cfg.theme === 'latte') setTheme(cfg.theme);
                })
                .catch(() => undefined);
            }
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}
