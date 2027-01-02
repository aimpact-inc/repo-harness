import type { LogicalModelId } from "@rh/core/board/model-catalog";
import { splitAgyModel } from "@rh/core/board/seat-model-ids";
import { isCurrentRoleSeatId, type CurrentSeatId, type SeatConfigV1 } from "@rh/core/board/seats-settings";
import { catalogLine } from "@rh/core/board/worker-seat-id";
import { t } from "../../i18n";

/** Model names are the same in each language. */
const MODEL_NAMES: Readonly<Record<LogicalModelId, string>> = {
  opus: "Opus",
  "agy-opus": "Opus",
  sonnet: "Sonnet",
  fable: "Fable",
  haiku: "Haiku",
  carbon: "Gemini Carbon",
  neon: "Gemini Neon",
  helium: "Gemini Helium",
  astra: "GPT Astra",
  "glm-5.3-flash": "GLM 5.3 Flash",
  "glm-5.4": "GLM 5.4",
  "deepseek-v4.1-flash": "DeepSeek V4.1 Flash",
};

export type Route = Pick<SeatConfigV1, "runtime" | "model" | "effort">;

export interface RouteWords {
  /** The name of the model. A model outside the catalog keeps its id. */
  readonly model: string;
  /** Null when the runtime selects the effort. */
  readonly effort: string | null;
  readonly runtime: string;
}

export function routeWords(route: Route): RouteWords {
  const line = route.model === null ? null : catalogLine(route.runtime, route.model);
  const inModel = line !== null && route.runtime === "agy" ? splitAgyModel(route.model!).effort : null;
  return {
    model: route.model === null ? t("seats.model.hostDefault") : line === null ? route.model : MODEL_NAMES[line.id],
    effort: route.effort ?? inModel,
    runtime: t(`seats.runtime.${route.runtime}`),
  };
}

/** The route in one line: `Opus xhigh · Claude Code`. */
export function routeLine(route: Route): string {
  const words = routeWords(route);
  return `${[words.model, words.effort].filter(Boolean).join(" ")} · ${words.runtime}`;
}


/** A role has its own name; a worker uses the canonical model route. */
export function seatName(seat: CurrentSeatId, config: SeatConfigV1 | null): string {
  return isCurrentRoleSeatId(seat) ? t(`seats.${seat}.name`) : config === null ? seat : routeLine(config);
}
