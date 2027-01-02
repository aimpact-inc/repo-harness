import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';

/** Valid PNG with random RGB pixels, whose compressed encoded size can exercise a transport limit. */
export function pmImageFixture(side=1):Buffer {
  const chunk=(type:string,body:Buffer)=>{
    const label=Buffer.from(type),size=Buffer.alloc(4),crc=Buffer.alloc(4);
    size.writeUInt32BE(body.length);crc.writeUInt32BE(Bun.hash.crc32(Buffer.concat([label,body])));
    return Buffer.concat([size,label,body,crc]);
  };
  const header=Buffer.alloc(13);
  header.writeUInt32BE(side);header.writeUInt32BE(side,4);header[8]=8;header[9]=2;
  const pixels=randomBytes((side*3+1)*side);
  for(let y=0;y<side;y++)pixels[y*(side*3+1)]=0; // None filter
  return Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
}
