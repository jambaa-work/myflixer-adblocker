import { readFile, writeFile } from 'node:fs/promises';
const report=JSON.parse(await readFile('.diagnostics/reproduced-source.json','utf8'));
const url=report.info.videos.find(v=>/^https?:/.test(v.src)).src;
const results=[];
for(const range of ['bytes=0-16383','bytes=0-','bytes=83886080-83902463']) {
 const response=await fetch(url,{headers:{range,'user-agent':'Mozilla/5.0'},signal:AbortSignal.timeout(20000)});
 const headers=Object.fromEntries([...response.headers].filter(([k])=>/content-|accept-ranges|transfer|etag|last-modified/.test(k)));
 const reader=response.body.getReader();let size=0;while(size<16384){const r=await reader.read();if(r.done)break;size+=r.value.length;}
 await reader.cancel();
 results.push({range,status:response.status,headers,read:size});
 console.log(results.at(-1));
}
await writeFile('.diagnostics/ranges.json',JSON.stringify(results,null,2));
