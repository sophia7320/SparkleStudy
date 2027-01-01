import { LiveDoc, defineTool } from '@earendil-works/pi-durable';
import { fail, toErrorPayload } from '../host/errors.mjs';

function okResult(result) {
  const body = { ok: true, ...result };
  return {
    output: [{ type: 'text', text: JSON.stringify(body) }],
    details: body,
  };
}

function errorResult(err) {
  const body = { ok: false, error: toErrorPayload(err) };
  return {
    output: [{ type: 'text', text: JSON.stringify(body) }],
    isError: true,
    details: body,
  };
}

function makeHostTool(
  host,
  { name, label, description, parameters, method, replay, mutating, writerContext },
  subagents,
  approvals,
  getRunWriter,
) {
  return defineTool({
    name,
    label,
    description,
    parameters,
    ...(replay ? { replay } : {}),
    execute: async (args, api, context) => {
      try {
        const sub = subagents && api?.conversationId ? subagents.forConversation(api.conversationId) : null;
        let runTaskId;
        if (api && api.taskId !== undefined) {
          try {
            const live = await api.snapshot(LiveDoc, api.conversationId, context);
            runTaskId = live?.run?.taskId;
          } catch {
            runTaskId = undefined;
          }
          if (runTaskId === undefined) {
            try {
              runTaskId = (await api.getTask(api.taskId, context))?.owner;
            } catch {
              runTaskId = undefined;
            }
          }
        }
        const needsWriter = Boolean(mutating || writerContext);
        let writer;
        if (needsWriter) {
          const currentRun = () =>
            !sub && api?.conversationId !== undefined && typeof getRunWriter === 'function'
              ? getRunWriter(api.conversationId)
              : null;
          const resolvedRun = currentRun();
          if (sub) {
            writer = sub.subagent_id;
          } else if (typeof resolvedRun === 'string' && resolvedRun) {
            writer = resolvedRun;
          } else if (api && api.taskId !== undefined) {
            if (runTaskId !== undefined) {
              writer = `run-${runTaskId}`;
            } else {
              const fallbackRun = currentRun();
              writer = typeof fallbackRun === 'string' && fallbackRun ? fallbackRun : `run-${api.taskId}`;
            }
          } else {
            writer = 'ai';
          }
        }
        const payload = mutating
          ? {
              ...(args ?? {}),
              writer,
              ...(sub ? { caller: { kind: 'subagent', subagent_id: sub.subagent_id } } : {}),
            }
          : writerContext
            ? { ...(args ?? {}), ...(writer ? { writer } : {}) }
            : (args ?? {});
        if (approvals && name === 'fs_delete' && host.config?.load?.().confirm_high_risk !== false) {
          await approvals.request({
            tool: name,
            args: args ?? {},
            run_id: runTaskId !== undefined ? `run-${runTaskId}` : undefined,
            conversation_id: api?.conversationId,
            tool_call_id: api?.callId,
            abortSignal: context?.abortSignal,
          });
        }
        const result = await host[method](payload, { signal: context?.abortSignal });
        return okResult(result ?? {});
      } catch (err) {
        if (context?.abortSignal?.aborted) throw err;
        return errorResult(err);
      }
    },
  });
}

