import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, rmSync, rmdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { pmAttachmentExtension, pmAttachmentImageMime, type PmAttachment } from '../../core/board/pm-attachment';
import { repoHarnessHome } from '../repo-harness-home';

/** Recognize the actual bytes of the image formats supported by both native adapters.
 * This validates the media type, not the complete image decoder. */
function imageSignatureMime(bytes:Buffer):string|null {
  if(bytes.length>=8&&bytes.subarray(0,8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])))return 'image/png';
  if(bytes.length>=3&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff)return 'image/jpeg';
  if(bytes.subarray(0,6).toString('latin1')==='GIF87a'||bytes.subarray(0,6).toString('latin1')==='GIF89a')return 'image/gif';
  if(bytes.length>=16&&bytes.subarray(0,4).toString('latin1')==='RIFF'&&bytes.subarray(8,12).toString('latin1')==='WEBP'&&['VP8 ','VP8L','VP8X'].includes(bytes.subarray(12,16).toString('latin1')))return 'image/webp';
  return null;
}

export interface VerifiedPmAttachment { readonly descriptor: PmAttachment; readonly path: string; readonly mime: string|null; }
function snapshotsRoot(env:NodeJS.ProcessEnv):string { return join(repoHarnessHome(env),'mailbox','pm-attachments'); }
/** Only resolve the native picker-owned UUID directory, never a caller-supplied path. */
export function readVerifiedPmAttachment(env:NodeJS.ProcessEnv, descriptor:PmAttachment, load=false):{attachment:VerifiedPmAttachment;bytes?:Buffer} {
  const root=snapshotsRoot(env),dir=join(root,descriptor.id),path=join(dir,`file.${pmAttachmentExtension(descriptor.name)}`);
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(descriptor.id)||!pmAttachmentExtension(descriptor.name))throw Error('pm_attachment_unavailable');
  if(!lstatSync(root).isDirectory()||!lstatSync(dir).isDirectory()||!lstatSync(path).isFile()||realpathSync(dir)!==join(realpathSync(root),descriptor.id))throw Error('pm_attachment_unavailable');
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    const stat=fstatSync(fd);if(!stat.isFile()||stat.size!==descriptor.bytes)throw Error('pm_attachment_unavailable');
    const hash=createHash('sha256'), chunks:Buffer[]=[],mime=pmAttachmentImageMime(descriptor.name);
    let size=0;
    const chunk=Buffer.alloc(64*1024);
    while(size<descriptor.bytes) {
      const n=readSync(fd,chunk,0,Math.min(chunk.length,descriptor.bytes-size),null);if(!n)throw Error('pm_attachment_unavailable');
      const part=chunk.subarray(0,n);
      if(size===0&&mime!==null&&imageSignatureMime(part)!==mime)throw Error('pm_attachment_unavailable');
      hash.update(part);if(load)chunks.push(Buffer.from(part)); size+=n;
    }
    if(readSync(fd,chunk,0,1,null)!==0||`sha256:${hash.digest('hex')}`!==descriptor.sha256)throw Error('pm_attachment_unavailable');
    return {attachment:{descriptor,path,mime},...(load?{bytes:Buffer.concat(chunks,size)}:{})};
  } finally {closeSync(fd);}
}
export function verifyPmAttachments(env:NodeJS.ProcessEnv,files:readonly PmAttachment[]):readonly VerifiedPmAttachment[] {
  return files.map(file=>readVerifiedPmAttachment(env,file).attachment);
}
/** Runs after the existing 90-day mailbox retirement. Unknown or actively referenced files stay.
 * Only native-owned UUID directories with one recognized regular file may be reclaimed. */
export function reclaimPmAttachments(env:NodeJS.ProcessEnv,referenced:ReadonlySet<string>,now=Date.now()):void {
  const root=snapshotsRoot(env);const stat=lstatSync(root,{throwIfNoEntry:false});if(!stat?.isDirectory())return;
  const cutoff=now-90*24*60*60*1000;
  for(const entry of readdirSync(root,{withFileTypes:true})) {
    if(!entry.isDirectory()||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(entry.name)||referenced.has(entry.name))continue;
    const dir=join(root,entry.name);if(lstatSync(dir).mtimeMs>=cutoff)continue;
    const files=readdirSync(dir,{withFileTypes:true});
    if(files.length!==1||!files[0]!.isFile()||!/^file\.[a-z0-9]+$/u.test(files[0]!.name)||!pmAttachmentExtension(files[0]!.name))continue;
    const path=join(dir,files[0]!.name);if(lstatSync(path).mtimeMs>=cutoff)continue;
    // Windows read-only snapshots need their owner-write bit restored before removal.
    if(process.platform==='win32')chmodSync(path,0o600);
    rmSync(path);rmdirSync(dir);
  }
}
