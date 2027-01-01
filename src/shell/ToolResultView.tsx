import { useMemo, useState } from 'react';
import { MarkdownText } from './MarkdownText';

type JsonObject = { [key: string]: JsonValue };
type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
type JsonContainer = JsonValue[] | JsonObject;

const STRING_TRUNCATE = 300;

function isContainer(value: JsonValue): value is JsonContainer {
  return value !== null && typeof value === 'object';
}

export function parseJsonResult(text: string): JsonContainer | null {
  try {
    const parsed: unknown = JSON.parse(text.trim());
    if (parsed !== null && typeof parsed === 'object') return parsed as JsonContainer;
  } catch {
    // not JSON: fall back to markdown rendering
  }
  return null;
}

function childPath(path: string, isArray: boolean, key: string | number): string {
  return isArray ? `${path}[${key}]` : `${path}.${encodeURIComponent(String(key))}`;
}

function containerPaths(value: JsonContainer, path: string, out: string[]): string[] {
  const isArray = Array.isArray(value);
  const entries = isArray ? value.map((child, i) => [i, child] as const) : Object.entries(value);
  for (const [key, child] of entries) {
    const p = childPath(path, isArray, key);
    if (isContainer(child)) {
      out.push(p);
      containerPaths(child, p, out);
    }
  }
  return out;
}

function containerEntries(
  value: JsonContainer,
  path: string,
): Array<{ key: string | number; value: JsonValue; path: string }> {
  const isArray = Array.isArray(value);
  const entries = isArray
    ? value.map((child, i) => ({ key: i, value: child }))
    : Object.entries(value).map(([key, child]) => ({ key, value: child }));
  return entries.map(({ key, value: child }) => ({ key, value: child, path: childPath(path, isArray, key) }));
}

function JsonString({ value }: { value: string }) {
  const [expanded, setExpanded] = useState(false);
  const chars = Array.from(value);
  const long = chars.length > STRING_TRUNCATE;
  const shown = long && !expanded ? `${chars.slice(0, STRING_TRUNCATE).join('')}…` : value;
  return (
    <span className="chat-json-string">
      <span className="chat-json-str-text">{shown}</span>
      {long && (
        <button
          type="button"
          className="chat-json-inline-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? '收起' : '展开'}
        </button>
      )}
    </span>
  );
}

function JsonValueView({
  value,
  path,
  openPaths,
  onToggle,
}: {
  value: JsonValue;
  path: string;
  openPaths: ReadonlySet<string>;
  onToggle: (path: string) => void;
}) {
  if (isContainer(value)) {
    const isArray = Array.isArray(value);
    const entries = containerEntries(value, path);
    if (entries.length === 0) {
      return <span className="chat-json-empty">{isArray ? '[]' : '{}'}</span>;
    }
    const open = openPaths.has(path);
    return (
      <div className="chat-json-node">
        <button
          type="button"
          className="chat-json-toggle"
          aria-expanded={open}
          onClick={() => onToggle(path)}
        >
          <span className="chat-json-chevron" aria-hidden="true">
            ▸
          </span>
          <span className="chat-json-badge">
            {isArray ? `[…] ${entries.length} 项` : `{…} ${entries.length} 项`}
          </span>
        </button>
        {open && (
          <div className="chat-json-children">
            {entries.map((entry) => (
              <JsonRow
                key={String(entry.key)}
                name={isArray ? `[${entry.key}]` : String(entry.key)}
                isIndex={isArray}
                value={entry.value}
                path={entry.path}
                openPaths={openPaths}
                onToggle={onToggle}
              />
            ))}
          </div>
        )}
      </div>
    );
  }
  if (value === null) return <span className="chat-json-null">null</span>;
  if (typeof value === 'string') return <JsonString value={value} />;
  if (typeof value === 'number') return <span className="chat-json-number">{String(value)}</span>;
  if (typeof value === 'boolean') return <span className="chat-json-boolean">{String(value)}</span>;
  return null;
}

function JsonRow({
  name,
  isIndex,
  value,
  path,
  openPaths,
  onToggle,
}: {
  name: string;
  isIndex: boolean;
  value: JsonValue;
  path: string;
  openPaths: ReadonlySet<string>;
  onToggle: (path: string) => void;
}) {
  return (
    <div className="chat-json-row">
      <span className={`chat-json-key${isIndex ? ' chat-json-index' : ''}`}>{name}</span>
      <span className="chat-json-colon">:</span>
      <JsonValueView value={value} path={path} openPaths={openPaths} onToggle={onToggle} />
    </div>
  );
}

function JsonStructured({ value }: { value: JsonContainer }) {
  const [openPaths, setOpenPaths] = useState<ReadonlySet<string>>(() => new Set());
  const allPaths = useMemo(() => containerPaths(value, '$', []), [value]);
  const entries = useMemo(() => containerEntries(value, '$'), [value]);
  const isArray = Array.isArray(value);
  const toggle = (path: string) => {
    setOpenPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };
  return (
    <div className="chat-json-view">
      {allPaths.length > 0 && (
        <div className="chat-json-tools">
          <button type="button" onClick={() => setOpenPaths(new Set(allPaths))}>
            展开全部
          </button>
          <button type="button" onClick={() => setOpenPaths(new Set())}>
            收起全部
          </button>
        </div>
      )}
      <div className="chat-json-tree">
        {entries.length === 0 ? (
          <span className="chat-json-empty">{isArray ? '[]' : '{}'}</span>
        ) : (
          entries.map((entry) => (
            <JsonRow
              key={String(entry.key)}
              name={isArray ? `[${entry.key}]` : String(entry.key)}
              isIndex={isArray}
              value={entry.value}
              path={entry.path}
              openPaths={openPaths}
              onToggle={toggle}
            />
          ))
        )}
      </div>
    </div>
  );
}

export function ToolResultView({ text, base }: { text: string; base: string | null }) {
  const parsed = useMemo(() => parseJsonResult(text), [text]);
  if (!parsed) return <MarkdownText text={text} base={base} />;
  return <JsonStructured key={text} value={parsed} />;
}
