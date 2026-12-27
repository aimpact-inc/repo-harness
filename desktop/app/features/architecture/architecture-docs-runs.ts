import { cleanup, signal } from "nsh";
import { OperatorHost } from "repo-harness-native";
import {
  decodeArchitectureDocsAccepted,
  decodeArchitectureDocsView,
  type ArchitectureDocsAcceptedV1,
  type ArchitectureDocsViewV1,
} from "@rh/core/operator/architecture-docs";
import { getJson } from "../../api/client";
import { postDecodedWrite, type OperatorWriteAnswer } from "../../api/write-result";

const RUNS_PATH = "/api/v1/architecture/docs-runs";
const POLL_MS = 2000;
/** Failed reads back off 4s, 8s, 16s, 32s; the fifth failure ends the poll. */
const MAX_FAILED_READS = 5;

export type ArchitectureDocsRun =
  | { readonly state: "running" | "ended"; readonly view: ArchitectureDocsViewV1 | null }
  /** The service refused the run or lost it; `code` is its refusal, or `unreachable`. */
  | { readonly state: "refused"; readonly code: string };

export interface ArchitectureDocsRuns {
  readonly of: (repositoryId: string) => ArchitectureDocsRun | null;
  readonly start: (repositoryId: string) => void;
  readonly dismiss: (repositoryId: string) => void;
}

export interface ArchitectureDocsRunsPorts {
  readonly start: (repositoryId: string) => Promise<OperatorWriteAnswer<ArchitectureDocsAcceptedV1>>;
  /** The run, or the refusal code of a read that has no answer to wait for; null asks for another try. */
  readonly read: (runId: string) => Promise<ArchitectureDocsViewV1 | { readonly code: string } | null>;
  readonly pollMs: number;
}

/** The runs of this app by repository. They live as long as the app, so a run stays on the page after a visit elsewhere. */
export function createArchitectureDocsRuns(ports: ArchitectureDocsRunsPorts): ArchitectureDocsRuns {
  const runs = signal<Readonly<Record<string, ArchitectureDocsRun>>>({});
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let closed = false;
  cleanup(() => {
    closed = true;
    for (const timer of timers) clearTimeout(timer);
  });
  const set = (repositoryId: string, run: ArchitectureDocsRun) => runs.update((all) => ({ ...all, [repositoryId]: run }));

  const poll = async (repositoryId: string, runId: string, failed: number): Promise<void> => {
    const read = await ports.read(runId);
    if (closed) return;
    if (read !== null && "code" in read) {
      set(repositoryId, { state: "refused", code: read.code });
      return;
    }
    if (read !== null) set(repositoryId, { state: read.step === "ended" ? "ended" : "running", view: read });
    if (read?.step === "ended") return;
    const failures = read === null ? failed + 1 : 0;
    if (failures === MAX_FAILED_READS) {
      set(repositoryId, { state: "refused", code: "unreachable" });
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(timer);
      void poll(repositoryId, runId, failures);
    }, ports.pollMs * 2 ** failures);
    timers.add(timer);
  };

  return {
    of: (repositoryId) => runs()[repositoryId] ?? null,
    start(repositoryId) {
      if (runs()[repositoryId]?.state === "running") return;
      set(repositoryId, { state: "running", view: null });
      void ports.start(repositoryId).then((answer) => {
        if (closed) return;
        if (answer.state === "ok") void poll(repositoryId, answer.value.run_id, 0);
        else set(repositoryId, { state: "refused", code: answer.state === "refused" ? answer.error.code : "unreachable" });
      });
    },
    dismiss: (repositoryId) => runs.update(({ [repositoryId]: _ended, ...rest }) => rest),
  };
}

export function architectureDocsRunsPorts(origin: () => string | null): ArchitectureDocsRunsPorts {
  return {
    pollMs: POLL_MS,
    start: (repositoryId) =>
      postDecodedWrite(RUNS_PATH, { repository_id: repositoryId }, decodeArchitectureDocsAccepted, OperatorHost.randomUuid()),
    async read(runId) {
      const base = origin();
      if (base === null) return null;
      const res = await getJson<unknown>(base, `${RUNS_PATH}/${runId}`);
      if (!res.ok) return res.status === 404 ? { code: "run_not_found" } : null;
      try {
        return decodeArchitectureDocsView(res.data);
      } catch {
        return null;
      }
    },
  };
}