function createPanelCaptureTool(host) {
  return defineTool({
    name: 'panel_capture',
    label: 'Panel Capture',
    description:
      'Capture a PNG of the panel viewport as currently viewed (in-panel iframe rasterizer applies the current pan/zoom view). Returns the image as a tool image content block plus metadata: view {x,y,scale} is the pan/zoom camera used and diagnostics {element_count,text_length,non_background_ratio} describes the rendered pixels (non_background_ratio near 0 suggests a blank render). When no image is possible returns state JSON with image_unavailable:true.',
    parameters: {
      type: 'object',
      properties: {
        panel_path: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['panel_path'],
      additionalProperties: false,
    },
    execute: async (args) => {
      try {
        const result = await host.panelCapture({ ...(args ?? {}) });
        const meta = { ok: true, panel_path: args?.panel_path ?? null };
        if (result.image) {
          meta.width = result.width;
          meta.height = result.height;
          meta.mode = result.mode ?? 'rasterizer';
          meta.bytes = result.bytes;
          meta.base64_bytes = result.base64_bytes;
          meta.duration_ms = result.duration_ms;
          meta.attempts = result.attempts ?? [];
          if (result.view) meta.view = result.view;
          if (result.diagnostics) meta.diagnostics = result.diagnostics;
          return {
            output: [
              { type: 'text', text: JSON.stringify(meta) },
              { type: 'image', data: result.image, mimeType: 'image/png' },
            ],
            details: meta,
          };
        }
        meta.image_unavailable = true;
        meta.mode = result.mode ?? 'state';
        meta.state = result.state ?? null;
        meta.reason = result.reason ?? 'capture_unavailable';
        meta.attempts = result.attempts ?? [];
        meta.duration_ms = result.duration_ms;
        return {
          output: [{ type: 'text', text: JSON.stringify(meta) }],
          details: meta,
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  });
}

function createBashTool(host) {
  return defineTool({
    name: 'bash',
    label: 'Bash',
    description:
      'Run a bash command via /bin/bash -c as the current user in its own process group (stdin is closed). NOT sandboxed: the command inherits the host environment and can access anything this user can, regardless of the workspace boundary; cwd only sets the working directory and must stay inside the workspace (default workspace root). Prefer `uv run python ...` for complex file parsing/reading (PDF, tables, encodings, large files; temporary packages via `uv run --with <pkg> python ...`). Returns {ok:true, exit_code, signal, stdout, stderr, timed_out, duration_ms, truncated, stdout_truncated, stderr_truncated}; each stream is truncated to ~200KB keeping head and tail with an omission marker. Non-zero exit codes are normal results (not errors); timeout_ms defaults to config bash_timeout_ms (60000), range 1000-600000; timeout/cancel kills the whole process group.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Bash command line executed with /bin/bash -c' },
        cwd: {
          type: 'string',
          description: 'Optional working directory relative to workspace root; defaults to workspace root and must resolve inside the workspace',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 1000,
          maximum: 600000,
          description: 'Timeout in milliseconds (1000-600000); defaults to config bash_timeout_ms (60000)',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    // Our structured JSON can carry up to ~200KB per stream; keep the harness from cutting it.
    outputLimits: { maxBytes: 1024 * 1024, maxLines: 100000, retain: 'tail' },
    execute: async (args, api, context) => {
      try {
        const result = await host.bash(args ?? {}, { signal: context?.abortSignal });
        return okResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  });
}

function createAssetReadTool(host, getVisionSupport) {
  return defineTool({
    name: 'asset_read',
    label: 'Asset Read',
    description:
      'Read an uploaded asset by asset_id. Text returns text with citation marker [asset:<id>#pNNN]; PDF returns selected pages (default first 3, with a page-count hint when longer); image returns an image content block when the model supports vision, otherwise notice model_no_vision.',
    parameters: {
      type: 'object',
      properties: {
        asset_id: { type: 'string' },
        page: { type: 'integer' },
        page_range: { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2 },
      },
      required: ['asset_id'],
      additionalProperties: false,
    },
    replay: 'safe',
    execute: async (args) => {
      try {
        const supportsVision = getVisionSupport();
        const result = await host.assetRead(args ?? {});
        if (result.kind === 'image') {
          const { data_base64, ...meta } = result;
          if (data_base64 && supportsVision !== false) {
            const body = { ok: true, ...meta };
            return {
              output: [
                { type: 'text', text: JSON.stringify(body) },
                { type: 'image', data: data_base64, mimeType: result.mimeType },
              ],
              details: body,
            };
          }
          const body = {
            ok: true,
            ...meta,
            ...(supportsVision === false ? { notice: 'model_no_vision' } : {}),
          };
          return { output: [{ type: 'text', text: JSON.stringify(body) }], details: body };
        }
        const body = { ok: true, ...result };
        return { output: [{ type: 'text', text: JSON.stringify(body) }], details: body };
      } catch (err) {
        return errorResult(err);
      }
    },
  });
}

function createRefTools(host, getVisionSupport) {
  const conversationArgs = (args, api) => ({ ...(args ?? {}), conversation_id: api?.conversationId });
  const refList = defineTool({
    name: 'ref_list',
    label: 'Ref List',
    description:
      'List a directory inside a user-granted read-only external folder (ref_id is listed in the system prompt; path is relative to the granted root, default the root). Read-only; returns name, type, size and inferred kind.',
    parameters: {
      type: 'object',
      properties: {
        ref_id: { type: 'string' },
        path: { type: 'string', description: 'Path relative to the granted root (default root)' },
      },
      required: ['ref_id'],
      additionalProperties: false,
    },
    replay: 'safe',
    execute: async (args, api) => {
      try {
        return okResult(await host.refDirList(conversationArgs(args, api)));
      } catch (err) {
        return errorResult(err);
      }
    },
  });
  const refRead = defineTool({
    name: 'ref_read',
    label: 'Ref Read',
    description:
      'Read a file inside a user-granted read-only external folder. path is relative to the granted root (symlinks and absolute paths outside the root are rejected). Text returns up to 200KB per call (use offset to continue); images return an image content block when the model supports vision, otherwise notice model_no_vision; PDF returns extracted text for page (default page 1 with a page-count hint). Never writes to the folder.',
    parameters: {
      type: 'object',
      properties: {
        ref_id: { type: 'string' },
        path: { type: 'string' },
        page: { type: 'integer' },
        offset: { type: 'integer' },
      },
      required: ['ref_id', 'path'],
      additionalProperties: false,
    },
    replay: 'safe',
    execute: async (args, api) => {
      try {
        const supportsVision = getVisionSupport();
        const result = await host.refRead(conversationArgs(args, api));
        if (result.kind === 'image') {
          const { data_base64, ...meta } = result;
          if (data_base64 && supportsVision !== false) {
            const body = { ok: true, ...meta };
            return {
              output: [
                { type: 'text', text: JSON.stringify(body) },
                { type: 'image', data: data_base64, mimeType: result.mimeType },
              ],
              details: body,
            };
          }
          const body = {
            ok: true,
            ...meta,
            ...(supportsVision === false ? { notice: 'model_no_vision' } : {}),
          };
          return { output: [{ type: 'text', text: JSON.stringify(body) }], details: body };
        }
        return okResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  });
  return [refList, refRead];
}

export function createChatRenameTool({ subagents = null, renameConversation } = {}) {
  return defineTool({
    name: 'chat_rename',
    label: 'Chat Rename',
    description:
      'Rename the current chat session (the title shown in the session list). Only available in the main chat conversation; calling it from a subagent returns E_INVALID_ARG. title is trimmed and must be 1-80 characters. The new title is marked as agent-authored and automatic naming will not overwrite it; the user can rename the session at any time.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'New session title (1-80 characters after trimming)' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    execute: async (args, api) => {
      try {
        const conversationId = api?.conversationId;
        if (!conversationId) fail('E_INVALID_ARG', 'chat_rename requires a chat conversation context');
        if (subagents?.forConversation(conversationId)) {
          fail('E_INVALID_ARG', 'chat_rename is only available in the main chat conversation');
        }
        if (typeof renameConversation !== 'function') fail('E_INTERNAL', 'chat_rename is not available');
        const result = await renameConversation({ conversation_id: conversationId, title: args?.title });
        return okResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  });
}

export function createWorkspaceTools(
  host,
  { subagents = null, model = null, approvals = null, getRunWriter = null } = {},
) {
  const makeTool = (h, definition) => makeHostTool(h, definition, subagents, approvals, getRunWriter);
  const getModel = typeof model === 'function' ? model : () => model;
  const getVisionSupport = () => {
    const current = getModel();
    return current && Array.isArray(current.input) ? current.input.includes('image') : undefined;
  };
  return [
    makeTool(host, {
      name: 'fs_read',
      label: 'FS Read',
      description:
        'Read a workspace file. mode=committed (default) reads committed content, mode=live reads in-progress temp content. Returns content, version, writing and truncated.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative path' },
          mode: { type: 'string', enum: ['committed', 'live'] },
          range: {
            type: 'object',
            properties: { start: { type: 'integer' }, end: { type: 'integer' } },
            additionalProperties: false,
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
      method: 'fsRead',
      replay: 'safe',
    }),
    makeTool(host, {
      name: 'fs_write',
      label: 'FS Write',
      description:
        'Atomically write a workspace file (lease -> temp -> fsync -> rename -> version+1). mode=create fails if file exists; mode=replace requires an existing file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
          mode: { type: 'string', enum: ['create', 'replace'] },
          wait_ms: { type: 'integer' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
      method: 'fsWrite',
      mutating: true,
    }),
    makeTool(host, {
      name: 'fs_edit',
      label: 'FS Edit',
      description:
        'Edit a workspace file. str_replace edits ({old,new}) require old to match uniquely or fail with E_CONFLICT; hashline edits ({hashline:"LINE-HH",lines:[...]}) replace one line.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          edits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                old: { type: 'string' },
                new: { type: 'string' },
                hashline: { type: 'string' },
                lines: { type: 'array', items: { type: 'string' } },
              },
              additionalProperties: false,
            },
          },
          wait_ms: { type: 'integer' },
        },
        required: ['path', 'edits'],
        additionalProperties: false,
      },
      method: 'fsEdit',
      mutating: true,
    }),
    makeTool(host, {
      name: 'fs_grep',
      label: 'FS Grep',
      description: 'Search workspace files with a regular expression.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          glob: { type: 'string' },
          path: { type: 'string' },
          max_results: { type: 'integer' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
      method: 'fsGrep',
      replay: 'safe',
    }),
    makeTool(host, {
      name: 'fs_list',
      label: 'FS List',
      description: 'List a workspace directory (non-recursive unless recursive=true).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          recursive: { type: 'boolean' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      method: 'fsList',
      replay: 'safe',
    }),
    makeTool(host, {
      name: 'fs_delete',
      label: 'FS Delete',
      description: 'Delete a regular workspace file (requires an exclusive lease).',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
      method: 'fsDelete',
      mutating: true,
    }),
    makeTool(host, {
      name: 'asset_list',
      label: 'Asset List',
      description: 'List uploaded assets (metadata: asset_id, name, mime, kind, size), optionally filtered by subject.',
      parameters: {
        type: 'object',
        properties: { subject: { type: 'string' } },
        additionalProperties: false,
      },
      method: 'assetList',
      replay: 'safe',
    }),
    createAssetReadTool(host, getVisionSupport),
    makeTool(host, {
      name: 'event_append',
      label: 'Event Append',
      description:
        'Append an event to the subject event log (.sparkel/events.jsonl; workspace root when subject is omitted). actor and source are fixed to "ai".',
      parameters: {
        type: 'object',
        properties: {
          subject: { type: 'string' },
          kind: { type: 'string' },
          payload: { type: 'object' },
        },
        required: ['kind'],
        additionalProperties: false,
      },
      method: 'eventAppend',
      mutating: true,
    }),
    makeTool(host, {
      name: 'event_query',
      label: 'Event Query',
      description:
        'Query events from the subject event log (.sparkel/events.jsonl plus archives in .sparkel/events/; workspace root when subject is omitted), newest first, optionally filtered by kind, since_id, from_ts, to_ts; paginate with limit (default 100) and offset.',
      parameters: {
        type: 'object',
        properties: {
          subject: { type: 'string' },
          kind: { type: 'string' },
          since_id: { type: 'string' },
          from_ts: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          to_ts: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          limit: { type: 'integer' },
          offset: { type: 'integer' },
        },
        additionalProperties: false,
      },
      method: 'eventQuery',
      replay: 'safe',
    }),
    makeTool(host, {
      name: 'subject_create',
      label: 'Subject Create',
      description:
        'Create a new top-level subject directory at the workspace root with a placeholder STRUCTURE.md (AI-maintained description of the subject file layout; expand it later). name is trimmed and must be 1-64 characters, contain no path separators or control characters, and not start with "." (so .git/.sparkel/hidden names fail with E_INVALID_ARG); names colliding with existing top-level files/directories or reserved root files (AGENTS.md, SOUL.md, preferences.md) fail with E_CONFLICT. Returns {subject, structure_path}; records a system.subject_create host event.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'New subject directory name (trimmed, 1-64 characters)' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      method: 'createSubject',
      mutating: true,
    }),
    makeTool(host, {
      name: 'res_lock',
      label: 'Resource Lock',
      description: 'Acquire an exclusive write lease for a path; queues FIFO and times out with E_LOCK_TIMEOUT.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          wait_ms: { type: 'integer' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      method: 'resLock',
      mutating: true,
    }),
    makeTool(host, {
      name: 'res_renew',
      label: 'Resource Renew',
      description: 'Renew a held lease.',
      parameters: {
        type: 'object',
        properties: { lease_id: { type: 'string' } },
        required: ['lease_id'],
        additionalProperties: false,
      },
      method: 'resRenew',
      mutating: true,
    }),
    makeTool(host, {
      name: 'res_release',
      label: 'Resource Release',
      description: 'Release a held lease.',
      parameters: {
        type: 'object',
        properties: { lease_id: { type: 'string' } },
        required: ['lease_id'],
        additionalProperties: false,
      },
      method: 'resRelease',
      mutating: true,
    }),
    makeTool(host, {
      name: 'res_status',
      label: 'Resource Status',
      description: 'Show resource version, updated_at and own writing lease (own leases when path omitted).',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        additionalProperties: false,
      },
      method: 'resStatus',
      replay: 'safe',
      writerContext: true,
    }),
    makeTool(host, {
      name: 'panel_get',
      label: 'Panel Get',
      description:
        'Read a panel HTML draft: returns draft_id, code, dirty and committed_version. panel_path is workspace-relative.',
      parameters: {
        type: 'object',
        properties: { panel_path: { type: 'string' } },
        required: ['panel_path'],
        additionalProperties: false,
      },
      method: 'panelGet',
      replay: 'safe',
    }),
    makeTool(host, {
    name: 'panel_edit',
    label: 'Panel Edit',
    description:
      'Edit the in-memory panel draft (str_replace {old,new} must match uniquely or E_CONFLICT; hashline {hashline:"LINE-HH",lines:[...]}). Does not write to disk; the frontend hot-reloads the iframe. Panels render as an infinite canvas inside #sparkel-world: coordinates are unbounded (negative/far positions allowed, no page size limit); body content is wrapped in #sparkel-viewport > #sparkel-world (world transform translate(x,y) scale(z), origin 0 0, initial view {x:0,y:0,scale:1}, world width 100vw for flow layout). window.sparkel.canvas provides getView(), setView({x,y,scale}), resetView(), centerOn(wx,wy), screenToWorld(sx,sy), worldToScreen(wx,wy); scale is clamped to 0.1-8. Users pan by left-dragging non-interactive background and zoom with the wheel at the cursor; a,button,input,select,textarea,label,summary,option,[contenteditable],[role=button],[role=link],[data-sparkel-interactive] etc. stay interactive (add data-sparkel-interactive to force it).',
      parameters: {
        type: 'object',
        properties: {
          panel_path: { type: 'string' },
          edits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                old: { type: 'string' },
                new: { type: 'string' },
                hashline: { type: 'string' },
                lines: { type: 'array', items: { type: 'string' } },
              },
              additionalProperties: false,
            },
          },
        },
        required: ['panel_path', 'edits'],
        additionalProperties: false,
      },
      method: 'panelEdit',
      mutating: true,
    }),
    makeTool(host, {
      name: 'panel_save',
      label: 'Panel Save',
      description: 'Atomically commit the panel draft through the resource model (lease -> tmp -> rename -> version+1).',
      parameters: {
        type: 'object',
        properties: {
          panel_path: { type: 'string' },
          wait_ms: { type: 'integer' },
        },
        required: ['panel_path'],
        additionalProperties: false,
      },
      method: 'panelSave',
      mutating: true,
    }),
    makeTool(host, {
      name: 'panel_reload',
      label: 'Panel Reload',
      description: 'Discard the in-memory draft and reload the committed panel code (requires discard_draft:true).',
      parameters: {
        type: 'object',
        properties: {
          panel_path: { type: 'string' },
          discard_draft: { type: 'boolean' },
        },
        required: ['panel_path'],
        additionalProperties: false,
      },
      method: 'panelReload',
    }),
    createPanelCaptureTool(host),
    ...createRefTools(host, getVisionSupport),
    createBashTool(host),
    makeTool(host, {
      name: 'skill_list',
      label: 'Skill List',
      description:
        'List built-in software skills (read-only): returns {skills:[{name, description}]}. Use skill_read to read a skill body.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      method: 'skillList',
      replay: 'safe',
    }),
    makeTool(host, {
      name: 'skill_read',
      label: 'Skill Read',
      description:
        'Read a built-in software skill by name (read-only). Returns {name, description, content}; content is the full SKILL.md text including frontmatter. Progressive disclosure: the system prompt only lists names and descriptions. Errors: E_INVALID_ARG for names not matching [a-z0-9][a-z0-9-]*, E_SKILL_NOT_FOUND for unknown skills.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
      },
      method: 'skillRead',
      replay: 'safe',
    }),
    makeTool(host, {
      name: 'git_status',
      label: 'Git Status',
      description: 'Show staged, modified and untracked files in the workspace repository.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      method: 'gitStatus',
      replay: 'safe',
      writerContext: true,
    }),
    makeTool(host, {
      name: 'git_diff',
      label: 'Git Diff',
      description: 'Show unified diff: working tree vs HEAD by default, or the patch of a commit.',
      parameters: {
        type: 'object',
        properties: {
          paths: { type: 'array', items: { type: 'string' } },
          commit: { type: 'string' },
        },
        additionalProperties: false,
      },
      method: 'gitDiff',
      replay: 'safe',
      writerContext: true,
    }),
    makeTool(host, {
      name: 'git_log',
      label: 'Git Log',
      description: 'List recent commits.',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'integer' },
          path: { type: 'string' },
        },
        additionalProperties: false,
      },
      method: 'gitLog',
      replay: 'safe',
      writerContext: true,
    }),
    makeTool(host, {
      name: 'git_commit',
      label: 'Git Commit',
      description:
        'Stage (all changes by default, or given paths) and commit. Uses SparkelStudy <sparkel@localhost> when no identity is configured.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
        },
        required: ['message'],
        additionalProperties: false,
      },
      method: 'gitCommit',
      writerContext: true,
    }),
  ];
}
