#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  openPocSession,
  probeRealProvider,
  replayEventsFromEntries,
  resolvePocProvider,
  summarizeEntry,
} from './pi-adapter/index.mjs';

const failures = [];
const evidence = {};

function check(name, pass, detail = '') {
  if (pass) {
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function typesOf(events) {
  return [...new Set(events.map((event) => event.type))];
}

function firstIndex(events, type) {
  return events.findIndex((event) => event.type === type);
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function readFileOrNull(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function runMockFlow(dataDir, resolved) {
  const events = [];
  const session = await openPocSession({
    dataDir,
    resolvedProvider: resolved,
    onEvent: (event) => events.push(event),
  });
  return { session, events };
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkelstudy-poc1-test-'));
  const dataDir = path.join(rootDir, 'session');
  fs.mkdirSync(dataDir, { recursive: true });

  // 1) Env scan + provider resolution (names only, values never read into output)
  const cleanEnv = { ...process.env };
  for (const key of ['POC_PROVIDER', 'POC_MODEL', 'POC_CONFIG']) delete cleanEnv[key];
  const autoResolved = resolvePocProvider({ env: cleanEnv });
  evidence.env = {
    checkedEnvNames: autoResolved.checkedEnvNames,
    presentEnvNames: autoResolved.presentEnvNames,
    presentProviderEnvKeys: autoResolved.presentProviderEnvKeys ?? [],
    mode: autoResolved.mode,
    provider: autoResolved.provider,
    modelId: autoResolved.modelId ?? null,
    reason: autoResolved.reason ?? null,
  };
  check(
    'env-scan',
    Array.isArray(autoResolved.checkedEnvNames) &&
      autoResolved.checkedEnvNames.length > 0 &&
      Boolean(autoResolved.mode),
    `checked=${autoResolved.checkedEnvNames.length} present=[${(autoResolved.presentEnvNames ?? []).join(',')}] mode=${autoResolved.mode} provider=${autoResolved.provider} model=${autoResolved.modelId ?? autoResolved.modelId}`,
  );

  // 2) POC config file resolution
  const configPath = path.join(rootDir, 'poc-config.json');
  fs.writeFileSync(configPath, JSON.stringify({ provider: 'faux', model: 'faux-1' }), 'utf8');
  const fileResolved = resolvePocProvider({ env: { ...cleanEnv, POC_CONFIG: configPath } });
  evidence.configFile = {
    path: configPath,
    mode: fileResolved.mode,
    provider: fileResolved.provider,
    modelId: fileResolved.modelId,
  };
  check(
    'config-file-resolution',
    fileResolved.mode === 'mock' && fileResolved.provider === 'faux' && fileResolved.modelId === 'faux-1',
    `mode=${fileResolved.mode} provider=${fileResolved.provider} model=${fileResolved.modelId}`,
  );

  // 3) Real provider small call when an API key env var exists (non-fatal to deterministic mock exit)
  if (autoResolved.mode === 'real') {
    const probe = await probeRealProvider(autoResolved, { timeoutMs: 30_000 });
    evidence.realCall = probe;
    console.log(
      `${probe.ok ? 'PASS' : 'INFO'} real-call — provider=${probe.provider} model=${autoResolved.modelId ?? probe.model} ok=${probe.ok} latencyMs=${probe.latencyMs ?? 'n/a'}${probe.error ? ` error=${probe.error}` : ` text=${JSON.stringify(probe.text)}`}`,
    );
  } else {
    evidence.realCall = { skipped: true, reason: autoResolved.reason };
    console.log(`INFO real-call — skipped (${autoResolved.reason})`);
  }

  // 4) Deterministic mock loop: agent loop + three custom tools -> normalized events
  const mockResolved = resolvePocProvider({
    env: { ...cleanEnv, POC_PROVIDER: 'mock', POC_MODEL: 'faux-1' },
  });
  const first = await runMockFlow(dataDir, mockResolved);
  const promptA = 'POC self-test: echo hello, write and read a note, then summarize.';
  const resultA = await first.session.promptAndWait(promptA);
  await waitFor(() => first.events.some((event) => event.type === 'run.ended'));
  const eventsA = first.events.slice();

  check('mock-loop-done', resultA.settled.status === 'done', `settled=${resultA.settled.status}`);

  const requiredTypes = [
    'run.started',
    'message.delta',
    'message.completed',
    'tool.started',
    'tool.ended',
    'run.ended',
  ];
  const typesA = typesOf(eventsA);
  check(
    'normalized-event-types',
    requiredTypes.every((type) => typesA.includes(type)),
    `events=${eventsA.length} types=${typesA.join(',')}`,
  );
  evidence.eventsA = {
    count: eventsA.length,
    types: typesA,
    first: eventsA[0]?.type,
    last: eventsA.at(-1)?.type,
    toolStarts: eventsA.filter((event) => event.type === 'tool.started').map((event) => event.name),
    toolEnds: eventsA
      .filter((event) => event.type === 'tool.ended')
      .map((event) => ({ name: event.name, status: event.status })),
    deltas: eventsA.filter((event) => event.type === 'message.delta').length,
  };
  check(
    'event-order',
    eventsA[0]?.type === 'run.started' &&
      eventsA.at(-1)?.type === 'run.ended' &&
      firstIndex(eventsA, 'message.delta') < firstIndex(eventsA, 'message.completed') &&
      firstIndex(eventsA, 'message.completed') < firstIndex(eventsA, 'tool.started') &&
      firstIndex(eventsA, 'tool.started') < firstIndex(eventsA, 'tool.ended'),
    `first=${eventsA[0]?.type} last=${eventsA.at(-1)?.type}`,
  );
  check(
    'event-envelope',
    eventsA.every(
      (event, index) =>
        typeof event.seq === 'number' &&
        typeof event.ts === 'number' &&
        typeof event.run_id === 'string' &&
        event.run_id.length > 0 &&
        (index === 0 || event.seq > eventsA[index - 1].seq),
    ),
    `run_id=${eventsA[0]?.run_id} seq=${eventsA[0]?.seq}..${eventsA.at(-1)?.seq}`,
  );
  const startedNames = eventsA.filter((event) => event.type === 'tool.started').map((event) => event.name);
  const endedTools = eventsA.filter((event) => event.type === 'tool.ended');
  check(
    'tools-called',
    ['poc_echo', 'poc_fs_write', 'poc_fs_read'].every((name) => startedNames.includes(name)) &&
      endedTools.length === 3 &&
      endedTools.every((event) => event.status === 'ok') &&
      endedTools.every((event) => startedNames.includes(event.name)),
    `started=[${startedNames.join(',')}] ended=[${endedTools.map((event) => `${event.name}:${event.status}`).join(',')}]`,
  );
  const notePath = path.join(dataDir, 'files', 'poc-note.txt');
  const noteContent = readFileOrNull(notePath);
  check(
    'poc-fs-write-read',
    noteContent === 'mock file content' &&
      endedTools.some(
        (event) => event.name === 'poc_fs_read' && String(event.result_summary).includes('mock file content'),
      ),
    `file=${notePath} bytes=${noteContent ? Buffer.byteLength(noteContent) : 0}`,
  );

  const entriesA = await first.session.listEntries();
  const summaryA = entriesA.map(summarizeEntry);
  const usersA = summaryA.filter((entry) => entry.role === 'user').map((entry) => entry.text);
  const assistantA = summaryA.filter((entry) => entry.role === 'assistant');
  const toolResultsA = summaryA.filter((entry) => entry.role === 'toolResult');
  check(
    'transcript-entries',
    usersA.includes(promptA) &&
      assistantA.length >= 3 &&
      toolResultsA.length === 3 &&
      assistantA.at(-1)?.text?.includes('POC mock 完成'),
    `entries=${entriesA.length} users=${usersA.length} assistants=${assistantA.length} toolResults=${toolResultsA.length} final=${JSON.stringify(assistantA.at(-1)?.text ?? '')}`,
  );
  evidence.transcriptA = {
    count: entriesA.length,
    kinds: summaryA.map((entry) => entry.kind),
    finalText: assistantA.at(-1)?.text ?? null,
    toolResults: toolResultsA.map((entry) => ({ tool: entry.toolName, text: entry.text, isError: entry.isError })),
  };

  // 5) Durable persistence: close Harness, reopen same JSONL storage
  await first.session.close();
  const sessionDir = path.join(dataDir, 'sessions');
  const sessionFiles = fs.existsSync(sessionDir) ? fs.readdirSync(sessionDir) : [];
  const mainSize = fs.existsSync(path.join(sessionDir, 'main.jsonl'))
    ? fs.statSync(path.join(sessionDir, 'main.jsonl')).size
    : 0;
  evidence.storage = { sessionDir, files: sessionFiles, mainJsonlBytes: mainSize };
  check(
    'durable-storage-files',
    sessionFiles.length > 0 && mainSize > 0,
    `files=[${sessionFiles.join(',')}] main.jsonl=${mainSize}B`,
  );

  const reopened = await runMockFlow(dataDir, mockResolved);
  const entriesB = await reopened.session.listEntries();
  const summaryB = entriesB.map(summarizeEntry);
  const replayEvents = replayEventsFromEntries(entriesB);
  const replayTypes = typesOf(replayEvents);
  check(
    'durable-reopen-entries',
    entriesB.length === entriesA.length &&
      summaryB.filter((entry) => entry.role === 'user').map((entry) => entry.text).includes(promptA) &&
      summaryB.filter((entry) => entry.role === 'toolResult').length === 3 &&
      reopened.session.info.conversationId === first.session.info.conversationId,
    `entries=${entriesB.length} (before=${entriesA.length}) conversationId=${reopened.session.info.conversationId}`,
  );
  check(
    'durable-reopen-events',
    ['message.completed', 'tool.started', 'tool.ended'].every((type) => replayTypes.includes(type)) &&
      replayEvents.filter((event) => event.type === 'tool.ended').length === 3,
    `replayed=${replayEvents.length} types=${replayTypes.join(',')}`,
  );
  evidence.reopen = {
    entries: entriesB.length,
    conversationId: reopened.session.info.conversationId,
    replayCount: replayEvents.length,
    replayTypes,
  };

  // 6) Continue conversation after reopen
  const promptB = 'POC follow-up after reopen: continue.';
  const resultB = await reopened.session.promptAndWait(promptB);
  await waitFor(() => reopened.events.some((event) => event.type === 'run.ended'));
  const eventsB = reopened.events.slice();
  const entriesC = await reopened.session.listEntries();
  const summaryC = entriesC.map(summarizeEntry);
  const usersC = summaryC.filter((entry) => entry.role === 'user').map((entry) => entry.text);
  check(
    'durable-continue',
    resultB.settled.status === 'done' &&
      entriesC.length > entriesB.length &&
      usersC.includes(promptA) &&
      usersC.includes(promptB) &&
      eventsB[0]?.type === 'run.started' &&
      eventsB.at(-1)?.type === 'run.ended' &&
      eventsB.some((event) => event.type === 'tool.ended'),
    `entries ${entriesB.length}->${entriesC.length} events=${eventsB.length} last=${eventsB.at(-1)?.type}`,
  );
  evidence.continue = {
    settled: resultB.settled.status,
    entriesBefore: entriesB.length,
    entriesAfter: entriesC.length,
    events: eventsB.length,
    types: typesOf(eventsB),
    users: usersC,
    finalText: summaryC.filter((entry) => entry.role === 'assistant').at(-1)?.text ?? null,
  };
  await reopened.session.close();

  if (process.env.POC_KEEP === '1') {
    console.log(`INFO kept POC temp dir: ${rootDir}`);
  } else {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }

  evidence.pass = failures.length === 0;
  if (failures.length > 0) evidence.failures = failures;
  console.log(`RESULT: ${failures.length === 0 ? 'PASS' : 'FAIL'}`);
  console.log(JSON.stringify(evidence, null, 2));
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('FAIL fatal —', error?.stack ?? error);
  process.exitCode = 1;
});
