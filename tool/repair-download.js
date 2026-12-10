// Retry the complete video from the last inspected player with completeness checks.
import { readFile } from 'node:fs/promises';
import { downloadMedia } from '../media-download.js';
const report=JSON.parse(await readFile('.diagnostics/reproduced-source.json','utf8'));
const video=report.info.videos.find(v=>/^https?:/.test(v.src));
if(!video)throw new Error('Inspect the video source before retrying.');
let last=-1;
const file=await downloadMedia({
 source:{url:video.src,type:'video',duration:video.duration,headers:{'user-agent':'Mozilla/5.0'}},
 title:'The Hunger Games - complete',directory:'downloads',context:{cookies:async()=>[]},
 signal:AbortSignal.timeout(1200000),
 onProgress:({bytes,percent,seconds})=>{const step=Math.floor((percent||0)/5);if(step!==last){last=step;console.log('DOWNLOAD',percent,'%',(bytes/1024/1024).toFixed(1),'MB',Math.round(seconds||0),'seconds of media');}},
});
console.log('COMPLETE',file);
