// Decide whether the most recent 09:00 or 21:00 KST collection slot was satisfied.
// This file runs on lightweight heartbeat jobs, BEFORE Playwright is installed.
import fs from 'node:fs';
const hour=3600000;
const kst=new Date(Date.now()+9*hour);
const y=kst.getUTCFullYear(),mo=kst.getUTCMonth(),d=kst.getUTCDate(),h=kst.getUTCHours();
const targetHour=h>=21?21:h>=9?9:21;
const targetDay=h>=9?d:d-1;
const target=Date.UTC(y,mo,targetDay,targetHour)-9*hour;
const paths=[
  ['root','data/latest.json','due_root'],
  ['mongmong','mongmong/data/latest.json','due_mongmong'],
  ['kkobong','kkobong/data/latest.json','due_kkobong'],
];
function snapshotTime(file){
  try{
    const stamp=JSON.parse(fs.readFileSync(file,'utf8')).stamp;
    const m=String(stamp).match(/(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{1,2})시\s*(\d{1,2})분/);
    if(!m)return 0;
    return Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5])-9*hour;
  }catch{return 0}
}
let any=false;
let outputs=[];
for(const [name,file,key] of paths){
  const last=snapshotTime(file);
  const due=last<target;
  any||=due;
  outputs.push(key+'='+String(due));
  console.log(name+': '+(due?'DUE':'CURRENT')+', last='+new Date(last||0).toISOString()+', slot='+new Date(target).toISOString());
}
outputs.push('any='+String(any));
fs.appendFileSync(process.env.GITHUB_OUTPUT,outputs.join('\n')+'\n');
