import { signal, Text, type Accessor } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { OPERATOR_PROJECT_CREATE_PATH, validLocalProjectName, type LocalProjectCreated } from "@rh/core/operator/project-create";
import { postWrite, type OperatorStore } from "../api/client";
import { refusalText } from "../api/refusal-text";
import { t, type OperatorMessageKey } from "../i18n";
import { Button, Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui";
import { openRepository } from "./repository";

const REFUSAL: Readonly<Record<string, OperatorMessageKey>> = {
  repository_missing: "openRepository.missing",
  repository_unreadable: "openRepository.unreadable",
  repository_not_adopted: "openRepository.notAdopted",
  repository_not_primary_checkout: "openRepository.worktree",
  repository_git_probe_failed: "openRepository.git",
  repository_setup_failed: "openRepository.setup.failed",
  reconcile_required: "openRepository.setup.unknown",
  registry_unavailable: "openRepository.registry",
  open_failed: "openRepository.picker",
  repository_create_exists: "newProject.exists",
  repository_create_parent: "newProject.parentInvalid",
  repository_create_incomplete: "newProject.incomplete",
};

export interface OpenProblem {
  readonly code: string;
  readonly path: string | null;
  /** The reason that the setup itself reports. */
  readonly detail: string | null;
}

/** Picks a folder, registers it with the local service and opens it. A folder without repo-harness is set up on request. */
export function createOpenRepository(store: OperatorStore, host: Accessor<{ readonly origin: string } | null>, onOpened = (id:string) => openRepository(store,id)) {
  const problem = signal<OpenProblem | null>(null);
  const settingUp = signal(false);
  let picking = false;

  const send = async (action: "open" | "setup", path: string) => {
    const expected = host();
    if (expected === null) return;
    const reply = await postWrite<{ readonly repository_id: string }>(`/api/v1/repositories/${action}`, { path });
    if (host() !== expected) return;
    if (!reply.ok) {
      problem.set({ code: reply.code, path, detail: reply.code === "repository_setup_failed" ? reply.message : null });
      return;
    }
    problem.set(null);
    // The switch and all question consumers use the same verified host observation.
    await store.refresh(expected.origin, expected);
    const observed = store.registryObservation();
    if (host() !== expected || observed?.hostEpoch !== expected
      || !observed.repositories.some(row => row.repository_id === reply.data.repository_id)) return;
    onOpened(reply.data.repository_id);
  };

  const pick = async () => {
    if (picking) return;
    picking = true;
    try {
      const picked = await OperatorHost.chooseRepository(t("openRepository.title"), t("openRepository.confirm"));
      if (picked.cancelled) return;
      if (picked.ok && picked.value) await send("open", picked.value);
      else problem.set({ code: "open_failed", path: null, detail: null });
    } catch {
      problem.set({ code: "open_failed", path: null, detail: null });
    } finally {
      picking = false;
    }
  };

  /** Creates only a new local Git/RH project in a user-selected parent. No remote or stack is created. Null when there is none. */
  const create = async (name:string):Promise<string|null> => {
    if(picking||!validLocalProjectName(name))return null;
    const expected=host();if(!expected)return null;
    picking=true;
    try{
      const parent=await OperatorHost.chooseRepository(t("newProject.parent"),t("newProject.createLocal"));
      if(parent.cancelled||host()!==expected)return null;
      if(!parent.ok||!parent.value){problem.set({code:"open_failed",path:null,detail:null});return null;}
      const reply=await postWrite<LocalProjectCreated>(OPERATOR_PROJECT_CREATE_PATH,{parent:parent.value,name});
      if(host()!==expected)return null;
      if(!reply.ok){problem.set({code:["reconcile_required","network_error","invalid_response","write_request_failed","native_write_failed"].includes(reply.code)?"repository_create_incomplete":reply.code,path:parent.value,detail:null});return null;}
      // A successful write is not enough: select only after the new registry entry is actually observed.
      await store.refresh(expected.origin,expected);
      const observed=store.registryObservation();
      if(host()!==expected||observed?.hostEpoch!==expected||
         !observed.repositories.some(row=>row.repository_id===reply.data.repository_id)){
        problem.set({code:"repository_create_incomplete",path:reply.data.path,detail:null});return null;
      }
      problem.set(null);return reply.data.repository_id;
    }catch{
      if(host()===expected)problem.set({code:"repository_create_incomplete",path:null,detail:null});
      return null;
    }finally{picking=false;}
  };
  const setUp = async () => {
    const path = problem()?.path;
    if (!path || settingUp()) return;
    settingUp.set(true);
    try {
      await send("setup", path);
    } catch {
      problem.set({ code: "server_unavailable", path, detail: null });
    } finally {
      settingUp.set(false);
    }
  };

  const dismiss = () => {
    if (!settingUp()) problem.set(null);
  };

  return { problem, settingUp, pick, create, setUp, dismiss };
}

/** Asks to set up a folder without repo-harness, or says why the folder did not open. */
export function OpenRepositoryDialog(props: { readonly flow: ReturnType<typeof createOpenRepository> }) {
  const problem = () => props.flow.problem();
  const canSetUp = () => problem()?.code === "repository_not_adopted" || problem()?.code === "repository_setup_failed";
  return (
    <Dialog
      testID="open-repository-dialog"
      open={problem() !== null}
      onOpenChange={(open) => {
        if (!open) props.flow.dismiss();
      }}
      class="max-w-xl"
    >
      <DialogHeader>
        <DialogTitle>
          {t(problem()?.code === "repository_not_adopted" ? "openRepository.setup.title" : "openRepository.failed")}
        </DialogTitle>
        <DialogDescription>{refusalText(problem()?.code ?? "", REFUSAL)}</DialogDescription>
      </DialogHeader>
      <If when={problem()?.path}>
        {(path) => <Text class="font-mono text-xs text-foreground">{path()}</Text>}
      </If>
      <If when={problem()?.detail}>
        {(detail) => <Text class="font-mono text-xs text-danger-text">{detail()}</Text>}
      </If>
      <If when={canSetUp()}>
        <DialogFooter>
          <Button size="sm" variant="ghost" disabled={props.flow.settingUp()} onPress={props.flow.dismiss}>
            {t("openRepository.setup.cancel")}
          </Button>
          <Button testID="open-repository-setup" size="sm" loading={props.flow.settingUp()} onPress={() => void props.flow.setUp()}>
            {t("openRepository.setup.confirm")}
          </Button>
        </DialogFooter>
      </If>
    </Dialog>
  );
}
