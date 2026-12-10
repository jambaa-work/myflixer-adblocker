import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import ffmpeg from 'ffmpeg-static';
const run = promisify(execFile);
const root='.diagnostics/aac-repro';await mkdir(root,{recursive:true});
await run(ffmpeg,['-v','error','-y','-f','lavfi','-i','testsrc=size=160x90:rate=12','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','4','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-f','mpegts',root+'/clean.ts']);
const clean=await readFile(root+'/clean.ts');
const pes=[];
for(let offset=0;offset+188<=clean.length;offset+=188) {
 if(!(clean[offset+1]&0x40))continue;
 const af=(clean[offset+3]>>4)&3;
 if(!(af&1))continue;
 const start=offset+4+(af&2?1+clean[offset+4]:0);
 if(clean[start]!==0||clean[start+1]!==0||clean[start+2]!==1||clean[start+3]<0xc0||clean[start+3]>0xdf)continue;
 const aac=start+9+clean[start+8];
 pes.push({offset,start,aac});
}
console.log('AUDIO PES',pes.length);
for(const mode of ['frequency','short-pes','drop-packet','adts-zero','tei','tail']) {
 let data=Buffer.from(clean);
 const p=pes.at(-2);
 if(mode==='frequency')data[p.aac+2]|=0x3c;
 if(mode==='short-pes'){data[p.start+4]=0;data[p.start+5]=data[p.start+8]+3+4;}
 if(mode==='drop-packet')data=Buffer.concat([data.subarray(0,p.offset+188),data.subarray(p.offset+376)]);
 if(mode==='adts-zero')data.fill(0xff,p.aac,p.aac+7);
 if(mode==='tei')data[p.offset+1]|=0x80;
 if(mode==='tail')data=data.subarray(0,p.aac+4);
 const file=root+'/'+mode+'.ts';await writeFile(file,data);
 try { const result=await run(ffmpeg,['-hide_banner','-loglevel','warning','-y','-i',file,'-c','copy',root+'/'+mode+'.mp4']);console.log(mode,'OK',result.stderr.slice(-350)); }
 catch(error){console.log(mode,'FAIL',error.stderr.slice(-1300));}
}
