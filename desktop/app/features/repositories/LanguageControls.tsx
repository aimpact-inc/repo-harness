import { effect, signal, Text, View } from "nsh";
import {
  DOCUMENTATION_LANGUAGES,
  fetchDocumentationLanguage,
  writeDocumentationLanguage,
  type DocumentationLanguage,
} from "../../api/reads";
import { t } from "../../i18n";
import { Alert, AlertDescription, AlertTitle, Badge, Tabs, TabsList, TabsTrigger } from "../../ui";

export interface DocumentationLanguageControlProps {
  readonly origin: string | null;
  readonly repositoryId: string;
  readonly refreshTick: number;
  readonly initialLanguage?: DocumentationLanguage | null;
}

export function DocumentationLanguageControl(props: DocumentationLanguageControlProps) {
  const value = signal<DocumentationLanguage | null>(props.initialLanguage ?? null);
  const loaded = signal<boolean>(props.initialLanguage !== undefined);
  const saveState = signal<"idle" | "saving" | "saved" | "error">("idle");
  const errorText = signal<string | null>(null);

  const load = async (origin: string, repoId: string) => {
    try {
      const lang = await fetchDocumentationLanguage(origin, repoId);
      value.set(lang);
      loaded.set(true);
      errorText.set(null);
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  effect(() => {
    const o = props.origin;
    const id = props.repositoryId;
    const _tick = props.refreshTick;
    if (o && props.initialLanguage === undefined) {
      void load(o, id);
    }
  });

  const handleChoose = async (next: DocumentationLanguage) => {
    if (!loaded() || saveState() === "saving") return;
    saveState.set("saving");
    errorText.set(null);
    const res = await writeDocumentationLanguage(props.repositoryId, next);
    if (res.ok) {
      saveState.set("saved");
      value.set(next);
      if (props.origin) await load(props.origin, props.repositoryId);
    } else {
      saveState.set("error");
      errorText.set(`${res.code}: ${res.message}${res.nextAction ? ` — ${res.nextAction}` : ""}`);
    }
  };

  return (
    <View class="gap-2 pt-1">
      <View class="flex-row flex-wrap items-center gap-3">
        <Text class="text-xs text-muted-foreground">{t("language.docs.title")}</Text>
        <Tabs
          value={value() ?? "follow-user"}
          onValueChange={(next) => {
            const lang = DOCUMENTATION_LANGUAGES.find((opt) => opt === next);
            if (lang) void handleChoose(lang);
          }}
        >
          <TabsList accessibilityLabel={t("language.docs.title")}>
            <Each of={DOCUMENTATION_LANGUAGES} key={(opt) => opt}>
              {(opt) => <TabsTrigger value={opt()}>{t(`language.option.${opt()}`)}</TabsTrigger>}
            </Each>
          </TabsList>
        </Tabs>
        <If when={loaded() && value() === null}>
          <View>
            <Badge variant="secondary">{t("language.option.unset")}</Badge>
          </View>
        </If>
        <If when={saveState() === "saving"}>
          <Text class="text-xs text-muted-foreground">{t("language.saving")}</Text>
        </If>
        <If when={saveState() === "saved"}>
          <Text class="text-xs font-medium text-success-text">{t("language.saved")}</Text>
        </If>
      </View>
      <If when={errorText()}>
        {(err) => (
          <Alert variant="destructive" live>
            <AlertTitle>{t("settings.refused.title")}</AlertTitle>
            <AlertDescription>{err()}</AlertDescription>
          </Alert>
        )}
      </If>
    </View>
  );
}
