import React, { useState, useEffect, useRef } from 'react';
import { X, Loader2, GitBranch, GitPullRequest } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { ApplyEntry, FileResult, LinkMode, RepoFiles } from '../types';
import { FilePicker, FileResults, useFileSelection } from './FilePicker';
import { toDisplayPath, resolveWorktreeBase, lastSegment, isAbsolutePath } from '../utils/path';

const BRANCH_PREFIX = 'feature/';

interface PrSummary {
  number: number;
  title: string;
  author: string;
  head: string;
  base: string;
  state: string;
  isDraft: boolean;
  fromFork: boolean;
  url: string;
}

interface GraftModalProps {
  repoPath: string;
  homeDir: string | null;
  worktreeDir: string;
  // Per-repo base branch override; unset means use the repo's GitHub default.
  defaultBranch?: string;
  // The repo's default branch on GitHub; null if unknown or still being looked up.
  githubDefault: string | null;
  files: RepoFiles;
  // Command offered to run in the new worktree (the repo's saved one).
  setupCommand: string;
  linkModes: { agent: LinkMode; env: LinkMode };
  onClose: () => void;
  onSubmit: (
    path: string,
    branch: string,
    newBranch: boolean,
    baseBranch: string | undefined,
    files: ApplyEntry[],
    command: string
  ) => Promise<FileResult[]>;
  // Graft from a pull request: `pr` is its number.
  onSubmitPr: (path: string, pr: string, files: ApplyEntry[], command: string) => Promise<FileResult[]>;
}

