import "../theme/fonts";
import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { BoardPage } from "../features/board/BoardPage";

const repositoryId = "repo_0123456789abcdef";

mount(() => (
  <Window id="main" title="Question cards">
    <BoardPage
      locationItem={null}
      repositories={[{ repository_id: repositoryId, display_name: "repo-harness", access_mode: "read_write" }]}
      selectedRepoId={repositoryId}
      devActivity={null}
      devActivityError={null}
      repositoriesError={null}
      origin="http://127.0.0.1:1"
      refreshTick={0}
      onOpen={() => {}}
      initialParents={{ state: "unavailable", reason: "parents_hc_failed" }}
      initialSeats={{ state: "unavailable", reason: "parents_hc_failed" }}
    />
  </Window>
));
