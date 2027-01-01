import {
  Children,
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode,
} from 'react';
import ReactMarkdown, { type Components, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import 'katex/dist/katex.min.css';
import { rpc } from '../sidecar-rpc';

const MarkdownBaseContext = createContext<string | null>(null);
const MarkdownStreamingContext = createContext(false);

const mathRehypeOptions = { errorColor: 'var(--red)', strict: 'ignore' };

// remark-math parses single-line `$$...$$` as inline math; promote standalone ones to display blocks.
function remarkDisplayDollars() {
  return (tree: { children: unknown[] }, file: { value?: unknown }) => {
    const source = typeof file.value === 'string' ? file.value : '';
    type MdNode = {
      type: string;
      value?: string;
      children?: MdNode[];
      position?: { start: { offset?: number }; end: { offset?: number } };
    };
    const nodes = tree.children as MdNode[];
    tree.children = nodes.flatMap((node) => {
      if (node.type !== 'paragraph' || node.children?.length !== 1) return [node];
      const child = node.children[0];
      if (child.type !== 'inlineMath') return [node];
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      if (start === undefined || end === undefined) return [node];
      const raw = source.slice(start, end);
      if (!raw.startsWith('$$') || !raw.endsWith('$$')) return [node];
      const value = child.value ?? '';
      return [
        {
          type: 'math',
          value,
          data: {
            hName: 'pre',
            hChildren: [
              {
                type: 'element',
                tagName: 'code',
                properties: { className: ['language-math', 'math-display'] },
                children: [{ type: 'text', value }],
              },
            ],
          },
        },
      ];
    });
  };
}

function paragraphEnd(source: string, from: number): number {
  const blank = source.indexOf('\n\n', from);
  return blank === -1 ? source.length : blank;
}

function findUnescaped(source: string, needle: string, from: number, end: number): number {
  let i = source.indexOf(needle, from);
  while (i !== -1 && i < end) {
    let backslashes = 0;
    for (let j = i - 1; j >= 0 && source[j] === '\\'; j -= 1) backslashes += 1;
    if (backslashes % 2 === 0) return i;
    i = source.indexOf(needle, i + 1);
  }
  return -1;
}

function findBacktickRun(source: string, from: number, len: number, end: number): number {
  let i = source.indexOf('`', from);
  while (i !== -1 && i < end) {
    let run = 1;
    while (source[i + run] === '`') run += 1;
    if (run === len && i + run <= end) return i;
    i = source.indexOf('`', i + run);
  }
  return -1;
}

// Convert \(...\) and \[...\] to remark-math delimiters, skipping fenced and inline code and
// leaving unclosed delimiters untouched so streaming output stays literal.
export function normalizeMathDelimiters(source: string): string {
  let out = '';
  let i = 0;
  let fence: { char: string; len: number } | null = null;
  const n = source.length;
  const atLineStart = (idx: number) => idx === 0 || source[idx - 1] === '\n';
  while (i < n) {
    if (atLineStart(i)) {
      const lineEnd = source.indexOf('\n', i);
      const end = lineEnd === -1 ? n : lineEnd;
      const line = source.slice(i, end);
      if (fence) {
        const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = null;
        out += source.slice(i, lineEnd === -1 ? n : lineEnd + 1);
        i = lineEnd === -1 ? n : lineEnd + 1;
        continue;
      }
      const open = /^[ \t]*(`{3,}|~{3,})/.exec(line);
      if (open) {
        fence = { char: open[1][0], len: open[1].length };
        out += source.slice(i, lineEnd === -1 ? n : lineEnd + 1);
        i = lineEnd === -1 ? n : lineEnd + 1;
        continue;
      }
    }
    const ch = source[i];
    if (ch === '`') {
      let run = 1;
      while (source[i + run] === '`') run += 1;
      const end = paragraphEnd(source, i + run);
      const close = findBacktickRun(source, i + run, run, end);
      if (close !== -1) {
        out += source.slice(i, close + run);
        i = close + run;
      } else {
        out += '`'.repeat(run);
        i += run;
      }
      continue;
    }
    if (ch === '$') {
      let run = 1;
      while (source[i + run] === '$') run += 1;
      if (run >= 2) {
        const end = paragraphEnd(source, i + 2);
        const close = findUnescaped(source, '$$', i + 2, end);
        const inner = close === -1 ? '' : source.slice(i + 2, close).trim();
        if (close !== -1 && inner) {
          out += `\n\n$$\n${inner}\n$$\n\n`;
          i = close + 2;
        } else {
          // Unclosed display delimiter mid-stream: keep it literal instead of math to EOF.
          out += '\\$\\$';
          i += 2;
        }
        continue;
      }
      const end = paragraphEnd(source, i + 1);
      let close = findUnescaped(source, '$', i + 1, end);
      while (close !== -1 && source[close + 1] === '$') {
        close = findUnescaped(source, '$', close + 1, end);
      }
      if (close !== -1) {
        out += source.slice(i, close + 1);
        i = close + 1;
      } else {
        out += '$';
        i += 1;
      }
      continue;
    }
    if (ch === '\\') {
      const next = source[i + 1];
      if (next === '\\') {
        out += '\\\\';
        i += 2;
        continue;
      }
      if (next === '(') {
        const end = paragraphEnd(source, i + 2);
        const close = findUnescaped(source, '\\)', i + 2, end);
        if (close !== -1) {
          const inner = source.slice(i + 2, close).trim();
          if (inner && !inner.includes('$')) {
            if (inner.includes('\n')) out += `\n\n$$\n${inner}\n$$\n\n`;
            else out += `$${inner}$`;
            i = close + 2;
            continue;
          }
        }
        out += '\\(';
        i += 2;
        continue;
      }
      if (next === '[') {
        const end = paragraphEnd(source, i + 2);
        const close = findUnescaped(source, '\\]', i + 2, end);
        if (close !== -1) {
          const inner = source.slice(i + 2, close).trim();
          if (inner && !inner.includes('$$')) {
            out += `\n\n$$\n${inner}\n$$\n\n`;
            i = close + 2;
            continue;
          }
        }
        out += '\\[';
        i += 2;
        continue;
      }
      if (next === undefined) {
        out += '\\';
        i += 1;
      } else {
        out += '\\' + next;
        i += 2;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function safeUrlTransform(url: string): string {
  const value = url.trim();
  if (!value) return '';
  if (value.startsWith('#')) return value;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
    } catch {
      return '';
    }
  }
  return value;
}

function externalHref(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
  } catch {
    // not an absolute external URL
  }
  return null;
}

function nodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
  return '';
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to execCommand
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

type CodeBlockProps = { lang: string; code: string; note?: string; children?: ReactNode };

function CodeBlock({ lang, code, note, children }: CodeBlockProps) {
  const [wrap, setWrap] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      clearTimeout(timerRef.current);
    };
  }, []);

  const onCopy = async () => {
    const ok = await copyText(code);
    setCopyState(ok ? 'ok' : 'fail');
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopyState('idle'), 1500);
  };

  return (
    <div className={`chat-code${wrap ? ' wrap' : ''}`}>
      <div className="chat-code-head">
        <span className="chat-code-lang">{lang || 'text'}</span>
        <span className="chat-code-actions">
          <button
            type="button"
            className="chat-code-btn"
            aria-label={wrap ? '代码不换行' : '代码换行'}
            onClick={() => setWrap((v) => !v)}
          >
            {wrap ? '不换行' : '换行'}
          </button>
          <button type="button" className="chat-code-btn" aria-label="复制代码" onClick={() => void onCopy()}>
            {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
          </button>
        </span>
      </div>
      {note && <div className="chat-code-note">{note}</div>}
      <pre className="chat-code-pre">
        {children ?? <code className={lang ? `language-${lang}` : undefined}>{code}</code>}
      </pre>
    </div>
  );
}

