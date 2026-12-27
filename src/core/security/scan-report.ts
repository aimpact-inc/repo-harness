/** The report of `rh security scan --json`. */
export type SecurityStatus = 'ok' | 'warn' | 'fail';
export type SecuritySeverity = 'warn' | 'high' | 'fail';
export type ScannedFileKind = 'claude-hooks' | 'codex-hooks' | 'antigravity-hooks' | 'vscode-tasks';

export interface SecurityFinding {
  filePath: string;
  ruleId: string;
  severity: SecuritySeverity;
  summary: string;
  recommendation: string;
  group?: string;
  command?: string;
  commandSha256?: string;
}

export type SecurityReviewedExceptionSource = 'repo-policy' | 'user-config';

export interface SecurityReviewedFinding extends SecurityFinding {
  reviewed: {
    reason: string;
    source: SecurityReviewedExceptionSource;
    reviewedAt?: string;
    reviewedBy?: string;
  };
}

export interface SecurityScannedFile {
  filePath: string;
  kind: ScannedFileKind;
  exists: boolean;
}

export interface SecurityScanReport {
  status: SecurityStatus;
  findings: SecurityFinding[];
  reviewedFindings: SecurityReviewedFinding[];
  scannedFiles: SecurityScannedFile[];
}
