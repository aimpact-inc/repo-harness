import { effect, Scroll, signal, Text, View } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { getJson } from "../../api/client";
import { postDecodedWrite, type OperatorApiErrorV1, type OperatorWriteAnswer, type OperatorWriteFailure } from "../../api/write-result";
import {
  ADVISOR_TEXT_MAX_CHARS,
  decodeAdvisorSeatSend,
  decodeAdvisorSeatTranscript,
  type AdvisorSeatMessageRequestV1,
  type AdvisorSeatRequestV1,
  type AdvisorSeatSendV1,
  type AdvisorSeatTranscriptV1,
} from "@rh/core/board/seats-dispatch/advisor-seat";
import { advisorTurnState } from "@rh/core/board/seats-dispatch/advisor-turn-state";
import { t, type OperatorMessageKey } from "../../i18n";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Spinner,
  type BadgeVariant,
} from "../../ui";
import { PixelSceneCanvas } from "./PixelSceneCanvas";
import { agentPortrait, stageOutfit } from "./office-scene";
import { sceneAgent } from "./office-sprites";

const MESSAGES_PATH = "/api/v1/seats/advisor/messages";
const TRANSCRIPT_PATH = "/api/v1/seats/advisor/transcript";

export type AdvisorTranscriptRead =
  | { readonly state: "ok"; readonly transcript: AdvisorSeatTranscriptV1 }
  | { readonly state: "refused"; readonly error: OperatorApiErrorV1 }
  | { readonly state: "unreachable" }
  | { readonly state: "unreadable" };

export type AdvisorTranscriptReader = (
  subject: AdvisorSeatRequestV1,
  signalAbort?: AbortSignal,
) => Promise<AdvisorTranscriptRead>;

export type AdvisorMessagePost = AdvisorSeatMessageRequestV1 & { readonly request_id: string };
export type AdvisorMessageWrite = OperatorWriteAnswer<AdvisorSeatSendV1>;
export type AdvisorMessageWriter = (body: AdvisorMessagePost) => Promise<AdvisorMessageWrite>;

export async function fetchAdvisorTranscript(
  origin: string | null,
  subject: AdvisorSeatRequestV1,
  signalAbort?: AbortSignal,
): Promise<AdvisorTranscriptRead> {
  if (!origin) return { state: "unreachable" };
  const query = new URLSearchParams({
    repository_id: subject.repository_id,
    parent: String(subject.parent),
  }).toString();
  const res = await getJson<unknown>(origin, `${TRANSCRIPT_PATH}?${query}`, undefined, signalAbort);
  if (!res.ok) {
    if (res.status === 0 || res.code === "network_error") return { state: "unreachable" };
    return {
      state: "refused",
      error: { code: res.code, message: res.message, next_action: res.nextAction ?? "" },
    };
  }
  try {
    return { state: "ok", transcript: decodeAdvisorSeatTranscript(res.data) };
  } catch {
    return { state: "unreadable" };
  }
}

export const postAdvisorMessage: AdvisorMessageWriter = (body) =>
  postDecodedWrite(
    MESSAGES_PATH,
    body as unknown as Record<string, unknown>,
    decodeAdvisorSeatSend,
    body.request_id,
  );

const TEXT_REFUSALS: readonly string[] = ["text_invalid", "invalid_body", "body_too_large"];
const CODE_NOTICES: readonly string[] = [
  "repository_read_only",
  "repository_not_found",
  "registry_unavailable",
  "github_unavailable",
  "hc_unavailable",
  "advisor_seat_absent",
  "advisor_seat_ambiguous",
  "advisor_busy",
  "advisor_read_failed",
  "advisor_timeout",
  "advisor_unavailable",
  "advisor_invalid",
];

function refusalText(error: OperatorApiErrorV1): string {
  if (TEXT_REFUSALS.includes(error.code)) {
    return t("board.office.advisor.notice.text_invalid", { max: ADVISOR_TEXT_MAX_CHARS });
  }
  if (CODE_NOTICES.includes(error.code)) {
    return t(`board.office.advisor.notice.${error.code}` as OperatorMessageKey);
  }
  return `${error.message} ${error.next_action}`.trim();
}