type HtmlTheme = 'mocha' | 'latte';

function currentHtmlTheme(): HtmlTheme {
  return document.documentElement.dataset.theme === 'latte' ? 'latte' : 'mocha';
}

function useHtmlTheme(): HtmlTheme {
  const [theme, setTheme] = useState<HtmlTheme>(currentHtmlTheme);
  useEffect(() => {
    const target = document.documentElement;
    const observer = new MutationObserver(() => setTheme(currentHtmlTheme()));
    observer.observe(target, { attributes: true, attributeFilter: ['data-theme'] });
    setTheme(currentHtmlTheme());
    return () => observer.disconnect();
  }, []);
  return theme;
}

function readCssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function readThemeVariables(): Record<string, string> {
  const v = readCssVar;
  return {
    background: v('--base'),
    primaryColor: v('--surface0'),
    primaryTextColor: v('--text'),
    primaryBorderColor: v('--surface2'),
    secondaryColor: v('--surface1'),
    secondaryTextColor: v('--text'),
    secondaryBorderColor: v('--surface2'),
    tertiaryColor: v('--mantle'),
    tertiaryTextColor: v('--text'),
    tertiaryBorderColor: v('--surface1'),
    lineColor: v('--overlay0'),
    textColor: v('--text'),
    mainBkg: v('--surface0'),
    nodeBorder: v('--surface2'),
    clusterBkg: v('--mantle'),
    clusterBorder: v('--surface1'),
    edgeLabelBackground: v('--base'),
    noteBkgColor: v('--surface0'),
    noteTextColor: v('--text'),
    noteBorderColor: v('--surface2'),
    actorBkg: v('--surface0'),
    actorBorder: v('--surface2'),
    actorTextColor: v('--text'),
    actorLineColor: v('--overlay0'),
    signalColor: v('--text'),
    signalTextColor: v('--text'),
    labelBoxBkgColor: v('--surface0'),
    labelBoxBorderColor: v('--surface2'),
    labelTextColor: v('--text'),
    loopTextColor: v('--text'),
    activationBkgColor: v('--surface1'),
    activationBorderColor: v('--surface2'),
    sequenceNumberColor: v('--base'),
    classText: v('--text'),
    fontFamily: v('--font-sans') || 'sans-serif',
  };
}

