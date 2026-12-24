// inbox/ 에 올린 "직접 저장한 MKK.GG HTML"을 latest.json 에 반영합니다.
// MKK.GG 에는 어떤 요청도 보내지 않습니다 (브라우저의 모든 네트워크를 차단).
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const GUILDS = [
  { name:'밤과다람쥐', server:'scania3', dir:'data' },
  { name:'몽몽단', server:'scania11', dir:'mongmong/data' },
  { name:'꼬봉', server:'scania3', dir:'kkobong/data' },
];
const INBOX = 'inbox';

// update.mjs 의 파서를 그대로 가져다 써서 자동 수집과 결과가 같도록 합니다.
const source = fs.readFileSync('scripts/update.mjs','utf8');
const between = (a,b) => source.slice(source.indexOf(a), source.indexOf(b));
const { guildMembers, guildMatches, getGrowth, KEYS, SCORING } = new Function(
  between('const KEYS','const DATADIR') + between('const cleanLines','function guildMembers') +
  between('function guildMembers','async function loadCharacter') + between('function getGrowth','async function main') +
  'return {guildMembers,guildMatches,getGrowth,KEYS,SCORING};')();

// 저장한 HTML 은 브라우저가 그린 화면이므로, 원본 데이터가 아니라 화면 글자를 읽습니다.
function parseCharacter(text) {
  const begin = text.indexOf('컨텐츠 점수'), end = text.indexOf('성장 히스토리');
  if (begin < 0 || end < begin) return null;
  const section = text.slice(begin, end);
  const records = {};
  for (const key of KEYS) {
    const m = section.match(new RegExp(key.replace('보스대전','보스 ?대전') +
      '\\s*(\\d+단계|\\d{1,2}\\.\\d{1,2}\\s*~\\s*\\d{1,2}\\.\\d{1,2})\\s*(.+?)\\s*전체\\s*(#[\\d,]+)\\s*(스카니아\\d+)\\s*(#[\\d,]+)'));
    if (m) records[key] = [m[1], m[2].trim(), '전체', m[3], m[4], m[5]];
  }
  const head = text.slice(0, begin);
  const power = head.match(/전투력\s*\n\s*([\d,]+\s*[해경조억만][^\n]*)/)?.[1].trim();
  if (!power || !SCORING.some(k => records[k])) return null;
  const number = re => { const v = head.match(re)?.[1]; return v ? Number(v.replace(/,/g,'')) : undefined; };
  const info = { power, level: number(/레벨\s*\n\s*(\d+)/), popularity: number(/인기도\s*\n\s*([\d,]+)/), serverRank: number(/서버 랭킹\s*\n\s*#([\d,]+)/) };
  for (const k of Object.keys(info)) if (info[k] === undefined) delete info[k];
  return { records, info, updated: text.match(/데이터 최종 갱신\s*(\d\d)-(\d\d)\s+(\d\d):(\d\d)/) };
}

function toNumber(s) {
  const unit = { 해:1e20, 경:1e16, 조:1e12, 억:1e8, 만:1e4, '':1 };
  let n = 0;
  for (const [,v,u] of String(s).replace(/[,\s]/g,'').matchAll(/([\d.]+)(해|경|조|억|만|$)/g)) n += Number(v)*unit[u];
  return n;
}

// 저장 파일에는 날짜별 전투력 목록이 없어, 기존 기록에 이번 전투력 하루치를 덧붙입니다.
function addPoint(points, date, power) {
  return [...(points||[]).filter(x => x.date !== date), { date, value: toNumber(power), label: power }]
    .sort((a,b) => a.date.localeCompare(b.date));
}

// Chrome 의 Ctrl+S 는 "saved from url=" 주석을 남깁니다. 없으면 <title> 을 봅니다.
function characterId(html, db) {
  const saved = html.match(/saved from url=\(\d+\)https:\/\/mkk\.gg\/char\/(scania\d+)\/([^\s?#]+)/);
  const title = html.match(/<title>([^<]*)<\/title>/)?.[1] || '';
  const hits = [];
  for (const g of db) for (const m of g.data.members) {
    if (saved ? (saved[1]===g.server && decodeURIComponent(saved[2])===m.nick)
              : title.split(/[\s|·\-–—()\[\]]+/).includes(m.nick)) hits.push({g,nick:m.nick});
  }
  return hits.length===1 ? hits[0] : null;
}

// 절반 이상이 수집된 기간 중 가장 최근 것. 새 주차를 몇 명만 수집했을 때 1명끼리 비교되는 것을 막습니다.
function periodsOf(members, previous) {
  const out = {};
  for (const key of SCORING) {
    const count = new Map();
    for (const m of members) { const p = m.records?.[key]?.[0]; if (p) count.set(p,(count.get(p)||0)+1); }
    const order = p => { const [mm,dd] = p.split('~')[0].trim().split('.').map(Number); return ((mm + 12 - (new Date().getMonth()+1) + 6) % 12)*100 + dd; };
    const enough = [...count].filter(([,n])=>n>=members.length/2).map(([p])=>p).sort((a,b)=>order(b)-order(a));
    out[key] = enough[0] || previous?.[key] || '';
  }
  return out;
}

const db = GUILDS.map(g => ({ ...g, data: JSON.parse(fs.readFileSync(path.join(g.dir,'latest.json'),'utf8')) }));
const files = fs.existsSync(INBOX) ? fs.readdirSync(INBOX).filter(f=>/\.html?$/i.test(f)).sort() : [];
if (!files.length) { console.log('inbox 에 HTML 파일이 없습니다.'); process.exit(0); }

const now = new Date().toLocaleString('ko-KR',{timeZone:'Asia/Seoul',hour12:false})+' KST';
const rosters = new Map(), details = [], failed = [];
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ javaScriptEnabled:false, offline:true });
  await context.route('**/*', r => r.abort());
  const page = await context.newPage();
  for (const file of files) {
    const html = fs.readFileSync(path.join(INBOX,file),'utf8');
    const character = characterId(html, db);
    try {
      await page.setContent(html,{waitUntil:'domcontentloaded'});
      const text = await page.locator('main').innerText({timeout:10000});
      if (character) {
        const parsed = parseCharacter(text);
        if (!parsed) throw new Error('캐릭터 점수를 읽지 못했습니다');
        details.push({...character,...parsed,file});
        continue;
      }
      const members = guildMembers(text);
      const g = db.find(g => members.filter(m=>g.data.members.some(o=>o.nick===m.nick)).length > members.length/2);
      if (!g || members.length < Math.ceil(g.data.members.length*.7)) throw new Error('길드를 특정할 수 없거나 인원이 30% 넘게 줄었습니다');
      rosters.set(g.name,{members,text,file});
    } catch (e) { failed.push(file+' : '+e.message.split('\n')[0]); }
  }
} finally { await browser.close(); }

for (const g of db) {
  const roster = rosters.get(g.name);
  const mine = details.filter(d=>d.g===g);
  if (!roster && !mine.length) continue;
  const old = g.data;
  const list = roster ? roster.members : old.members;
  const members = list.map(m => {
    const o = old.members.find(x=>x.nick===m.nick) || {};
    const d = mine.find(x=>x.nick===m.nick);
    const next = { ...o, ...m };
    if (d) {
      const u = d.updated, today = new Date(Date.now()+9*3600000);
      let year = today.getUTCFullYear();
      if (u && Number(u[1]) > today.getUTCMonth()+1) year--;
      const date = u ? `${year}-${u[1]}-${u[2]}` : today.toISOString().slice(0,10);
      if (!roster) Object.assign(next, d.info);
      const points = addPoint(o.points, date, d.info.power);
      Object.assign(next,{ records:{...o.records,...d.records}, points, g7:getGrowth(points), detailStamp:now, detailPower:d.info.power });
      delete next.stale;
    } else {
      next.records = o.records||{}; next.points = o.points||[]; next.g7 = o.g7??null;
      next.stale = true;
      next.detailStamp = o.detailStamp || (o.stale ? null : old.stamp);
      next.detailPower = o.detailPower
        || (o.stale ? old.prev?.find(s=>s.stamp===o.detailStamp)?.members.find(x=>x.nick===m.nick)?.power : o.power)
        || next.power;
    }
    return next;
  });
  const periods = periodsOf(members, old.periods);
  for (const m of members) {
    m.scores = {};
    for (const key of SCORING) { const r = m.records[key]; if (r?.[1]) m.scores[key] = r[0]===periods[key] ? r[1] : 'x'+r[1]; }
  }
  const time = s => { const n = String(s||'').match(/\d+/g); return n ? Date.UTC(n[0],n[1]-1,n[2],n[3],n[4]) : 0; };
  let prev = old.prev||[];
  // 하루에 여러 번 올려도 성장 기록이 밀려나지 않도록 6시간 간격으로만 보관
  if (!prev.length || time(old.stamp)-time(prev[0].stamp) >= 6*3600000)
    prev = [{stamp:old.stamp,master:old.master,members:old.members},...prev].slice(0,14);
  const lines = roster ? roster.text.split('\n').map(x=>x.trim()).filter(Boolean) : [];
  const masterAt = lines.indexOf('마스터');
  const fresh = {
    ...old, stamp:now, members, periods, prev,
    master: masterAt>=0 ? lines[masterAt+1] : old.master,
    matches: roster ? guildMatches(roster.text) : old.matches,
    partial: members.some(m=>m.stale), staleMembers: members.filter(m=>m.stale).map(m=>m.nick),
    source: 'manual saved MKK.GG HTML',
  };
  fs.writeFileSync(path.join(g.dir,'latest.json'), JSON.stringify(fresh));
  console.log(`${g.name}: 길드 명단 ${roster?'갱신':'유지'}, 상세 ${mine.length}명 갱신`);
}
for (const d of details) fs.rmSync(path.join(INBOX,d.file));
for (const r of rosters.values()) fs.rmSync(path.join(INBOX,r.file));
if (failed.length) { console.error('처리하지 못한 파일:\n'+failed.join('\n')); process.exitCode = 1; }
