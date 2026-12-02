import { useEffect, useState } from "react";
import { api } from "./data";
import type { ComposerCommand, ComposerConfiguration, ComposerModel, JobKind } from "./model";

function composerCatalog<T>(load = (path: string) => api<T>(path)) {
  const cache = new Map<string, { value?: T; loadedAt?: number; pending?: Promise<T> }>();
  return function useCatalog(path: string | undefined) {
    const [, refresh] = useState(0);
    const [failure, setFailure] = useState<{ path: string; message: string }>();
    useEffect(() => {
      if (!path) return;
      const entry = cache.get(path) ?? {};
      cache.set(path, entry);
      if (entry.loadedAt && Date.now() - entry.loadedAt < 60_000) return;
      entry.pending ??= load(path).then(value => {
        entry.value = value;
        entry.loadedAt = Date.now();
        return value;
      }).finally(() => { entry.pending = undefined; });
      let current = true;
      void entry.pending.then(() => {
        if (current) { setFailure(undefined); refresh(value => value + 1); }
      }, error => { if (current) setFailure({ path, message: error.message }); });
      return () => { current = false; };
    }, [path]);
    return {
      value: path ? cache.get(path)?.value : undefined,
      error: path && failure?.path === path ? failure.message : undefined,
    };
  };
}

function params(kind: string, cwd: string, sessionId?: string): string {
  return new URLSearchParams({ kind, cwd, ...(sessionId ? { sessionId } : {}) }).toString();
}

const useModels = composerCatalog<ComposerModel[]>();
const useCommands = composerCatalog<ComposerCommand[]>();
const directoryDefaults = new Map<string, ComposerConfiguration>();
const useConfiguration = composerCatalog(async (path: string) => {
  const value = await api<ComposerConfiguration>(path);
  const query = new URLSearchParams(path.split("?")[1]);
  query.delete("sessionId");
  directoryDefaults.set(query.toString(), { defaults: value.defaults, effective: value.defaults, ...(value.defaultModel ? { defaultModel: value.defaultModel } : {}) });
  return value;
});

export function useComposerModels(kind: JobKind, enabled: boolean) {
  return useModels(enabled ? `/api/models?kind=${kind}` : undefined).value;
}

export function useComposerConfiguration(kind: JobKind, cwd: string, sessionId: string | undefined, enabled: boolean) {
  const configuration = useConfiguration(enabled ? `/api/composer/configuration?${params(kind, cwd, sessionId)}` : undefined).value;
  return { configuration, defaults: enabled ? directoryDefaults.get(params(kind, cwd)) : undefined };
}

export function useComposerCommands(kind: string, cwd: string, sessionId?: string) {
  // Claude can append commands supplied by a particular live child.
  return useCommands(`/api/commands?${params(kind, cwd, kind === "claude" ? sessionId : undefined)}`);
}
