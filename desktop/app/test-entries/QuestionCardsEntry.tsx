import "../theme/fonts";
import { cleanup, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { BoardPage } from "../features/board/BoardPage";
import { createQuestionFeed, type QuestionFeedSnapshot } from "../features/questions/question-feed";
import { fetchQuestions } from "../features/questions/questions-api";

const repositoryId = "repo_0123456789abcdef";

mount(() => {
  const scope={origin:"http://127.0.0.1:1",registered:[repositoryId]};
  const snapshot=signal<QuestionFeedSnapshot>({scope:null,rows:new Map()});
  const feed=createQuestionFeed({read:fetchQuestions,publish:value=>snapshot.set(value)});
  feed.update(scope,[{id:repositoryId,interval:3000}]);
  cleanup(()=>feed.dispose());
  return (
  <Window id="main" title="Question cards">
    <BoardPage
      locationItem={null}
      repositories={[{ repository_id: repositoryId, display_name: "repo-harness", access_mode: "read_write" }]}
      selectedRepoId={repositoryId}
      origin="http://127.0.0.1:1"
      refreshTick={0}
      questions={{scope:()=>scope,rows:()=>snapshot().rows,reload:feed.reload}}
      onOpen={() => {}}
      initialParents={{ state: "unavailable", reason: "parents_hc_failed" }}
      initialSeats={{ state: "unavailable", reason: "parents_hc_failed" }}
    />
  </Window>
  );
});
