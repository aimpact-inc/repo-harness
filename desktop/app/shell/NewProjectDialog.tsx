import { computed, Scroll, signal, Text, View } from "nsh";
import planMap from "@rh/assets/plan-map.json";
import { validLocalProjectName } from "@rh/core/operator/project-create";
import { t } from "../i18n";
import {
  Alert,
  AlertTitle,
  Button,
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  FieldLabel,
  Input,
  RadioGroup,
  RadioGroupItem,
} from "../ui";
import { CommandLine } from "../components/CommandLine";

export interface StackPlan {
  readonly code: string;
  readonly name: string;
  readonly stack: string;
  /** `stack`: the command runs the official create command. `structure`: it writes the harness structure only. */
  readonly scaffold: string;
}

/** The stack plans in catalog order. `assets/plan-map.json` is their one source; the app keeps no copy. */
export const STACK_PLANS: readonly StackPlan[] = Object.entries(planMap.plans).map(([code, plan]) => ({
  code,
  name: plan.name,
  stack: plan.stack,
  scaffold: plan.scaffold,
}));

const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]*$/u;
export const DEFAULT_PLAN = "C";

/** True when `rh run init-project` writes only the harness structure for the plan and does not install its stack. */
export const structureOnly = (plan: string): boolean =>
  STACK_PLANS.find((entry) => entry.code === plan)?.scaffold === "structure";

export const validProjectName = (name: string): boolean => PROJECT_NAME.test(name);

/** The `rh run init-project` command for a name and a plan code, or null when either is not valid. */
export function initProjectCommand(name: string, plan: string): string | null {
  if (!validProjectName(name) || !STACK_PLANS.some((entry) => entry.code === plan)) return null;
  return `rh run init-project ${name} ${plan}`;
}

/** The local project creation flow. Stack commands are optional developer reference, never a prerequisite. */
export function NewProjectDialog(props: { readonly open: boolean; readonly onOpenChange: (open: boolean) => void; readonly createLocal: (name:string)=>Promise<void> }) {
  const name = signal("my-app");
  const plan = signal(DEFAULT_PLAN);
  const command = computed(() => validLocalProjectName(name()) ? initProjectCommand(name(), plan()) : null);
  const showStack=signal(false);
  const valid=()=>validLocalProjectName(name());
  const creating=signal(false);
  const create=async()=>{
    if(!valid()||creating())return;
    creating.set(true);
    const selected=name();
    showStack.set(false);
    props.onOpenChange(false);
    try{await props.createLocal(selected);}finally{creating.set(false);}
  };

  return (
    <Dialog testID="new-project-dialog" open={props.open} onOpenChange={open=>{if(!open)showStack.set(false);props.onOpenChange(open);}} class="max-w-2xl">
      <DialogHeader>
        <DialogTitle>{t("newProject.title")}</DialogTitle>
        <DialogDescription>{t("newProject.localBody")}</DialogDescription>
      </DialogHeader>
      <Field invalid={!valid()}>
        <FieldLabel>{t("newProject.name")}</FieldLabel>
        <Input
          testID="new-project-name"
          autoCorrect={false}
          mono
          value={name()}
          invalid={!valid()}
          accessibilityLabel={t("newProject.name")}
          onChange={(e) => name.set(e.value)}
        />
        <FieldError testID="new-project-name-error">
          {valid() ? null : t("newProject.nameInvalid")}
        </FieldError>
      </Field>
      <View class="flex-row items-center justify-between gap-2">
        <Button testID="new-project-stack" size="sm" variant="ghost" onPress={()=>showStack.update(value=>!value)}>{t(showStack()?"newProject.hideStack":"newProject.showStack")}</Button>
        <Button testID="new-project-create-local" disabled={!valid()||creating()} loading={creating()} onPress={()=>void create()}>{t("newProject.createLocal")}</Button>
      </View>
      <If when={showStack()}>
      <Text class="text-xs text-muted-foreground">{t("newProject.body")}</Text>
      <Scroll class="max-h-80" contentClass="w-full">
        <RadioGroup
          testID="new-project-plans"
          accessibilityLabel={t("newProject.plan")}
          value={plan()}
          onValueChange={(next) => plan.set(next)}
        >
          <Each of={STACK_PLANS} key={(entry) => entry.code}>
            {(entry) => (
              <RadioGroupItem
                testID={`new-project-plan-${entry().code}`}
                value={entry().code}
                label={entry().name}
                description={entry().stack}
              />
            )}
          </Each>
        </RadioGroup>
      </Scroll>
      <If when={structureOnly(plan())}>
        <Alert testID="new-project-structure-only" variant="warning">
          <AlertTitle>{t("newProject.structureOnly")}</AlertTitle>
        </Alert>
      </If>
      <If when={command()}>{(cmd) => <CommandLine command={cmd()} />}</If>
      </If>
    </Dialog>
  );
}
