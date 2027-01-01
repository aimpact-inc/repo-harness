import type { Accessor } from "nsh";
import {
  decodeQuotaReport,
  OPERATOR_QUOTA_PATH,
  type QuotaReport,
} from "@rh/core/board/seats-dispatch/quota";
import { createReportController, type ReportController } from "../settings/settings-api";

export type QuotaController = ReportController<QuotaReport>;

export function createQuotaController(
  origin: Accessor<string | null>,
  triggerKey: Accessor<string | null>,
  initialReport?: QuotaReport,
): QuotaController {
  return createReportController(OPERATOR_QUOTA_PATH, decodeQuotaReport, origin, triggerKey, initialReport);
}
