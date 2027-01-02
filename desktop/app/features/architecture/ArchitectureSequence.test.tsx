import { describe, expect, test } from "nsh/test";
import type { ArchitectureMapFlowV1 } from "@rh/core/operator/architecture-map";
import { layoutSequence, type SequenceLayout } from "./architecture-sequence-layout";
import { sceneSvg, textWidth, type SceneBox } from "./architecture-scene";
import { evidence, parentBoard } from "../../test-entries/parent-board-flow.fixture";

type Flow = Extract<ArchitectureMapFlowV1, { applicability: "required" }>;
const layout = (flow: Flow) => layoutSequence(flow, () => ({ kind: "process", process: "cli" }),
  { tone: () => null, status: () => null }, { process: () => "RH", participant: p => p.id });
const inside = (parent: SceneBox, child: Pick<SceneBox, "x" | "y" | "width" | "height">) =>
  child.x >= parent.x && child.y >= parent.y && child.x + child.width <= parent.x + parent.width && child.y + child.height <= parent.y + parent.height;

function branchGeometry(result: SequenceLayout, flow: Flow) {
  const { scene } = result;
  const frame = scene.boxes.find(box => box.id === "alternatives")!;
  expect(frame).toBeDefined();
  expect(frame.kind).toBe("sequence-frame");
  expect(frame.x).toBeGreaterThanOrEqual(0);
  expect(frame.y).toBeGreaterThanOrEqual(0);
  expect(frame.width).toBeGreaterThan(0);
  expect(frame.height).toBeGreaterThan(0);
  const bands = flow.outcomes.map(outcome => scene.boxes.find(box => box.id === `fragment:${outcome.id}`)!);
  expect(frame.y).toBe(bands[0]!.y);
  for (const [index, outcome] of flow.outcomes.entries()) {
    const band = bands[index]!;
    const note = scene.boxes.find(box => box.id === `terminal:${outcome.id}`)!;
    const bottom = bands[index + 1]?.y ?? frame.y + frame.height;
    expect(band.parent).toBe(frame.id);
    expect(note.parent).toBe(frame.id);
    expect(band.x).toBe(frame.x);
    expect(band.width).toBe(frame.width);
    expect(inside(frame, band)).toBe(true);
    expect(inside(frame, note)).toBe(true);
    expect(note.y + note.height).toBeLessThan(bottom);
    expect(note.y).toBeGreaterThanOrEqual(band.y + band.height);
    expect(result.lines(note).join(" ")).toBe(outcome.terminal.label);
    for (const line of result.lines(note)) expect(textWidth(line, "title") + 24).toBeLessThanOrEqual(note.width);
    for (const step of outcome.steps) {
      const route = scene.routes.find(route => route.id === `message:${outcome.id}:${step.id}`)!;
      const label = scene.labels.find(label => label.route === route.id)!;
      // All message and note content lies within this branch's bounds, not just the combined frame.
      expect(inside(frame, label)).toBe(true);
      expect(label.y).toBeGreaterThanOrEqual(band.y + band.height);
      expect(route.points.every(point => point.x >= frame.x && point.x <= frame.x + frame.width && point.y >= band.y + band.height && point.y < note.y)).toBe(true);
      expect(route.source).toBe(`lifeline:${step.from}`);
      expect(route.target).toBe(`lifeline:${step.to}`);
      expect(route.arrows).toEqual({ start: false, end: true });
    }
  }
  expect(scene.extent.width).toBeGreaterThan(frame.x + frame.width);
  expect(scene.extent.height).toBeGreaterThan(frame.y + frame.height);
  const svg = sceneSvg(scene, result.lines);
  expect(svg).toContain(`class="sequence-frame" x="${frame.x}" y="${frame.y}" width="${frame.width}" height="${frame.height}"`);
  expect(svg).toContain(".sequence-frame{fill:none;");
  for (const note of scene.boxes.filter(box => box.kind.startsWith("sequence-terminal "))) {
    for (const line of result.lines(note)) expect(svg).toContain(`>${line}</text>`);
  }
  expect((svg.match(/marker-end="url\(#arrow\)"/g) ?? []).length).toBe(scene.routes.length);
}

describe("Sequence alternative frame", () => {
  test("the actual parent-board flow groups alt and else and wraps return notes inside", () => {
    const result = layout(parentBoard);
    branchGeometry(result, parentBoard);
    expect(result.lines(result.scene.boxes.find(box => box.id === "terminal:success")!).length).toBeGreaterThan(1);
    expect(result.scene.routes.filter(route => route.source === "lifeline:board" && route.target === "lifeline:command").length).toBe(3);
  });

  test("reverse and rightmost self messages, long notes and step-less error branches stay inside", () => {
    const flow: Flow = { ...parentBoard, outcomes: [
      { ...parentBoard.outcomes[0]!, label: "A long condition for the alternate path that needs several readable lines rather than expanding the frame without a limit", steps: [
        { id: "reverse", from: "command", to: "board", label: "Read the observed result", evidence: evidence("reverse") },
        { id: "self", from: "command", to: "command", label: "Validate the typed result through an unusually long self-message at the last lifeline", evidence: evidence("self") },
      ], terminal: { participant: "command", label: "A return note with many words that is intentionally long enough to wrap into several lines even in a narrow diagram instead of reporting false geometry outside the branch" } },
      { ...parentBoard.outcomes[1]!, steps: [] },
    ] };
    branchGeometry(layout(flow), flow);
  });
});
