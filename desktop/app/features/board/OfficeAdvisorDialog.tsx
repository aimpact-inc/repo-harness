import { effect, Scroll, signal, Text, token, View } from "nsh";
import { Button, Dialog } from "nsh/base";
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
} from "../../contracts/src/core/board/advisor-seat";
import { advisorTurnState } from "../../contracts/src/core/board/advisor-turn-state";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  Icon,
  RhBadge,
  RhButton,
  RhCard,
  RhErrorBanner,
  RhInput,
  RhSpinner,
  type SemanticTone,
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

const TURN_TONE: Readonly<Record<ReturnType<typeof advisorTurnState>, SemanticTone>> = {
  over: "ok",
  running: "info",
  unknown: "unknown",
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
      open={props.open}
      onOpenChange={(e) => {
        if (!e.open) handleClose();
      }}
      accessibilityLabel={t("board.office.lead.advisor")}
      animation="fade"
      backdropClass="bg-contrast/45 items-center justify-center p-4"
      class="w-full max-w-2xl rounded-xl border border-border bg-card shadow-lg flex-col overflow-hidden"
    >
      <View testID="advisor-dialog" class="flex-col max-h-full" style={{ maxHeight: 620 }}>
        <View class="px-5 py-4 border-b border-border flex-row items-center gap-3">
          <PixelSceneCanvas
            width={26}
            height={26}
            displayWidth={44}
            displayHeight={44}
            paths={() => agentPortrait(sceneAgent(props.agentRaw), stageOutfit("advisor"), 1)}
          />
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-[18px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
              {t("board.office.lead.advisor")}
            </Text>
            <Text class="text-[12px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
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
              <RhBadge
                tone={TURN_TONE[st()]}
                label={t(`board.office.advisor.turn.${st()}` as OperatorMessageKey)}
              />
            )}
          </If>
          <Button
            testID="advisor-dialog-close"
            accessibilityLabel={t("board.office.advisor.close")}
            disabled={sending()}
            onPress={handleClose}
            class="w-7 h-7 rounded-sm items-center justify-center hover:bg-fill-hover"
          >
            <Icon name="x" size={15} color={token("muted-foreground")} />
          </Button>
        </View>

        <Scroll class="flex-1 bg-recessed" contentClass="p-4 gap-3 min-h-[200px]">
          <If
            when={transcript()}
            else={
              <View class="flex-row items-center gap-2 py-4">
                <RhSpinner />
                <Text class="text-[14px] text-muted-foreground">
                  {t(sending() ? "board.office.advisor.sending" : "board.office.advisor.loading")}
                </Text>
              </View>
            }
          >
            {(tr) => (
              <If
                when={tr().state === "ok"}
                else={
                  <RhCard class="p-3.5 bg-card">
                    <Text class="text-[14px] text-foreground">
                      {tr().state === "refused"
                        ? refusalText(
                            (tr() as Extract<AdvisorTranscriptRead, { state: "refused" }>).error,
                          )
                        : t(`board.office.advisor.read.${tr().state}` as OperatorMessageKey)}
                    </Text>
                  </RhCard>
                }
              >
                {() => {
                  const ok = () =>
                    (tr() as Extract<AdvisorTranscriptRead, { state: "ok" }>).transcript;
                  return (
                    <View class="gap-2.5">
                      <If when={!ok().complete}>
                        <RhErrorBanner
                          tone="warning"
                          title={
                            ok().why === null
                              ? t("board.office.advisor.incomplete")
                              : `${t("board.office.advisor.incomplete")} ${ok().why}`
                          }
                        />
                      </If>
                      <If
                        when={ok().lines.length > 0}
                        else={
                          <Text class="text-[14px] text-muted-foreground">
                            {t("board.office.advisor.empty")}
                          </Text>
                        }
                      >
                        <Text
                          class="text-[13px] text-foreground"
                          style={{ fontFamily: FONT_MONO }}
                        >
                          {ok().lines.join("\n")}
                        </Text>
                      </If>
                    </View>
                  );
                }}
              </If>
            )}
          </If>
        </Scroll>

        <If when={sent()}>
          {(s) => (
            <View class="px-5 py-2 border-t border-hairline bg-success-tint">
              <Text class="text-[13px] text-success-text">
                {t("board.office.advisor.sent", { terminal: s().terminal, turn: s().turn })}
              </Text>
            </View>
          )}
        </If>

        <If when={failure()}>
          {(fail) => (
            <View class="px-5 py-2 border-t border-hairline">
              <If
                when={fail().state === "reload_required"}
                else={
                  <RhErrorBanner
                    tone="danger"
                    title={sendNoticeText(
                      fail() as Exclude<OperatorWriteFailure, { state: "reload_required" }>,
                    )}
                  />
                }
              >
                <RhErrorBanner
                  tone="warning"
                  title={t("write.reload.title")}
                  detail={t("write.reload.body")}
                />
              </If>
            </View>
          )}
        </If>

        <View class="px-5 py-3.5 border-t border-border bg-card flex-row items-center gap-2.5">
          <RhInput
            testID="advisor-dialog-input"
            value={draft()}
            placeholder={t("board.office.advisor.field")}
            accessibilityLabel={t("board.office.advisor.field")}
            disabled={sending()}
            onChangeText={(txt) => draft.set(txt)}
            onSubmitEditing={submit}
            class="flex-1"
          />
          <RhButton
            testID="advisor-dialog-send"
            size="sm"
            variant="primary"
            disabled={locked()}
            label={t(sending() ? "board.office.advisor.sending" : "board.office.advisor.send")}
            onPress={submit}
          />
        </View>
      </View>
    </Dialog>
  );
}
