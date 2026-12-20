import "../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { ConversationView } from "../features/conversation/ConversationView";
import type { Composer } from "../features/conversation/conversation-state";
import { setOperatorLocale } from "../i18n";
import { Button } from "../ui";
import { CONVERSATION, EMPTY_CONVERSATION, REBOUND_CONVERSATION } from "./conversation.fixture";

const SCENES = {
  ready: { conversation: CONVERSATION, stale: false },
  stale: { conversation: CONVERSATION, stale: true },
  reading: { conversation: null, stale: false },
  empty: { conversation: EMPTY_CONVERSATION, stale: false },
  // The draft keeps the binding of the earlier orchestrator session.
  moved: { conversation: REBOUND_CONVERSATION, stale: false },
} as const;
type Scene = keyof typeof SCENES;
const SCENE_NAMES = Object.keys(SCENES) as Scene[];

const EMPTY_DRAFT: Composer = { binding: null, text: "", send: { state: "idle" } };
const MOVED_DRAFT: Composer = {
  binding: CONVERSATION.orchestrator!.binding,
  text: "窄窗口请先看会话列表。",
  send: { state: "idle" },
};

function ConversationTestRoot() {
  const scene = signal<Scene>("ready");
  const workerId = signal<string | null>(null);
  const composer = signal<Composer>(EMPTY_DRAFT);
  const draftMoved = signal(false);
  // Every callback lands here. Nothing leaves this window.
  const calls = signal<readonly string[]>([]);
  const record = (call: string) => calls.set([...calls(), call]);

  const show = (next: Scene) => {
    scene.set(next);
    workerId.set(null);
    composer.set(next === "moved" ? MOVED_DRAFT : EMPTY_DRAFT);
    draftMoved.set(next === "moved");
    calls.set([]);
  };
  const conversation = () => SCENES[scene()].conversation;
  const binding = () => conversation()?.orchestrator?.binding ?? null;

  return (
    <View testID="conversation-entry" class="flex-1 bg-background">
      <View class="flex-row flex-wrap items-center gap-2 p-2 border-b border-hairline">
        {SCENE_NAMES.map((name) => (
          <Button
            testID={`conversation-scene-${name}`}
            variant="outline"
            size="sm"
            selected={scene() === name}
            onPress={() => show(name)}
          >
            {name}
          </Button>
        ))}
        <Button testID="conversation-locale-zh" variant="outline" size="sm" onPress={() => setOperatorLocale("zh")}>
          zh
        </Button>
        <Text testID="probe-calls">{`calls:${calls().join(",") || "none"}`}</Text>
      </View>
      <View class="flex-1">
        <ConversationView
          conversation={conversation()}
          problem={null}
          stale={SCENES[scene()].stale}
          workerId={workerId()}
          composer={composer()}
          draftMoved={draftMoved()}
          canSend={binding() !== null && !draftMoved() && composer().text.trim() !== ""}
          focus={{ state: "idle" }}
          canFocus={binding() !== null}
          onPickWorker={(threadId) => workerId.set(threadId)}
          onReconnect={() => record("reconnect")}
          onDraft={(text) =>
            composer.set({ binding: composer().binding ?? binding(), text, send: { state: "idle" } })
          }
          onAdoptDraft={() => {
            composer.set({ ...composer(), binding: binding() });
            draftMoved.set(false);
            record("adopt");
          }}
          onClearDraft={() => {
            composer.set(EMPTY_DRAFT);
            draftMoved.set(false);
            record("clear");
          }}
          onSend={() => {
            composer.set({ ...EMPTY_DRAFT, send: { state: "done" } });
            record("send");
          }}
          onOpenPane={() => record("open-pane")}
          onOpenPages={() => record("open-pages")}
        />
      </View>
    </View>
  );
}

mount(() => (
  <Window id="main" title="Conversation Test" titleBar={{ style: "hidden" }}>
    <ConversationTestRoot />
  </Window>
));