function shortError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const line = message.split('\n').find((l) => l.trim()) ?? '未知错误';
  return line.trim().slice(0, 160);
}

// Serialize mermaid config+render: initialize() is global state and diagrams can mount in parallel.
let mermaidQueue: Promise<unknown> = Promise.resolve();

function renderMermaidSvg(
  id: string,
  source: string,
  theme: HtmlTheme,
  themeVariables: Record<string, string>,
): Promise<string> {
  const run = mermaidQueue.then(async () => {
    // Static import would pull the multi-MB mermaid bundle into the main chunk.
    const mermaid = (await import('mermaid')).default;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: 'base',
      darkMode: theme === 'mocha',
      themeVariables,
    });
    const result = await mermaid.render(id, source);
    return result.svg;
  });
  mermaidQueue = run.catch(() => undefined);
  return run;
}

function MermaidBlock({ code }: { code: string }) {
  const theme = useHtmlTheme();
  const id = 'chat-mermaid-' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [state, setState] = useState<
    { status: 'loading' } | { status: 'ok'; svg: string } | { status: 'error'; message: string }
  >({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    const source = code.trim();
    if (!source) {
      setState({ status: 'error', message: '空图表' });
      return;
    }
    setState({ status: 'loading' });
    const themeVariables = readThemeVariables();
    void renderMermaidSvg(id, source, theme, themeVariables)
      .then((svg) => {
        if (!cancelled) setState({ status: 'ok', svg });
      })
      .catch((err) => {
        if (!cancelled) setState({ status: 'error', message: shortError(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [code, id, theme]);

  if (state.status === 'ok') {
    return (
      <div className="chat-code chat-mermaid">
        <div className="chat-code-head">
          <span className="chat-code-lang">mermaid</span>
        </div>
        <div
          className="chat-mermaid-body"
          role="img"
          aria-label="Mermaid 图表"
          dangerouslySetInnerHTML={{ __html: state.svg }}
        />
      </div>
    );
  }
  if (state.status === 'error') {
    return <CodeBlock lang="mermaid" code={code} note={`Mermaid 渲染失败：${state.message}`} />;
  }
  return <CodeBlock lang="mermaid" code={code} note="Mermaid 渲染中…" />;
}

function MarkdownLink({ node: _node, href, children, ...rest }: ComponentPropsWithoutRef<'a'> & { node?: unknown }) {
  const raw = typeof href === 'string' ? href : '';
  if (raw.startsWith('#')) {
    return (
      <a
        {...rest}
        href={raw}
        onClick={(ev) => {
          const rawId = raw.length > 1 ? raw.slice(1) : '';
          let id = rawId;
          if (rawId) {
            try {
              id = decodeURIComponent(rawId);
            } catch {
              id = rawId;
            }
          }
          const target = id ? document.getElementById(id) : null;
          if (!target) return;
          ev.preventDefault();
          const container = target.closest('.chat-stream');
          if (container) {
            const top =
              target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
            container.scrollTo({ top: Math.max(0, top - 12) });
          } else {
            target.scrollIntoView({ block: 'nearest' });
          }
          try {
            history.replaceState(null, '', raw);
          } catch {
            // hash update is best-effort
          }
        }}
      >
        {children}
      </a>
    );
  }
  const external = externalHref(raw);
  if (external) {
    return (
      <a {...rest} href={external} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }
  return (
    <span className="chat-link-blocked" title={raw ? `已拦截链接：${raw}` : undefined}>
      {children}
    </span>
  );
}

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE_CACHE_TTL_MS = 60_000;
const IMAGE_CACHE_MAX_ENTRIES = 32;
type ImageLoad = { ok: true; src: string } | { ok: false; reason: string };
type ImageState = { status: 'loading' } | ({ status: 'done' } & ImageLoad);
const imageCache = new Map<string, { at: number; promise: Promise<ImageLoad> }>();
let imageCacheGeneration = 0;
const imageCacheListeners = new Set<() => void>();

export function clearWorkspaceImageCache() {
  imageCache.clear();
  imageCacheGeneration += 1;
  for (const listener of imageCacheListeners) listener();
}

export function invalidateWorkspaceImage(path: string) {
  const cleaned = workspaceImagePath(path);
  if (!cleaned) return;
  const suffix = `\n${cleaned}`;
  let removed = false;
  for (const key of [...imageCache.keys()]) {
    if (!key.endsWith(suffix)) continue;
    imageCache.delete(key);
    removed = true;
  }
  if (!removed) return;
  imageCacheGeneration += 1;
  for (const listener of imageCacheListeners) listener();
}

function subscribeImageCache(listener: () => void) {
  imageCacheListeners.add(listener);
  return () => {
    imageCacheListeners.delete(listener);
  };
}

function getImageCacheGeneration() {
  return imageCacheGeneration;
}

function loadWorkspaceImage(base: string, path: string): Promise<ImageLoad> {
  const key = `${base}\n${path}`;
  const hit = imageCache.get(key);
  if (hit && Date.now() - hit.at <= IMAGE_CACHE_TTL_MS) return hit.promise;
  if (hit) imageCache.delete(key);
  const pending = rpc<{ kind?: string; mime?: string; data_base64?: string; size?: number }>(base, 'user_read', {
    path,
  })
    .then((res): ImageLoad => {
      if (
        res.kind !== 'image' ||
        typeof res.mime !== 'string' ||
        !res.mime.startsWith('image/') ||
        typeof res.data_base64 !== 'string'
      ) {
        return { ok: false, reason: '不是可显示的图片' };
      }
      if (res.size !== undefined && res.size > MAX_IMAGE_BYTES) return { ok: false, reason: '图片过大' };
      return { ok: true, src: `data:${res.mime};base64,${res.data_base64}` };
    })
    .catch((err): ImageLoad => {
      imageCache.delete(key);
      return { ok: false, reason: shortError(err) };
    });
  imageCache.set(key, { at: Date.now(), promise: pending });
  while (imageCache.size > IMAGE_CACHE_MAX_ENTRIES) {
    const oldest = imageCache.keys().next().value;
    if (oldest === undefined) break;
    imageCache.delete(oldest);
  }
  return pending;
}

function workspaceImagePath(raw: string): string | null {
  let path = raw;
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep raw path
  }
  path = path.split(/[?#]/)[0];
  while (path.startsWith('./')) path = path.slice(2);
  if (path.startsWith('/')) path = path.slice(1);
  if (!path || path.split('/').includes('..')) return null;
  return path;
}

function MarkdownImage({
  node: _node,
  src,
  alt,
  title,
}: ComponentPropsWithoutRef<'img'> & { node?: unknown }) {
  const base = useContext(MarkdownBaseContext);
  const safe = typeof src === 'string' ? src.trim() : '';
  const remote = /^https?:\/\//i.test(safe);
  const protocolRelative = safe.startsWith('//');
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(safe);
  const relative = Boolean(safe) && !remote && !protocolRelative && !hasScheme;
  const cacheGeneration = useSyncExternalStore(
    subscribeImageCache,
    getImageCacheGeneration,
    getImageCacheGeneration,
  );
  const [state, setState] = useState<ImageState>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    if (!safe) {
      setState({ status: 'done', ok: false, reason: '缺少图片地址' });
      return;
    }
    if (remote) {
      let host = '';
      try {
        host = new URL(safe).host;
      } catch {
        host = '';
      }
      setState({ status: 'done', ok: false, reason: `远程图片默认不加载${host ? `（${host}）` : ''}` });
      return;
    }
    if (protocolRelative) {
      setState({ status: 'done', ok: false, reason: '不支持协议相对图片地址' });
      return;
    }
    if (!relative) {
      setState({ status: 'done', ok: false, reason: '不支持的图片地址' });
      return;
    }
    const path = workspaceImagePath(safe);
    if (!path) {
      setState({ status: 'done', ok: false, reason: '图片路径越界' });
      return;
    }
    if (!base) {
      setState({ status: 'done', ok: false, reason: '工作区未连接' });
      return;
    }
    // Keep an already loaded image visible while a refetch is in flight (avoids loading flicker on cache invalidation).
    setState((prev) => (prev.status === 'done' && prev.ok ? prev : { status: 'loading' }));
    void loadWorkspaceImage(base, path).then((res) => {
      if (cancelled) return;
      setState((prev) => {
        if (res.ok && prev.status === 'done' && prev.ok && prev.src === res.src) return prev;
        return { status: 'done', ...res };
      });
    });
    return () => {
      cancelled = true;
    };
  }, [base, protocolRelative, relative, remote, safe, cacheGeneration]);

  const altText = typeof alt === 'string' ? alt : '';
  const titleText = typeof title === 'string' ? title : undefined;
  if (state.status === 'loading') {
    return (
      <span className="chat-img-fallback" role="img" aria-label={altText || '图片'}>
        图片加载中{altText ? `：${altText}` : ''}…
      </span>
    );
  }
  if (!state.ok) {
    return (
      <span className="chat-img-fallback" role="img" aria-label={altText || '图片未加载'}>
        图片未加载{altText ? `：${altText}` : ''}（{state.reason}）
      </span>
    );
  }
  return (
    <img
      className="chat-md-img"
      src={state.src}
      alt={altText}
      title={titleText}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setState({ status: 'done', ok: false, reason: '图片显示失败' })}
    />
  );
}

function PreBlock({ node: _node, children }: ComponentPropsWithoutRef<'pre'> & { node?: unknown }) {
  const streaming = useContext(MarkdownStreamingContext);
  const child = Children.toArray(children).find((c): c is ReactElement<{ className?: string; children?: ReactNode }> =>
    isValidElement(c),
  );
  const className = typeof child?.props.className === 'string' ? child.props.className : '';
  const lang = /(?:^|\s)language-([^\s]+)/.exec(className)?.[1] ?? '';
  const code = child ? nodeText(child.props.children) : nodeText(children);
  if (lang === 'mermaid') {
    if (streaming) {
      return <CodeBlock lang="mermaid" code={code} note="流式生成中，完成后渲染图表" />;
    }
    return <MermaidBlock code={code} />;
  }
  return (
    <CodeBlock lang={lang} code={code}>
      {children}
    </CodeBlock>
  );
}

function MarkdownTable({
  node: _node,
  children,
  ...rest
}: ComponentPropsWithoutRef<'table'> & { node?: unknown }) {
  return (
    <div className="chat-table-wrap">
      <table {...rest}>{children}</table>
    </div>
  );
}

const markdownComponents: Components = {
  a: MarkdownLink,
  img: MarkdownImage,
  pre: PreBlock,
  table: MarkdownTable,
};

const remarkPlugins: NonNullable<Options['remarkPlugins']> = [remarkGfm, remarkMath, remarkDisplayDollars];
const rehypePlugins: NonNullable<Options['rehypePlugins']> = [
  [rehypeKatex, mathRehypeOptions],
  [rehypeHighlight, { detect: false }],
];

export const MarkdownText = memo(function MarkdownText({
  text,
  streaming = false,
  base = null,
}: {
  text: string;
  streaming?: boolean;
  base?: string | null;
}) {
  return (
    <MarkdownBaseContext.Provider value={base}>
      <MarkdownStreamingContext.Provider value={streaming}>
        <div className="chat-md">
          <ReactMarkdown
            remarkPlugins={remarkPlugins}
            rehypePlugins={rehypePlugins}
            components={markdownComponents}
            urlTransform={safeUrlTransform}
          >
            {normalizeMathDelimiters(text)}
          </ReactMarkdown>
        </div>
      </MarkdownStreamingContext.Provider>
    </MarkdownBaseContext.Provider>
  );
});