export const GraftModal: React.FC<GraftModalProps> = ({
  repoPath,
  homeDir,
  worktreeDir,
  defaultBranch,
  githubDefault,
  files,
  setupCommand,
  linkModes,
  onClose,
  onSubmit,
  onSubmitPr,
}) => {
  const [source, setSource] = useState<'branch' | 'pr'>('branch');
  const [prInput, setPrInput] = useState('');
  const [pr, setPr] = useState<PrSummary | null>(null);
  const [prLoading, setPrLoading] = useState(false);
  const [branches, setBranches] = useState<string[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<FileResult[] | null>(null);
  const [runAfter, setRunAfter] = useState(setupCommand);
  const selection = useFileSelection(files, linkModes);

  // Form states
  const [path, setPath] = useState('');
  const [isNewBranch, setIsNewBranch] = useState(true);
  const [newBranchName, setNewBranchName] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [existingBranch, setExistingBranch] = useState('');

  const fullPath = isAbsolutePath(path.trim())
    ? path.trim()
    : `${resolveWorktreeBase(repoPath, worktreeDir, homeDir)}/${path.trim()}`;
  const previewPath = toDisplayPath(path.trim() ? fullPath : `${fullPath}[folder-name]`, homeDir);

  // The branch name follows the worktree name until the user types their own.
  const worktreeName = lastSegment(path.trim()).replace(/\s+/g, '-');
  const suggestedBranch = worktreeName ? `${BRANCH_PREFIX}${worktreeName}` : '';

  useEffect(() => {
    const fetchBranches = async () => {
      try {
        setBranches(await invoke<string[]>('get_git_branches', { repoPath }));
      } catch (err: any) {
        setError(err?.toString() || 'Failed to fetch branches');
      } finally {
        setLoadingBranches(false);
      }
    };
    fetchBranches();
  }, [repoPath]);

  // Preselect the repo override, then GitHub's default, then main/master, then
  // anything. GitHub's can arrive late, so never replace the user's own pick.
  const picked = useRef(false);
  useEffect(() => {
    if (picked.current || branches.length === 0) return;
    const find = (name?: string | null) =>
      name ? branches.find((b) => b === name) ?? branches.find((b) => b === `origin/${name}`) : undefined;
    const base =
      find(defaultBranch) ??
      find(githubDefault) ??
      branches.find((b) => ['main', 'master', 'origin/main', 'origin/master'].includes(b)) ??
      branches[0];
    setBaseBranch(base);
    setExistingBranch(base);
  }, [branches, defaultBranch, githubDefault]);

  // Accepts a number, a PR URL, or a branch name (whatever `gh pr view` does).
  const lookUpPr = async () => {
    const query = prInput.trim();
    if (!query || prLoading || (pr && (String(pr.number) === query || pr.url === query))) return;
    setPrLoading(true);
    setError(null);
    setPr(null);
    try {
      const found = await invoke<PrSummary>('get_pr', { repoPath, pr: query });
      setPr(found);
      if (!path.trim()) setPath(`pr-${found.number}`);
    } catch (err: any) {
      setError(err?.toString() || 'Pull request not found');
    } finally {
      setPrLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (source === 'pr') {
      if (!pr) {
        lookUpPr();
        return;
      }
      if (!path.trim()) {
        setError('Path/folder name is required');
        return;
      }
      setSubmitting(true);
      setError(null);
      try {
        const res = await onSubmitPr(fullPath, String(pr.number), selection.build(), runAfter.trim());
        if (res.some((r) => r.status === 'skipped')) setResults(res);
        else onClose();
      } catch (err: any) {
        setError(err?.toString() || 'Failed to check out the pull request');
      } finally {
        setSubmitting(false);
      }
      return;
    }
    if (!path.trim()) {
      setError('Path/folder name is required');
      return;
    }

    const branchToUse = isNewBranch ? newBranchName.trim() || suggestedBranch : existingBranch;
    if (!branchToUse) {
      setError(isNewBranch ? 'New branch name is required' : 'An existing branch must be selected');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await onSubmit(
        fullPath,
        branchToUse,
        isNewBranch,
        isNewBranch ? baseBranch : undefined,
        selection.build(),
        runAfter.trim()
      );
      // Surface skipped files instead of closing; a clean run just closes.
      if (res.some((r) => r.status === 'skipped')) setResults(res);
      else onClose();
    } catch (err: any) {
      setError(err?.toString() || 'Failed to create worktree');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">Graft a New Branch</h2>
          <button type="button" className="panel-close" onClick={onClose} disabled={submitting}>
            <X size={18} />
          </button>
        </div>

        {results ? (
          <>
            <span className="form-help">The worktree was created, but some files were not added:</span>
            <FileResults results={results} />
            <div className="modal-footer">
              <button type="button" className="btn-add" style={{ width: 'auto', padding: '10px 24px' }} onClick={onClose}>
                Done
              </button>
            </div>
          </>
        ) : loadingBranches ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '40px 0', gap: '12px' }}>
            <Loader2 className="loading-spinner" size={32} style={{ color: 'var(--accent-green)' }} />
            <span style={{ color: 'var(--text-muted)' }}>Retrieving git branches...</span>
          </div>
        ) : (
          <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="segmented">
              {(['branch', 'pr'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  className={source === value ? 'active' : ''}
                  onClick={() => {
                    setSource(value);
                    setError(null);
                  }}
                  disabled={submitting}
                >
                  {value === 'branch' ? 'Branch' : 'Pull request'}
                </button>
              ))}
            </div>

            {source === 'pr' && (
              <div className="form-group">
                <label className="form-label" htmlFor="graft-pr">
                  Pull request
                </label>
                <div className="file-entry-row">
                  <input
                    id="graft-pr"
                    type="text"
                    className="form-input"
                    placeholder="431 or https://github.com/org/repo/pull/431"
                    value={prInput}
                    onChange={(e) => {
                      setPrInput(e.target.value);
                      setPr(null);
                    }}
                    onBlur={lookUpPr}
                    disabled={submitting}
                    autoFocus
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="btn-action secondary"
                    style={{ width: 'auto', padding: '10px 16px' }}
                    onClick={lookUpPr}
                    disabled={submitting || prLoading || !prInput.trim()}
                  >
                    {prLoading ? <Loader2 className="loading-spinner" size={14} /> : 'Look up'}
                  </button>
                </div>
                {pr ? (
                  <div className="pr-summary">
                    <div className="pr-summary-title">
                      <GitPullRequest size={14} />
                      <span>
                        #{pr.number} {pr.title}
                      </span>
                    </div>
                    <span className="form-help">
                      {pr.author} wants to merge <span className="mono">{pr.head}</span> into{' '}
                      <span className="mono">{pr.base}</span>
                      {pr.fromFork && ' (from a fork)'}
                      {pr.isDraft && ' · draft'}
                      {pr.state !== 'OPEN' && ` · ${pr.state.toLowerCase()}`}
                    </span>
                  </div>
                ) : (
                  <span className="form-help">Checked out with gh, so pull requests from forks work too.</span>
                )}
              </div>
            )}

            {/* Folder / Path input */}
            <div className="form-group">
              <label className="form-label" htmlFor="graft-path">
                Worktree Path / Folder Name
              </label>
              <input
                id="graft-path"
                type="text"
                className="form-input"
                placeholder="my-worktree-folder"
                value={path}
                onChange={(e) => setPath(e.target.value)}
                disabled={submitting}
                autoFocus={source === 'branch'}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
              />
              <span className="form-help">
                Will be created in:<br />
                <span className="mono" style={{ fontSize: '0.8rem', color: '#fff' }}>{previewPath}</span>
              </span>
            </div>

            {/* Toggle: New vs Existing */}
            {source === 'branch' && (<>
            <div className="form-group" style={{ margin: '4px 0' }}>
              <label className="form-checkbox-label">
                <input
                  type="checkbox"
                  className="form-checkbox"
                  checked={isNewBranch}
                  onChange={(e) => {
                    setIsNewBranch(e.target.checked);
                    setError(null);
                  }}
                  disabled={submitting}
                />
                <span>Create a new branch from a base branch</span>
              </label>
            </div>

            {isNewBranch ? (
              <>
                {/* New branch name */}
                <div className="form-group">
                  <label className="form-label" htmlFor="new-branch-name">
                    New Branch Name
                  </label>
                  <input
                    id="new-branch-name"
                    type="text"
                    className="form-input"
                    placeholder={suggestedBranch || `${BRANCH_PREFIX}something-awesome`}
                    value={newBranchName}
                    onChange={(e) => setNewBranchName(e.target.value)}
                    disabled={submitting}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  <span className="form-help">Leave blank to use the worktree name.</span>
                </div>

                {/* Base branch select */}
                <div className="form-group">
                  <label className="form-label" htmlFor="base-branch">
                    Base Branch
                  </label>
                  <select
                    id="base-branch"
                    className="form-select"
                    value={baseBranch}
                    onChange={(e) => {
                      picked.current = true;
                      setBaseBranch(e.target.value);
                    }}
                    disabled={submitting}
                  >
                    {branches.map((b) => (
                      <option key={`base-${b}`} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            ) : (
              /* Existing branch select */
              <div className="form-group">
                <label className="form-label" htmlFor="existing-branch">
                  Select Existing Branch
                </label>
                {branches.length === 0 ? (
                  <div style={{ color: 'var(--accent-red)', fontSize: '0.85rem' }}>
                    No branches found to checkout.
                  </div>
                ) : (
                  <select
                    id="existing-branch"
                    className="form-select"
                    value={existingBranch}
                    onChange={(e) => {
                      picked.current = true;
                      setExistingBranch(e.target.value);
                    }}
                    disabled={submitting}
                  >
                    {branches.map((b) => (
                      <option key={`exist-${b}`} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
            </>)}

            <FilePicker files={files} selection={selection} disabled={submitting} />

            <div className="form-group">
              <label className="form-label" htmlFor="graft-command">
                Run a command in the new worktree (optional)
              </label>
              <input
                id="graft-command"
                type="text"
                className="form-input mono"
                placeholder="npm install"
                value={runAfter}
                onChange={(e) => setRunAfter(e.target.value)}
                disabled={submitting}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>

            {error && (
              <div style={{ color: 'var(--accent-red)', fontSize: '0.85rem', wordBreak: 'break-word', marginTop: '4px' }}>
                {error}
              </div>
            )}

            <div className="modal-footer">
              <button
                type="button"
                className="btn-action secondary"
                style={{ width: 'auto', padding: '10px 20px' }}
                onClick={onClose}
                disabled={submitting}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn-add"
                style={{ width: 'auto', padding: '10px 24px' }}
                disabled={submitting}
              >
                {submitting ? (
                  <>
                    <Loader2 className="loading-spinner" size={16} />
                    <span>Grafting...</span>
                  </>
                ) : (
                  <>
                    {source === 'pr' ? <GitPullRequest size={16} /> : <GitBranch size={16} />}
                    <span>{source === 'pr' ? (pr ? `Check out #${pr.number}` : 'Look up PR') : 'Graft Branch'}</span>
                  </>
                )}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
