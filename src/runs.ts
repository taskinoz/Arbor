import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

// Commands run in worktrees. They live here, at the app level, rather than in
// the dialog that started them, so a dev server keeps running (and keeps its
// log) after the dialog closes. Arbor stops anything still running on quit.

export type RunStatus =
  | { kind: 'running' }
  | { kind: 'exited'; code: number }
  | { kind: 'stopped' }
  | { kind: 'error'; message: string };

export interface Run {
  id: string;
  repoPath: string;
  worktreePath: string;
  label: string;
  command: string;
  output: string;
  status: RunStatus;
  startedAt: number;
}

// Keep each log bounded so a chatty command can't grow it without limit.
const MAX_OUTPUT = 200_000;

// Every state change redraws the app, so output is collected and added in
// batches rather than per chunk.
const FLUSH_MS = 100;

// Most tools emit no colour when piped, but some force it.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const clean = (text: string) => text.replace(ANSI, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

export const useRuns = () => {
  const [runs, setRuns] = useState<Record<string, Run>>({});
  const pending = useRef(new Map<string, string>());
  const flushTimer = useRef<number | undefined>(undefined);
  // Runs the user stopped: some shells exit with a code of their own then.
  const stopping = useRef(new Set<string>());

  const update = (id: string, change: (run: Run) => Partial<Run>) =>
    setRuns((prev) => (prev[id] ? { ...prev, [id]: { ...prev[id], ...change(prev[id]) } } : prev));

  const flush = () => {
    window.clearTimeout(flushTimer.current);
    flushTimer.current = undefined;
    for (const [id, text] of pending.current) {
      update(id, (run) => {
        const next = run.output + clean(text);
        return { output: next.length > MAX_OUTPUT ? `[earlier output trimmed]\n${next.slice(-MAX_OUTPUT)}` : next };
      });
    }
    pending.current.clear();
  };

  useEffect(() => {
    const unlisteners: Array<Promise<() => void>> = [
      listen<{ runId: string; text: string }>('command-output', (e) => {
        const { runId, text } = e.payload;
        pending.current.set(runId, (pending.current.get(runId) ?? '') + text);
        flushTimer.current ??= window.setTimeout(flush, FLUSH_MS);
      }),
      listen<{ runId: string; code: number | null; error: string | null }>('command-exit', (e) => {
        const { runId, code, error } = e.payload;
        flush();
        const stopped = stopping.current.delete(runId);
        update(runId, () => ({
          status: error
            ? { kind: 'error', message: error }
            : code === null || stopped
            ? { kind: 'stopped' }
            : { kind: 'exited', code },
        }));
      }),
    ];
    return () => unlisteners.forEach((u) => u.then((f) => f()));
  }, []);

  const start = async (repoPath: string, worktreePath: string, label: string, command: string) => {
    const id = crypto.randomUUID();
    setRuns((prev) => ({
      ...prev,
      [id]: { id, repoPath, worktreePath, label, command, output: `$ ${command}\n`, status: { kind: 'running' }, startedAt: Date.now() },
    }));
    try {
      await invoke('run_command', { repoPath, worktreePath, command, runId: id });
    } catch (err: any) {
      update(id, () => ({ status: { kind: 'error', message: err?.toString() || 'Failed to run command' } }));
    }
    return id;
  };

  const stop = (id: string) => {
    stopping.current.add(id);
    return invoke('stop_command', { runId: id }).catch(() => {});
  };

  // Forget a finished run (its log goes with it).
  const dismiss = (id: string) =>
    setRuns((prev) => {
      if (prev[id]?.status.kind === 'running') return prev;
      const { [id]: _, ...rest } = prev;
      return rest;
    });

  return { runs, start, stop, dismiss };
};

export type Runs = ReturnType<typeof useRuns>;
