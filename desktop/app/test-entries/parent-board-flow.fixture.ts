import type { ArchitectureMapFlowV1 } from "@rh/core/operator/architecture-map";

type Flow = Extract<ArchitectureMapFlowV1, { applicability: "required" }>;
export const evidence = (sink: string) => ({ entrypoint: "entrypoint.board.command", source_symbol: "buildBoardCommand", sink });
// The public projection of .archcontext/model/flows/flow.board.attention.yaml
// at the reported failure: preserve its actual directions, labels and outcome notes.
export const parentBoard: Flow = {
  id: "flow.board.attention", capability: "capability.organization.board", name: "Read a parent board", applicability: "required",
  participants: [{ id: "board", node: "capability.organization.board" }, { id: "command", node: "component.board.cli" }],
  steps: [{ id: "collect", from: "board", to: "command", label: "Read the parent issue, its linked pull requests, the daily run and the seat terminals", evidence: evidence("sink.board.collect") }],
  outcomes: [
    { id: "success", kind: "success", label: "Print the board JSON or formatted text",
      steps: [{ id: "evaluate", from: "board", to: "command", label: "Render the board read for terminal output", evidence: evidence("sink.board.render") }],
      terminal: { participant: "board", label: "Return the observed board and write nothing" } },
    { id: "unavailable", kind: "error", label: "A provider read fails or returns more pages than one read holds",
      steps: [{ id: "refuse", from: "board", to: "command", label: "Refuse the incomplete or invalid read with a typed error", evidence: evidence("sink.board.collect") }],
      terminal: { participant: "board", label: "Report the error and print no partial board" } },
  ],
};
