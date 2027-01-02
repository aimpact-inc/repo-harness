import { isRecord } from '../evidence/is-record';

/** The native picker snapshots bytes, and the PM queue names only these RH-owned immutable files. */
export interface PmAttachment {
  readonly id: string;
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
}
export const PM_ATTACHMENT_MAX_COUNT = 8;
export const PM_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
export const PM_ATTACHMENT_TOTAL_BYTES = 40 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const imageTypes: Readonly<Record<string,string>> = Object.freeze({png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp'});
const documents = new Set(['txt','md','pdf','doc','docx','csv','xls','xlsx','json','html','xml','ppt','pptx']);
export function pmAttachmentExtension(name:string):string|null {
  const ext=name.slice(name.lastIndexOf('.')+1).toLowerCase();
  return name.includes('.') && (Object.hasOwn(imageTypes,ext)||documents.has(ext)) ? ext : null;
}
export function pmAttachmentImageMime(name:string):string|null {
  const ext=pmAttachmentExtension(name);return ext===null?null:imageTypes[ext]??null;
}
export function decodePmAttachments(value:unknown):readonly PmAttachment[] {
  if(!Array.isArray(value)||value.length>PM_ATTACHMENT_MAX_COUNT)throw Error('pm attachment invalid');
  const files=value.map((item):PmAttachment=>{
    if(!isRecord(item)||Object.keys(item).sort().join()!=='bytes,id,name,sha256'||typeof item.id!=='string'||!UUID.test(item.id)
      ||typeof item.name!=='string'||!item.name||item.name.length>255||/[\\/\x00-\x1f\x7f]/u.test(item.name)||!pmAttachmentExtension(item.name)
      ||typeof item.bytes!=='number'||!Number.isSafeInteger(item.bytes)||item.bytes<1||item.bytes>PM_ATTACHMENT_MAX_BYTES
      ||typeof item.sha256!=='string'||!/^sha256:[0-9a-f]{64}$/u.test(item.sha256))throw Error('pm attachment invalid');
    return {id:item.id,name:item.name,bytes:item.bytes,sha256:item.sha256};
  });
  if(new Set(files.map(file=>file.id)).size!==files.length||files.reduce((n,file)=>n+file.bytes,0)>PM_ATTACHMENT_TOTAL_BYTES)throw Error('pm attachment limit');
  return files;
}
