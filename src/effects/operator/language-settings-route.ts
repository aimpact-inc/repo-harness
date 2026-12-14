import { isPolicyObject, POLICY_PATH } from '../../core/workflow/policy-schema';
import { PolicyFileError, readEditablePolicy, updatePolicy } from '../state/policy-update';
import type { JsonValue } from '../../core/evidence/types';
import { requireDocumentationLanguage } from '../adoption/standard-plan';
import { readRepoHarnessRegistryStrictSnapshot, RepoHarnessRegistryStrictError } from '../repo-registry';
import type { OperatorWriteRoute } from './write-channel';
import { OperatorWriteRefusal } from './write-run';

export const OPERATOR_REPORT_LANGUAGE_PATH = '/api/v1/settings/report-language';
export const OPERATOR_REPORT_LANGUAGE_ROUTE = /^\/api\/v1\/settings\/report-language$/u;
export const OPERATOR_DOCUMENTATION_LANGUAGE_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/documentation-language$/u;
export type OperatorReportingPreset = 'follow' | 'zh-CN' | 'en';

/** CLI composition owns installer dependencies; the HTTP effect owns transport. */
export interface OperatorLanguageSettingsAdapter {
  readReportingLanguage(): JsonValue;
  parseReportingPreset(value: string): OperatorReportingPreset;
  setReportingLanguage(preset: OperatorReportingPreset): {
    readonly status: 'ok' | 'skipped' | 'failed'; readonly detail: string; readonly changed_hosts: readonly string[];
    readonly edited?: true;
  };
}

export function requireLanguageSettings(adapter?: OperatorLanguageSettingsAdapter): OperatorLanguageSettingsAdapter {
  if (!adapter) throw new OperatorWriteRefusal(503, 'language_settings_unavailable', 'Language settings are not configured.', 'Start the console with rh operator serve.');
  return adapter;
}

export function reportingLanguageWriteRoute(adapter?: OperatorLanguageSettingsAdapter): OperatorWriteRoute {
  return {
    id: 'settings_report_language_write', path: OPERATOR_REPORT_LANGUAGE_ROUTE,
    decode(fields) {
      if (Object.keys(fields).length !== 1 || typeof fields.preset !== 'string') throw new Error('Expected only preset.');
      // Adapter availability is checked in execute, so it cannot become invalid_body.
      const preset = adapter?.parseReportingPreset(fields.preset);
      return {
        operation: 'settings_report_language', target: 'report_language', input: { preset: fields.preset },
        execute: async () => {
          const result = requireLanguageSettings(adapter).setReportingLanguage(preset!);
          if (result.status === 'skipped' && result.edited) throw new OperatorWriteRefusal(409, 'report_language_edited', result.detail,
            'First move your own rules outside the markers in the named rules file. Then delete the block with both marker lines. Then save the reporting language again, and the console writes a fresh block.');
          if (result.status === 'skipped') throw new OperatorWriteRefusal(409, 'report_language_refused', result.detail,
            'Repair the reported rules file or path, then save the reporting language again.');
          // Apply can fail after one host changed. The write run must mark this
          // outcome uncertain, rather than record a no-write refusal.
          if (result.status === 'failed') throw new Error(result.detail);
          return { status: 200, body: { changed_hosts: [...result.changed_hosts] } };
        },
      };
    },
  };
}

function registeredRepositoryPath(repositoryId: string, env: NodeJS.ProcessEnv | undefined): string {
  let repos;
  try { repos = readRepoHarnessRegistryStrictSnapshot({ env }).repos; }
  catch (error) {
    if (!(error instanceof RepoHarnessRegistryStrictError)) throw error;
    throw new OperatorWriteRefusal(503, 'registry_unavailable', error.message, 'Repair the repository registry, then reload.');
  }
  const repo = repos.find(entry => entry.id === repositoryId);
  if (!repo) throw new OperatorWriteRefusal(404, 'repository_not_found', 'The repository is not registered.', 'Register the repository, then reload.');
  return repo.path;
}

/** A policy refusal of the shared reader and writer as an Operator refusal. */
function withPolicyRefusals<T>(action: () => T): T {
  try { return action(); }
  catch (error) {
    if (!(error instanceof PolicyFileError)) throw error;
    throw new OperatorWriteRefusal(409, error.code, error.message, error.nextAction);
  }
}

function documentationSection(policy: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const documentation = policy.documentation ?? {};
  if (policy.documentation === null || !isPolicyObject(documentation)) {
    throw new PolicyFileError('policy_invalid', 'documentation must be an object.', `Fix ${POLICY_PATH}, then retry.`);
  }
  return documentation;
}

export function readDocumentationLanguage(repositoryId: string, env?: NodeJS.ProcessEnv) {
  const repoPath = registeredRepositoryPath(repositoryId, env);
  const documentation = withPolicyRefusals(() => documentationSection(readEditablePolicy(repoPath).policy));
  if (!Object.hasOwn(documentation, 'language')) return { language: null };
  try { return { language: requireDocumentationLanguage(documentation.language) }; }
  catch (error) {
    throw new OperatorWriteRefusal(409, 'policy_invalid', (error as Error).message, 'Fix documentation.language in .ai/harness/policy.json, then reload.');
  }
}

export function documentationLanguageWriteRoute(env?: NodeJS.ProcessEnv): OperatorWriteRoute {
  return {
    id: 'repository_documentation_language_write', path: OPERATOR_DOCUMENTATION_LANGUAGE_ROUTE,
    decode(fields, params) {
      if (Object.keys(fields).length !== 1 || !Object.hasOwn(fields, 'language')) throw new Error('Expected only language.');
      const language = requireDocumentationLanguage(fields.language);
      const repositoryId = params[0]!;
      return {
        operation: 'repository_documentation_language', target: `documentation_language:${repositoryId}`, input: { language },
        execute: async () => {
          const repoPath = registeredRepositoryPath(repositoryId, env);
          withPolicyRefusals(() => updatePolicy(repoPath, (policy) => ({ ...policy, documentation: { ...documentationSection(policy), language } }), env));
          return { status: 200, body: { language } };
        },
      };
    },
  };
}
