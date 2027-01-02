import { environmentRepairPlan } from '../../core/operator/environment-chat';
import { SETUP_REPAIR_ROUTE, setupRepairCheckId, type SetupRepairOutcome, type SetupRepairResult } from '../../core/setup/repair';
import type { JsonValue } from '../../core/evidence/types';
import type { SetupSnapshotV4 } from '../../core/setup/types';
import type { EnvironmentChatToolPorts } from './environment-chat-tools';
import type { OperatorWriteRoute } from './write-channel';

/** Same existing official CLI ports as Environment; no model or unchecked argv. */
export async function repairSetupCheck(id:string, ports:EnvironmentChatToolPorts,signal:AbortSignal):Promise<SetupRepairResult> {
  const read=async():Promise<SetupSnapshotV4|null>=>{const found=await ports.check(signal).catch(()=>null);return found?.ok&&found.snapshot.status==='ready'?found.snapshot:null;};
  let observed=await read();
  let check=observed?.checks.find(row=>row.id===id)??null;
  const result=(outcome:SetupRepairOutcome):SetupRepairResult=>({check_id:id,outcome,observation:check,collected_at:observed?.collected_at??null});
  if(!observed)return result('check_unavailable');
  // The setup collector's ready snapshot contains only non-passing checks.
  if(!check)return result('already_clear');
  const plan=environmentRepairPlan(check.command);
  if(plan.kind!=='run')return result('not_deterministic');
  if(await ports.shared_settings_refusal().catch(()=>true))return result('repair_refused');
  // One exact official command only. A lost execution result is never retried.
  const ran=await ports.run_rh(plan.argv,signal).catch(()=>null);
  observed=await read();
  check=observed?.checks.find(row=>row.id===id)??null;
  if(!observed)return result('readback_unavailable');
  if(!check)return result('verified');
  return result(ran?.ok?'still_present':'command_failed');
}
export function setupRepairWriteRoute(ports:EnvironmentChatToolPorts, refresh:()=>void):OperatorWriteRoute {
  return {id:'setup_repair',path:SETUP_REPAIR_ROUTE,decode(fields){
    if(Object.keys(fields).length!==1||!setupRepairCheckId(fields.check_id))throw new Error('invalid repair check');
    const id=fields.check_id;
    return {operation:'setup_repair',target:'setup_repair',input:{check_id:id},execute:async()=>{
      const result=await repairSetupCheck(id,ports,AbortSignal.timeout(6*60_000));
      refresh();
      return {status:200,body:result as unknown as JsonValue};
    }};
  }};
}