function sendNoticeText(
  failure: Exclude<OperatorWriteFailure, { readonly state: "reload_required" }>,
): string {
  if (failure.state !== "refused") {
    return t(`board.office.advisor.notice.${failure.state}` as OperatorMessageKey);
  }
  if (failure.error.code === "reconcile_required") {
    return t("board.office.advisor.notice.reconcile_required");
  }
  return `${refusalText(failure.error)} ${t("board.office.advisor.notice.notSent")}`;
}

const TURN_BADGE: Readonly<Record<ReturnType<typeof advisorTurnState>, BadgeVariant>> = {
  over: "success",
  running: "info",
  unknown: "outline",
};

export interface OfficeAdvisorDialogProps {
  readonly open: boolean;
  readonly origin: string | null;
  readonly repositoryId: string;
  readonly parent: number;
  readonly agentRaw: string | null;
  readonly agentLabel: string;
  readonly initialDraft?: string;
  readonly initialTranscript?: AdvisorTranscriptRead;
  readonly read?: AdvisorTranscriptReader;
  readonly write?: AdvisorMessageWriter;
  readonly onClose: () => void;
}

export function OfficeAdvisorDialog(props: OfficeAdvisorDialogProps) {
  const transcript = signal<AdvisorTranscriptRead | null>(props.initialTranscript ?? null);
  const draft = signal(props.initialDraft ?? "");
  const sending = signal(false);
  const sent = signal<AdvisorSeatSendV1 | null>(null);
  const failure = signal<OperatorWriteFailure | null>(null);
  let activeCtrl: AbortController | null = null;
  let inFlight = false;

  const reader = (): AdvisorTranscriptReader =>
    props.read ?? ((subj, sig) => fetchAdvisorTranscript(props.origin, subj, sig));
  const writer = (): AdvisorMessageWriter => props.write ?? postAdvisorMessage;

  const refresh = () => {
    if (props.initialTranscript && !props.read) {
      transcript.set(props.initialTranscript);
      return;
    }
    activeCtrl?.abort();
    const ctrl = new AbortController();
    activeCtrl = ctrl;
    transcript.set(null);
    void reader()({ repository_id: props.repositoryId, parent: props.parent }, ctrl.signal).then(
      (answer) => {
        if (!ctrl.signal.aborted) transcript.set(answer);
      },
      () => {
        if (!ctrl.signal.aborted) transcript.set({ state: "unreachable" });
      },
    );
  };

  effect(() => {
    if (!props.open) return;
    refresh();
    return () => activeCtrl?.abort();
  });

  const handleClose = () => {
    if (!inFlight) props.onClose();
  };

  const trimmed = () => draft().trim();
  const locked = () => sending() || transcript() === null || trimmed() === "";

  const submit = () => {
    const text = trimmed();
    if (sending() || transcript() === null || text === "" || inFlight) return;
    inFlight = true;
    sending.set(true);
    transcript.set(null);
    sent.set(null);
    failure.set(null);
    void writer()({
      request_id: OperatorHost.randomUuid(),
      repository_id: props.repositoryId,
      parent: props.parent,
      text,
    }).then((answer) => {
      inFlight = false;
      sending.set(false);
      if (answer.state === "ok") {
        draft.set("");
        sent.set(answer.value);
      } else {
        failure.set(answer);
      }
      refresh();
    });
  };

  const seat = () => {
    const tr = transcript();
    return tr?.state === "ok" ? tr.transcript : null;
  };
  const turn = () => {
    const s = seat();
    return s === null ? null : advisorTurnState(s.status);
  };

  return (
    <Dialog
      testID="advisor-dialog"
      open={props.open}
      dismissible={!sending()}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
      class="max-w-2xl"
    >
      <DialogHeader class="flex-row items-center gap-3">
        <PixelSceneCanvas
          width={26}
          height={26}
          displayWidth={44}
          displayHeight={44}
          paths={() => agentPortrait(sceneAgent(props.agentRaw), stageOutfit("advisor"), 1)}
        />
        <View class="min-w-0 flex-1 gap-0.5">
          <DialogTitle>{t("board.office.lead.advisor")}</DialogTitle>
          <Text class="font-mono text-xs text-muted-foreground">
            {seat() === null
              ? props.agentLabel
              : t("board.office.advisor.seat", {
                  terminal: seat()!.terminal,
                  agent: props.agentLabel,
                  status: seat()!.status ?? t("board.office.panel.none"),
                  turn: seat()!.turn,
                })}
          </Text>
        </View>
        <If when={turn()}>
          {(st) => (
            <Badge variant={TURN_BADGE[st()]}>
              {t(`board.office.advisor.turn.${st()}` as OperatorMessageKey)}
            </Badge>
          )}
        </If>
      </DialogHeader>

      <Card variant="muted" size="xs" class="min-h-48 max-h-96 p-0">
        <Scroll class="flex-1" contentClass="gap-3 p-4">
          <If
            when={transcript()}
            else={
              <Spinner
                label={t(sending() ? "board.office.advisor.sending" : "board.office.advisor.loading")}
              />
            }
          >
            {(tr) => (
              <If
                when={tr().state === "ok"}
                else={
                  <Text class="text-sm text-foreground">
                    {tr().state === "refused"
                      ? refusalText(
                          (tr() as Extract<AdvisorTranscriptRead, { state: "refused" }>).error,
                        )
                      : t(`board.office.advisor.read.${tr().state}` as OperatorMessageKey)}
                  </Text>
                }
              >
                {() => {
                  const ok = () =>
                    (tr() as Extract<AdvisorTranscriptRead, { state: "ok" }>).transcript;
                  return (
                    <View class="gap-2.5">
                      <If when={!ok().complete}>
                        <Alert variant="warning">
                          <AlertTitle>
                            {ok().why === null
                              ? t("board.office.advisor.incomplete")
                              : `${t("board.office.advisor.incomplete")} ${ok().why}`}
                          </AlertTitle>
                        </Alert>
                      </If>
                      <If
                        when={ok().lines.length > 0}
                        else={
                          <Text class="text-sm text-muted-foreground">
                            {t("board.office.advisor.empty")}
                          </Text>
                        }
                      >
                        <Text class="font-mono text-sm text-foreground">{ok().lines.join("\n")}</Text>
                      </If>
                    </View>
                  );
                }}
              </If>
            )}
          </If>
        </Scroll>
      </Card>

      <If when={sent()}>
        {(s) => (
          <Alert variant="success" live>
            <AlertTitle>{t("board.office.advisor.sent", { terminal: s().terminal, turn: s().turn })}</AlertTitle>
          </Alert>
        )}
      </If>

      <If when={failure()}>
        {(fail) => (
          <If
            when={fail().state === "reload_required"}
            else={
              <Alert variant="destructive" live>
                <AlertTitle>
                  {sendNoticeText(fail() as Exclude<OperatorWriteFailure, { state: "reload_required" }>)}
                </AlertTitle>
              </Alert>
            }
          >
            <Alert variant="warning" live>
              <AlertTitle>{t("write.reload.title")}</AlertTitle>
              <AlertDescription>{t("write.reload.body")}</AlertDescription>
            </Alert>
          </If>
        )}
      </If>

      <DialogFooter>
        <Input
          testID="advisor-dialog-input"
          value={draft()}
          placeholder={t("board.office.advisor.field")}
          accessibilityLabel={t("board.office.advisor.field")}
          disabled={sending()}
          onChange={(e) => draft.set(e.value)}
          onSubmit={submit}
          class="flex-1"
        />
        <Button testID="advisor-dialog-send" size="sm" disabled={locked()} onPress={submit}>
          {t(sending() ? "board.office.advisor.sending" : "board.office.advisor.send")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
