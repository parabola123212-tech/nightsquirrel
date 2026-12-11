// MKK.GG -> 밤과다람쥐 dashboard. Only public guild/character pages are fetched.
// If any important step fails, exit nonzero so the previous published data remains intact.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const GUILD = '몽몽단';
const SERVER = 'scania11';
const KEYS = ['월드보스', '토벌전', '불꽃늑대', '대항전', '보스대전', '수련장'];
const SCORING = ['월드보스', '토벌전', '대항전', '수련장'];
const DATADIR = 'mongmong/data';
const nap = ms => new Promise(resolve => setTimeout(resolve, ms));
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const cleanLines = text => text.split('\n').map(x => x.trim()).filter(Boolean);

function guildMembers(text) {
  const lines = cleanLines(text);
  const header = lines.lastIndexOf('전투력');
  if (header < 0) throw new Error('Guild member table header not found');
  const a = lines.slice(header + 1);
  const members = [];
  const seen = new Set();
  for (let i = 0; i < a.length - 7; i++) {
    if (!/^\d+$/.test(a[i]) || !/^S\d+$/.test(a[i+1]) || !/^\d+$/.test(a[i+2])) continue;
    const nick = a[i+3];
    // The guild master has an extra standalone "마스터" line.
    const hasMasterMarker = a[i+4] === '마스터';
    const profession = a[i+(hasMasterMarker ? 5 : 4)] || '';
    if (!/ · 스카니아\d+/.test(profession)) continue;
    let lev = -1;
    for (let j = i+(hasMasterMarker ? 6 : 5); j <= i+10 && j < a.length; j++) {
      if (/^Lv\s*\d+$/.test(a[j])) { lev = j; break; }
    }
    if (lev < 0 || !/[경조해억만]/.test(a[lev+1] || '') || seen.has(nick)) continue;
    seen.add(nick);
    members.push({
      nick,
      job: profession.split(' · ')[0],
      level: Number(a[lev].replace(/\D/g,'')),
      power: a[lev+1],
      serverRank: Number(a[i+1].slice(1)),
      popularity: Number(a[i+2])
    });
    i = lev+1;
  }
  if (members.length < 5) throw new Error('Too few members parsed: ' + members.length);
  return members;
}

function guildMatches(text) {
  const lines = cleanLines(text);
  const begin = lines.indexOf('길드 매칭'), finish = lines.indexOf('변경 이력');
  if (begin < 0 || finish <= begin) return [];
  const segment = lines.slice(begin+1,finish);
  const result = [];
  let cur = null;
  for (let k = 0; k < segment.length; k++) {
    const s = segment[k];
    if (['대항전', '수련장', '보스 대전', '보스대전'].includes(s)) {
      cur = { label: s, when: '', guilds: [] };
      result.push(cur);
      continue;
    }
    if (!cur) continue;
    if (/^\d+월 \d+일/.test(s)) { cur.when = s; continue; }
    if (/^스카니아\d+$/.test(segment[k+1] || '') && /[경조해억만]/.test(segment[k+2] || '')) {
      cur.guilds.push([s,segment[k+1],segment[k+2]]);
      k += 2;
    }
  }
  return result;
}

async function loadCharacter(page,nick) {
  return await page.evaluate(async ({server,nick,keys}) => {
    const r = await fetch('/char/' + server + '/' + encodeURIComponent(nick), {credentials:'same-origin',signal:AbortSignal.timeout(30000)});
    if (!r.ok) throw new Error(nick + ' HTTP ' + r.status);
    const html = (await r.text()).replace(/\\"/g, '"');
    const children = [...html.matchAll(/"children":"([^"]*)"/g)].map(x=>x[1]).filter(x=>x.trim());
    const records = {};
    for (const key of keys) {
      const i = children.lastIndexOf(key);
      if (i >= 0) records[key] = children.slice(i+1,i+7);
    }
    let points = [];
    const p = html.match(/"points":(\[[^\]]*\])/);
    if (p) {
      try { points = JSON.parse(p[1]); } catch { /* leave points empty */ }
    }
    return {records,points};
  }, {server:SERVER,nick,keys:KEYS});
}

async function loadPortrait(page,nick) {
  return await page.evaluate(async ({server,nick}) => {
    const r = await fetch('/portrait/' + server + '/' + encodeURIComponent(nick),{signal:AbortSignal.timeout(15000)});
    if (!r.ok) return null;
    const b = await r.blob();
    if (!b.type.startsWith('image/') || b.size > 1200000) return null;
    return await new Promise(resolve => {
      const rd = new FileReader();
      rd.onload = () => resolve(rd.result);
      rd.onerror = () => resolve(null);
      rd.readAsDataURL(b);
    });
  }, {server:SERVER,nick});
}

function currentPeriods(members) {
  const periods = {};
  for (const key of SCORING) {
    const counts = new Map();
    for (const m of members) {
      const p = m.records[key]?.[0];
      if (p) counts.set(p,(counts.get(p)||0)+1);
    }
    periods[key] = [...counts].sort((a,b)=>b[1]-a[1])[0]?.[0] || '';
  }
  return periods;
}

