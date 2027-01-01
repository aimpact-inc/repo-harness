import { effect, signal } from "nsh";
import {
  DOCUMENTATION_LANGUAGES,
  fetchDocumentationLanguage,
  writeDocumentationLanguage,
  type DocumentationLanguage,
} from "../../api/reads";
import { settingRefusalText } from "../../api/refusal-text";
import { SettingRow } from "../../components/SettingRow";
import { t, type OperatorMessageKey } from "../../i18n";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Card,
  Tabs,
  TabsList,
  TabsTrigger,
} from "../../ui";

export interface DocumentationLanguageControlProps {
  readonly origin: string | null;
  readonly repositoryId: string;
  readonly refreshTick: number;
  readonly initialLanguage?: DocumentationLanguage | null;
}

/**
 * The documentation language of one repository: the repository that the title
 * bar's switch selects. A switch to another repository drops the shown value and
 * save state, and an answer for an earlier repository changes nothing.
 */
export function DocumentationLanguageControl(props: DocumentationLanguageControlProps) {
  const value = signal<DocumentationLanguage | null>(props.initialLanguage ?? null);
  const loaded = signal<boolean>(props.initialLanguage !== undefined);
  const saveState = signal<"idle" | "saving" | "saved" | "error">("idle");
  const failure = signal<{ readonly title: OperatorMessageKey; readonly text: string } | null>(null);
  let shownRepositoryId = props.repositoryId;

  const load = async (origin: string, repoId: string) => {
    try {
      const lang = await fetchDocumentationLanguage(origin, repoId);
      if (repoId !== props.repositoryId) return;
      value.set(lang);
      loaded.set(true);
      failure.set(null);
    } catch (err) {
      if (repoId !== props.repositoryId) return;
      failure.set({ title: "language.readFailed", text: settingRefusalText(err instanceof Error ? err.message : "") });
    }
  };

  effect(() => {
    const o = props.origin;
    const id = props.repositoryId;
    const _tick = props.refreshTick;
    if (id !== shownRepositoryId) {
      shownRepositoryId = id;
      value.set(null);
      loaded.set(false);
      saveState.set("idle");
      failure.set(null);
    }
    if (o && props.initialLanguage === undefined) {
      void load(o, id);
    }
  });

  const handleChoose = async (next: DocumentationLanguage) => {
    if (!loaded() || saveState() === "saving") return;
    saveState.set("saving");
    failure.set(null);
    const repoId = props.repositoryId;
    const res = await writeDocumentationLanguage(repoId, next);
    if (repoId !== props.repositoryId) return;
    if (res.ok) {
      saveState.set("saved");
      value.set(next);
      if (props.origin) await load(props.origin, repoId);
    } else {
      saveState.set("error");
      failure.set({ title: "settings.refused.title", text: settingRefusalText(res.code) });
    }
  };

  return (
    <Card testID="documentation-language-card" size="sm">
      <SettingRow
        title={t("language.docs.title")}
        hint={saveState() === "saving" ? t("language.saving") : saveState() === "saved" ? t("language.saved") : null}
        mark={
          <If when={loaded() && value() === null}>
            <Badge variant="secondary">{t("language.option.unset")}</Badge>
          </If>
        }
      >
        <Tabs
          value={value() ?? "follow-user"}
          onValueChange={(next) => {
            const lang = DOCUMENTATION_LANGUAGES.find((opt) => opt === next);
            if (lang) void handleChoose(lang);
          }}
        >
          <TabsList testID="documentation-language" accessibilityLabel={t("language.docs.title")}>
            <Each of={DOCUMENTATION_LANGUAGES} key={(opt) => opt}>
              {(opt) => <TabsTrigger value={opt()}>{t(`language.option.${opt()}`)}</TabsTrigger>}
            </Each>
          </TabsList>
        </Tabs>
      </SettingRow>
      <If when={failure()}>
        {(shown) => (
          <Alert variant="destructive" live>
            <AlertTitle>{t(shown().title)}</AlertTitle>
            <AlertDescription>{shown().text}</AlertDescription>
          </Alert>
        )}
      </If>
    </Card>
  );
}
