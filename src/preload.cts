// A sandboxed preload runs as CommonJS and can require only `electron`.
import { contextBridge, ipcRenderer } from 'electron';
import type { OpenWorktreeRequest, RepoHarnessDesktopBridge } from './native-contract.js';

const bridge: RepoHarnessDesktopBridge = {
  openWorktree: async (request: OpenWorktreeRequest) => { await ipcRenderer.invoke('repo-harness:open-worktree', request); },
};

contextBridge.exposeInMainWorld('repoHarnessDesktop', bridge);