function getGrowth(points) {
  if (!points.length) return null;
  const a = points.filter(x => typeof x.value === 'number' && /^\d{4}-\d\d-\d\d$/.test(x.date)).sort((x,y)=>x.date.localeCompare(y.date));
  if (!a.length) return null;
  const last = a[a.length-1];
  const target = new Date(Date.parse(last.date + 'T00:00:00Z')-7*86400000).toISOString().slice(0,10);
  const base = a.filter(x=>x.date<=target).at(-1) || a[0];
  return Math.max(0,last.value-base.value);
}

async function main() {
  const old = readJson(path.join(DATADIR,'latest.json'));
  const oldPortraits = readJson(path.join(DATADIR,'portraits.json')) || {};
  const browser = await chromium.launch({headless:true,args:['--no-sandbox']});
  try {
    const context = await browser.newContext({
      locale:'ko-KR', viewport:{width:1366,height:900},
      userAgent:'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    });
    const page = await context.newPage();
    const url = 'https://mkk.gg/guild/' + SERVER + '/' + encodeURIComponent(GUILD);
    let text;
    for (let attempt=1;attempt<=3;attempt++) {
      try {
        const response=await page.goto(url,{waitUntil:'domcontentloaded',timeout:120000});
        if (!response || !response.ok()) throw new Error('Guild page HTTP '+response?.status());
        await page.waitForFunction(() => document.querySelector('main')?.innerText?.includes('길드원'),null,{timeout:120000});
        text=await page.locator('main').innerText();
        guildMembers(text);
        break;
      } catch(e) {
        console.warn('Guild attempt',attempt,String(e));
        if(attempt===3 || /HTTP (403|429)\b/.test(String(e))) throw e;
        await nap(attempt*5000);
      }
    }
    const members = guildMembers(text);
    console.log('Guild members:', members.length);
    if (old?.members?.length && members.length < Math.ceil(old.members.length*.7))
      throw new Error('Member count dropped by >30%, refusing to overwrite snapshot');

    const portraits = {...oldPortraits};
    let okPortraits = 0;
    for (const [i,m] of members.entries()) {
      let raw;
      for(let attempt=1;attempt<=3;attempt++){
        try {
          const candidate=await loadCharacter(page,m.nick);
          if(SCORING.filter(k=>candidate.records[k]?.[1]).length<2) throw new Error('Incomplete character content');
          raw=candidate; break;
        } catch(e) {
          console.warn('Character attempt',m.nick,attempt,String(e));
          if (/HTTP (403|429)\b/.test(String(e))) throw e;
          if(attempt<3) await nap(attempt*2000);
        }
      }
      if(raw){
        m.records=raw.records; m.points=raw.points; m.g7=getGrowth(raw.points);
      } else {
        const previous=old?.members?.find(x=>x.nick===m.nick);
        m.records=previous?.records||{}; m.points=previous?.points||[]; m.g7=previous?.g7??null;
        m.stale=true; m.detailStamp=previous?.detailStamp||(!previous?.stale&&previous?old.stamp:null);
      }
      try {
        const image = await loadPortrait(page,m.nick);
        if (typeof image === 'string' && image.startsWith('data:image/')) {
          portraits[m.nick] = image; okPortraits++;
        }
      } catch(e) { console.warn('Portrait unavailable',m.nick,String(e)); }
      console.log('Read',i+1,'/',members.length,m.nick);
      await nap(550);
    }

    if (!members.some(m=>!m.stale)) throw new Error('All character details failed');
    const periods = currentPeriods(members.filter(m=>!m.stale));
    for (const m of members) {
      const scores = {};
      for (const key of SCORING) {
        const r = m.records[key];
        if (r?.[1]) scores[key] = r[0] === periods[key] ? r[1] : 'x' + r[1];
      }
      m.scores = scores;
    }
    const fresh = {
      stamp:new Date().toLocaleString('ko-KR',{timeZone:'Asia/Seoul',hour12:false})+' KST',
      master:(cleanLines(text).indexOf('마스터')>=0 ? cleanLines(text)[cleanLines(text).indexOf('마스터')+1] : old?.master)||'',
      members, periods, matches:guildMatches(text),
      partial:members.some(m=>m.stale), staleMembers:members.filter(m=>m.stale).map(m=>m.nick),
      prev:old?.members?.length ? [{stamp:old.stamp,master:old.master,members:old.members},...(old.prev||[])].slice(0,14) : []
    };
    if (members.length < 5 || members.some(m=>!m.power || !m.scores)) throw new Error('Validation failed');
    fs.mkdirSync(DATADIR,{recursive:true});
    fs.writeFileSync(path.join(DATADIR,'latest.json'),JSON.stringify(fresh));
    if (okPortraits || Object.keys(oldPortraits).length) {
      fs.writeFileSync(path.join(DATADIR,'portraits.json'),JSON.stringify(portraits));
    }
    console.log('SUCCESS',fresh.stamp,'members=',members.length,'images refreshed=',okPortraits,'matches=',fresh.matches.length);
  } finally {
    await browser.close();
  }
}

main().catch(e=>{console.error('UPDATE FAILED, previous data stays published:',e);process.exitCode=1;});