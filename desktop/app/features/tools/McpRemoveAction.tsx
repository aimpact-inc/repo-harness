import { signal, Text, View } from 'nsh';
import { postWrite } from '../../api/client';
import { t } from '../../i18n';
import { Button } from '../../ui';

export type McpRemovalTarget = { readonly provider:'claude'|'codex'; readonly id:string; readonly repository_id:string|null };
export type McpRemovalResult = 'removed'|'refused'|'unknown';
export type McpRemove = (target:McpRemovalTarget) => Promise<McpRemovalResult>;

export const removeMcpDeclaration: McpRemove = async target => {
  try {
    const result = await postWrite<McpRemovalTarget & {removed:boolean}>('/api/v1/tools/mcp/remove', target);
    if (!result.ok) return result.code === 'mcp_remove_refused' ? 'refused' : 'unknown';
    const data = result.data;
    return data?.removed === true && data.provider === target.provider && data.id === target.id && data.repository_id === target.repository_id ? 'removed' : 'unknown';
  } catch { return 'unknown'; }
};

/** Only the actual selected provider and scope are passed to the authenticated native write. */
export function McpRemoveAction(props:{readonly target:McpRemovalTarget;readonly label:string;readonly remove:McpRemove}) {
  const state = signal<'idle'|'confirm'|'busy'|McpRemovalResult>('idle');
  const selected = signal<{target:McpRemovalTarget;label:string}|null>(null);
  const confirm = () => { selected.set({target:{...props.target},label:props.label}); state.set('confirm'); };
  const prefix = () => `mcp-remove-${props.target.repository_id === null ? 'global':'project'}-${props.target.provider}-${props.target.id}`;
  const apply = async () => {
    if(state() !== 'confirm') return;
    const choice = selected();
    if (!choice || choice.target.provider !== props.target.provider || choice.target.id !== props.target.id || choice.target.repository_id !== props.target.repository_id) { state.set('idle'); return; }
    state.set('busy');
    try { state.set(await props.remove(choice.target)); } catch { state.set('unknown'); }
  };
  return <View class="gap-1 items-end">
    <If when={state() === 'idle' || state() === 'refused'}>
      <Button size="sm" variant="outline" testID={prefix()} onPress={confirm}>{t('tools.mcp.remove')}</Button>
    </If>
    <If when={state() === 'confirm'}>
      <Text class="text-xs text-muted-foreground">{t('tools.mcp.confirm', {id:selected()?.target.id ?? '',scope:selected()?.label ?? ''})}</Text>
      <View class="flex-row gap-1"><Button size="sm" variant="outline" testID={`${prefix()}-cancel`} onPress={() => state.set('idle')}>{t('tools.mcp.cancel')}</Button><Button size="sm" variant="destructive" testID={`${prefix()}-confirm`} onPress={() => void apply()}>{t('tools.mcp.remove')}</Button></View>
    </If>
    <If when={state() === 'busy'}><Text class="text-xs text-muted-foreground">{t('tools.mcp.removing')}</Text></If>
    <If when={state() === 'removed'}><Text testID={`${prefix()}-removed`} class="text-xs text-muted-foreground">{t('tools.mcp.removed')}</Text></If>
    <If when={state() === 'refused'}><Text class="text-xs text-muted-foreground">{t('tools.mcp.refused')}</Text></If>
    <If when={state() === 'unknown'}><Text class="text-xs text-muted-foreground">{t('tools.mcp.unknown')}</Text></If>
  </View>;
}
