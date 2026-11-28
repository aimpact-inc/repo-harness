import { useState, type ReactNode } from 'react';
import { Banner, Button, Loader } from '@cloudflare/kumo';
import { ArrowClockwiseIcon, TerminalWindowIcon } from '@phosphor-icons/react';
import type { AntigravityAcpPermissionMode, AntigravityAcpStatusV1, AntigravityAcpToolActivityMode } from '../core/operator/antigravity-acp';
import type { useAntigravityAcp } from './antigravity-acp';
import type { OperatorTranslate } from './i18n';
import { WriteReloadBanner } from './operator-write';
import { CommandLine, ExternalLink, SectionTitle, StatusDot, type DotTone } from './ui';

type Controller = ReturnType<typeof useAntigravityAcp>;
type BlockProps = { readonly status: AntigravityAcpStatusV1; readonly controller: Controller; readonly t: OperatorTranslate };
const PERMISSION_MODES = ['yolo', 'auto_edit', 'default'] as const satisfies readonly AntigravityAcpPermissionMode[];
const TOOL_ACTIVITY_MODES = ['full', 'compact', 'off'] as const satisfies readonly AntigravityAcpToolActivityMode[];
const AUTH_TONE: Record<AntigravityAcpStatusV1['auth']['status'], DotTone> = {
  authenticated: 'ok', unauthenticated: 'warn', unknown: 'unknown',
};

function Block({ id, title, children }: { readonly id: string; readonly title: string; readonly children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-3 rounded-xl border border-kumo-line bg-kumo-base p-4 sm:p-5">
      <SectionTitle id={id}>{title}</SectionTitle>
      {children}
    </section>
  );
}

function Status({ tone, children }: { readonly tone: DotTone; readonly children: ReactNode }) {
  return <span className="inline-flex items-center gap-2 text-sm"><StatusDot tone={tone} />{children}</span>;
}

function WriteFeedback({ operation, controller, t }: {
  readonly operation: NonNullable<Controller['writeState']>['operation']; readonly controller: Controller; readonly t: OperatorTranslate;
}) {
  const answer = controller.writeState?.operation === operation ? controller.writeState.answer : null;
  if (!answer || answer.state === 'reload_required') return null;
  if (answer.state === 'refused') {
    return <Banner variant="error" title={answer.error.message} description={answer.error.next_action} />;
  }
  if (answer.state !== 'ok') return <Banner variant="error" title={t(`acp.write.${answer.state}`)} />;
  const result = answer.value;
  let message: string;
  if ('terminal' in result) message = t('acp.login.opened', { terminal: result.terminal });
  else if ('step' in result) {
    if (result.step.status === 'failed') return <Banner variant="error" title={result.step.detail} />;
    message = result.step.detail;
  } else message = t(operation === 'tool_activity' ? 'acp.toolActivity.saved' : 'acp.permission.saved');
  return <p role="status" className="text-sm text-kumo-success">{message}</p>;
}

function PluginBlock({ status, controller, t }: BlockProps) {
  const pkg = status.package;
  const pending = controller.writeState?.answer === null;
  const installing = pending && controller.writeState?.operation === 'install';
  const installReason = !status.pi.installed ? t('acp.plugin.piRequired') : pending ? t('acp.write.pending') : null;
  return (
    <Block id="acp-plugin" title={t('acp.plugin.title')}>
      <ExternalLink href={status.package_url} className="self-start font-mono text-sm [overflow-wrap:anywhere]">{t('acp.plugin.package')}</ExternalLink>
      <dl className="space-y-2 text-sm">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <dt className="text-kumo-subtle">{t('acp.plugin.pi')}</dt>
          <dd><Status tone={status.pi.installed ? 'ok' : 'warn'}>{status.pi.version ?? t(status.pi.installed ? 'acp.installed' : 'acp.missing')}</Status></dd>
        </div>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <dt className="text-kumo-subtle">{t('acp.plugin.installedVersion')}</dt>
          <dd><Status tone={pkg.pin_matches ? 'ok' : 'warn'}>{pkg.version ?? t(pkg.installed ? 'acp.unknownVersion' : 'acp.missing')}</Status></dd>
        </div>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <dt className="text-kumo-subtle">{t('acp.plugin.pinnedVersion')}</dt>
          <dd className="font-mono text-xs">{pkg.pinned_version}</dd>
        </div>
      </dl>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button type="button" size="sm" variant="primary" loading={installing}
          disabled={!status.pi.installed || pending || controller.reloadRequired}
          aria-describedby={installReason ? 'acp-install-reason' : undefined}
          onClick={() => void controller.submit({ operation: 'install' })}>
          {t(pkg.configured || pkg.installed ? 'acp.plugin.repair' : 'acp.plugin.install')}
        </Button>
        {installReason && <span id="acp-install-reason" className="text-sm text-kumo-subtle">{installReason}</span>}
      </div>
      <WriteFeedback operation="install" controller={controller} t={t} />
      <CommandLine command={status.login.commands.install} t={t} />
    </Block>
  );
}

function LoginBlock({ status, controller, t }: BlockProps) {
  const pending = controller.writeState?.answer === null;
  const commands = [...new Set([...status.login.commands.login, ...status.login.commands.setup])];
  return (
    <Block id="acp-login" title={t('acp.login.title')}>
      <Status tone={AUTH_TONE[status.auth.status]}>{t(`acp.auth.${status.auth.status}`)}</Status>
      {status.auth.detail && <p className="text-sm text-kumo-subtle">{status.auth.detail}</p>}
      {status.auth.models.length > 0 && (
        <ul aria-label={t('acp.auth.models')} className="flex flex-wrap gap-1.5">
          {status.auth.models.map(model => <li key={model} className="rounded-full bg-kumo-recessed px-2 py-0.5 font-mono text-xs [overflow-wrap:anywhere]">{model}</li>)}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="primary" icon={<TerminalWindowIcon />}
          loading={pending && controller.writeState?.operation === 'login'}
          disabled={!status.pi.installed || !status.package.installed || pending || controller.reloadRequired}
          onClick={() => void controller.submit({ operation: 'login' })}>
          {t('acp.login.trigger')}
        </Button>
        <RecheckButton controller={controller} t={t} />
      </div>
      {!status.login.herdr_available && <p className="text-sm text-kumo-subtle">{t('acp.login.herdrUnavailable')}</p>}
      <WriteFeedback operation="login" controller={controller} t={t} />
      <ol aria-label={t('acp.login.manual')} className="space-y-1">
        {commands.map(command => <li key={command}><CommandLine command={command} t={t} /></li>)}
      </ol>
    </Block>
  );
}

function PermissionBlock({ status, controller, t }: BlockProps) {
  const [draft, setDraft] = useState<AntigravityAcpPermissionMode | null>(null);
  const { configured, effective, recommended } = status.permission_mode;
  const pending = controller.writeState?.answer === null;
  const editable = !pending && !controller.reloadRequired;
  const configuredMode = PERMISSION_MODES.find(mode => mode === configured);
  const configuredLabel = configured === 'absent' || configured === 'unreadable' || configured === 'unrecognized'
    ? t(`acp.permission.configured.${configured}`) : configured;
  return (
    <Block id="acp-permission" title={t('acp.permission.title')}>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-labelledby="acp-permission" className="rounded-md border border-kumo-line bg-kumo-base px-2 py-1.5 font-mono text-sm"
          value={draft ?? configuredMode ?? ''} disabled={!editable}
          onChange={event => setDraft(PERMISSION_MODES.find(mode => mode === event.currentTarget.value) ?? null)}>
          {configuredMode === undefined && <option value="" disabled>{configuredLabel}</option>}
          {PERMISSION_MODES.map(mode => <option key={mode} value={mode}>
            {mode === recommended ? t('acp.permission.recommended', { mode }) : mode}
          </option>)}
        </select>
        <Button type="button" size="sm" variant="secondary" disabled={!editable || draft === null || draft === configured}
          loading={pending && controller.writeState?.operation === 'permissions'} onClick={async () => {
            if (draft !== null && await controller.submit({ operation: 'permissions', mode: draft })) setDraft(null);
          }}>
          {t('acp.permission.save')}
        </Button>
      </div>
      {effective !== configured && <p className="text-sm text-kumo-subtle">{t('acp.permission.effective', { mode: effective === 'unknown' ? t('acp.permission.unknown') : effective })}</p>}
      {configured !== recommended && <Banner variant="alert" title={t(configured === 'unreadable' ? 'acp.permission.unreadable' : 'acp.permission.warning')} />}
      <WriteFeedback operation="permissions" controller={controller} t={t} />
    </Block>
  );
}

function ToolActivityBlock({ status, controller, t }: BlockProps) {
  const [draft, setDraft] = useState<AntigravityAcpToolActivityMode | null>(null);
  const { configured, effective, recommended } = status.tool_activity;
  const pending = controller.writeState?.answer === null;
  const editable = !pending && !controller.reloadRequired;
  const hasConfiguredMode = configured !== 'absent' && configured !== 'unreadable' && configured !== 'unrecognized';
  const showEffective = effective !== configured || (draft !== null && effective !== draft);
  return (
    <Block id="acp-tool-activity" title={t('acp.toolActivity.title')}>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-labelledby="acp-tool-activity" className="rounded-md border border-kumo-line bg-kumo-base px-2 py-1.5 text-sm"
          value={draft ?? (hasConfiguredMode ? configured : '')} disabled={!editable}
          onChange={event => setDraft(TOOL_ACTIVITY_MODES.find(mode => mode === event.currentTarget.value) ?? null)}>
          {!hasConfiguredMode && <option value="" disabled hidden>{t(`acp.toolActivity.configured.${configured}`)}</option>}
          {TOOL_ACTIVITY_MODES.map(mode => {
            const label = t(`acp.toolActivity.mode.${mode}`);
            return <option key={mode} value={mode}>{mode === recommended ? t('acp.toolActivity.recommended', { mode: label }) : label}</option>;
          })}
        </select>
        <Button type="button" size="sm" variant="secondary" disabled={!editable || draft === null}
          loading={pending && controller.writeState?.operation === 'tool_activity'} onClick={async () => {
            if (draft !== null && await controller.submit({ operation: 'tool_activity', mode: draft })) setDraft(null);
          }}>
          {t('acp.toolActivity.save')}
        </Button>
      </div>
      {showEffective && <p className="text-sm text-kumo-subtle">{t('acp.toolActivity.effective', { mode: t(`acp.toolActivity.mode.${effective}`) })}</p>}
      {configured === 'unreadable' && <Banner variant="alert" title={t('acp.toolActivity.unreadable')} />}
      <p className="text-sm text-kumo-subtle">{t('acp.toolActivity.scope', { command: '/antigravity-acp tool-activity <mode>' })}</p>
      <WriteFeedback operation="tool_activity" controller={controller} t={t} />
    </Block>
  );
}

function RuntimeBlock({ status, t }: Pick<BlockProps, 'status' | 't'>) {
  const runtime = status.acp_runtime;
  return (
    <Block id="acp-runtime" title={t('acp.runtime.title')}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <code className="text-sm">{t('acp.runtime.binary')}</code>
        <Status tone={runtime.installed ? 'ok' : 'warn'}>{runtime.version ?? t(runtime.installed ? 'acp.unknownVersion' : 'acp.missing')}</Status>
        <span className="text-sm text-kumo-subtle">{t(`acp.runtime.source.${runtime.source}`)}</span>
      </div>
      <span className="self-start rounded-full bg-kumo-recessed px-2 py-0.5 text-xs font-medium text-kumo-default">{t('acp.runtime.quota')}</span>
    </Block>
  );
}

function RecheckButton({ controller, t }: { readonly controller: Controller; readonly t: OperatorTranslate }) {
  return <Button type="button" size="sm" variant="secondary" icon={<ArrowClockwiseIcon />} loading={controller.reading}
    disabled={controller.reading || controller.writeState?.answer === null} onClick={controller.recheck}>{t('acp.recheck')}</Button>;
}

export function AntigravityAcpPage({ controller, t }: { readonly controller: Controller; readonly t: OperatorTranslate }) {
  const { status, readError, reading, reloadRequired } = controller;
  return (
    <div className="flex min-w-0 flex-col gap-5" data-antigravity-acp-page>
      <header className="border-b border-kumo-hairline pb-4">
        <h1 className="text-xl font-semibold text-kumo-strong">{t('nav.antigravity-acp')}</h1>
      </header>
      {reloadRequired && <WriteReloadBanner t={t} />}
      {readError && <Banner variant="error" title={t(`acp.read.${readError}`)} description={status ? t('acp.read.previous') : undefined} />}
      {status ? (
        <div className="grid items-start gap-4 xl:grid-cols-2">
          <PluginBlock status={status} controller={controller} t={t} />
          <LoginBlock status={status} controller={controller} t={t} />
          <PermissionBlock status={status} controller={controller} t={t} />
          <ToolActivityBlock status={status} controller={controller} t={t} />
          <RuntimeBlock status={status} t={t} />
        </div>
      ) : reading ? (
        <p role="status" className="flex items-center gap-2 text-sm text-kumo-subtle"><Loader size={16} />{t('acp.read.loading')}</p>
      ) : <div><RecheckButton controller={controller} t={t} /></div>}
    </div>
  );
}
