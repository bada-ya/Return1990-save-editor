const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { execFileSync, execFile } = require('node:child_process');
const { ClassicLevel } = require('classic-level');

const HOST = '127.0.0.1';
const PORT = 47822;
const EDITOR_DIR = __dirname;
const BACKUP_DIR = path.join(EDITOR_DIR, 'backups');
const CONFIG_FILE = path.join(EDITOR_DIR, 'config.json');
const PUBLIC_DIR = path.join(EDITOR_DIR, 'public');
const SAVE_KEY = Buffer.from('_app://game\0\1return1990.save.v1', 'utf8');
const FIELDS = ['str', 'info', 'int', 'charm', 'net', 'guts', 'ap', 'apMax', 'cash', 'gold'];
const HELL_EPILOGUE_ACTION_ROW = "(0,H.jsxs)(o.default,{style:{flexDirection:'row',gap:8,marginTop:'auto'},children:[N?";
function bundleString(value) {
  return [...value].map(char => {
    const point = char.codePointAt(0);
    if (point < 0x80) return char;
    return point <= 0xffff ? `\\u${point.toString(16).padStart(4, '0')}` : [...char].map(part => `\\u${part.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
  }).join('');
}
const HELL_EPILOGUE_BUTTON = `!a&&5===E&&!Y?(0,H.jsx)(j.Btn,{kind:"ghost",onPress:()=>e.hell.show({ch:2}),style:{height:48,borderColor:'rgba(238,131,148,.7)'},children:(0,H.jsx)(j.T,{size:16,w:800,color:I.HELL_RED_HI,children:(0,h.tr)("${bundleString('헬모드로 하기 · 2~4장')}")})}):null,`;
const HELL_EPILOGUE_PATCHED_ANCHOR = HELL_EPILOGUE_BUTTON + HELL_EPILOGUE_ACTION_ROW;

function gameIsRunning() {
  try {
    const output = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq Return1990.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
    return output.split(/\r?\n/).some(line => line.toLowerCase().startsWith('"return1990.exe"'));
  } catch {
    throw new Error('게임 실행 상태를 확인하지 못했습니다.');
  }
}

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
  catch { return {}; }
}

function writeConfig(config) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
}

function gameInstallDir(inputPath) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) return null;
  const selected = path.resolve(inputPath.trim().replace(/^"|"$/g, ''));
  const options = [selected, path.dirname(selected)];
  return options.find(dir => fs.existsSync(path.join(dir, 'Return1990.exe')) && fs.existsSync(path.join(dir, 'resources', 'app.asar'))) || null;
}

function steamCommonDirs() {
  const steamRoots = [
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Steam'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Steam'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Steam'),
  ].filter(Boolean);
  for (const [key, value] of [
    ['HKCU\\Software\\Valve\\Steam', 'SteamPath'],
    ['HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'],
    ['HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath'],
  ]) {
    try {
      const output = execFileSync('reg.exe', ['query', key, '/v', value], { encoding: 'utf8', windowsHide: true });
      const match = output.match(new RegExp(`${value}\\s+REG_SZ\\s+(.+)`, 'i'));
      if (match) steamRoots.push(match[1].trim());
    } catch {}
  }
  const uniqueSteamRoots = [...new Set(steamRoots.filter(Boolean).map(root => path.resolve(root)))];
  const commonDirs = [];
  const add = dir => { if (dir && !commonDirs.includes(path.resolve(dir))) commonDirs.push(path.resolve(dir)); };
  for (const steamRoot of uniqueSteamRoots) {
    add(path.join(steamRoot, 'steamapps', 'common'));
    const libraries = path.join(steamRoot, 'steamapps', 'libraryfolders.vdf');
    try {
      const vdf = fs.readFileSync(libraries, 'utf8');
      for (const match of vdf.matchAll(/"path"\s+"([^"]+)"/g)) {
        add(path.join(match[1].replace(/\\\\/g, '\\'), 'steamapps', 'common'));
      }
    } catch {}
  }
  return commonDirs;
}

function resolveGameInstall() {
  const config = readConfig();
  const configured = gameInstallDir(config.gameDir);
  if (configured) return { gameDir: configured, source: 'selected' };
  const nearby = gameInstallDir(path.join(EDITOR_DIR, '..'));
  if (nearby) {
    writeConfig({ ...config, gameDir: nearby });
    return { gameDir: nearby, source: 'automatic' };
  }
  for (const commonDir of steamCommonDirs()) {
    try {
      for (const name of fs.readdirSync(commonDir)) {
        const candidate = gameInstallDir(path.join(commonDir, name));
        if (candidate) {
          writeConfig({ ...config, gameDir: candidate });
          return { gameDir: candidate, source: 'automatic' };
        }
      }
    } catch {}
  }
  return null;
}

function findBundleEntry(files, prefix = '') {
  for (const [name, entry] of Object.entries(files || {})) {
    const fullName = prefix ? `${prefix}/${name}` : name;
    if (entry.files) {
      const found = findBundleEntry(entry.files, fullName);
      if (found) return found;
    } else if (/^web\/_expo\/static\/js\/web\/index-[^/]+\.js$/.test(fullName) && entry.offset != null) {
      return { entry, fullName };
    }
  }
  return null;
}

function findArchiveEntry(files, target, prefix = '') {
  for (const [name, entry] of Object.entries(files || {})) {
    const fullName = prefix ? `${prefix}/${name}` : name;
    if (entry.files) {
      const found = findArchiveEntry(entry.files, target, fullName);
      if (found) return found;
    } else if (fullName === target && entry.offset != null) return { entry, fullName };
  }
  return null;
}

function readArchiveEntry(gameDir, target, message) {
  const archivePath = path.join(gameDir, 'resources', 'app.asar');
  const archive = fs.readFileSync(archivePath);
  const jsonSize = archive.readUInt32LE(12);
  const header = JSON.parse(archive.subarray(16, 16 + jsonSize).toString('utf8'));
  const found = findArchiveEntry(header.files, target);
  if (!found) throw new Error(message);
  const dataStart = 8 + archive.readUInt32LE(4);
  const entry = found.entry;
  const payload = archive.subarray(dataStart + Number(entry.offset), dataStart + Number(entry.offset) + entry.size);
  const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');
  if (entry.integrity?.hash && entry.integrity.hash !== expectedHash) throw new Error('게임 파일 무결성 확인에 실패했습니다.');
  return { archivePath, archive, header, dataStart, entry, entryPath: found.fullName, payload, source: payload.toString('utf8') };
}

function bundleQuote(value) {
  const json = JSON.stringify(value);
  return json.replace(/[\u0080-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function readTrainingEffectProfile(source) {
  const match = source.match(/Be=\{info:\{max:[^}]+\},int:\{max:[^}]+\},str:\{max:[^}]+\},charm:\{max:[^}]+\},net:\{max:[^}]+\},guts:\{max:[^}]+\}\}/);
  if (!match) return { supported: false, patched: false, original: null, patchedProfile: null };
  const profile = match[0];
  const originalValues = { info: '.25', int: '.06', str: '.06', charm: '.06', net: '.04', guts: '.3' };
  const legacyValues = { info: '1', int: '1', str: '.06', charm: '1', net: '.5', guts: '1' };
  const previousValues = { info: '1', int: '5', str: '.06', charm: '5', net: '.5', guts: '1' };
  const patchedValues = { info: '1', int: '4', str: '.88', charm: '9', net: '.2', guts: '1' };
  const originalWhat = {
    info: '\uC8FC\uC2DD \uAC70\uB798\uAC00 \uB35C \uB208\uC5D0 \uB744\uB2E4 (\uB2E8\uC18D \uC704\uD5D8 \uAC10\uC18C)',
    int: '\uC0AC\uC5C5 \uB9E4\uCD9C \uC99D\uAC00',
    str: '\uC721\uC131 \uB300\uC131\uACF5 \uD655\uB960 \uC99D\uAC00',
    charm: '\uBD80\uB3D9\uC0B0 \uC6D4\uC138 \uC218\uC785 \uC99D\uAC00',
    net: '\uBD80\uB3D9\uC0B0 \uB9E4\uC785\uAC00 \uD560\uC778',
    guts: '\uC791\uC804\uC8FC \uAC1C\uBBF8\uD138\uAE30\uC5D0\uC11C \uB35C \uD138\uB9B0\uB2E4',
  };
  const patchedWhat = {
    info: '\uC8FC\uC2DD \uB2E8\uC18D \uC704\uD5D8 \uAC10\uC18C \u00B7 \uB9E4\uC218 \uAC00\uACA9 \uCDA9\uACA9 \uCD5C\uB300 6\uBC30 \uC644\uD654',
    int: '\uC0AC\uC5C5 \uB9E4\uCD9C \u00D75 \u00B7 5\uC131 \uC784\uC6D0 \uD6C4\uBCF4 \uCD9C\uD604 \uD655\uB960 \uC0C1\uC2B9',
    str: '\uC721\uC131 \uB300\uC131\uACF5 \uD655\uB960 \uCD5C\uB300 100% \u00B7 \uC6D4 \uD589\uB3D9 \uCD5C\uB300 50\uD68C',
    charm: '\uBD80\uB3D9\uC0B0 \uC6D4\uC138 \u00D710',
    net: '\uBD80\uB3D9\uC0B0 \uB9E4\uC785 20% \uD560\uC778 \u00B7 \uC989\uC2DC \uD3C9\uAC00\uC774\uC775',
    guts: '\uC791\uC804\uC8FC \uC704\uD5D8 \u00B7 \uCF54\uC778 \uC0AC\uACE0\u00B7\uC190\uC2E4 \uCD5C\uB300 5\uBD84\uC758 1 \uAC10\uC18C',
  };
  const values = {};
  for (const key of Object.keys(originalValues)) values[key] = new RegExp(`${key}:\\{max:([^,]+),`).exec(profile)?.[1] ?? null;
  const matches = expected => Object.entries(expected).every(([key, value]) => values[key] === value);
  const makeProfile = (expected, descriptions) => {
    let result = profile;
    for (const [key, value] of Object.entries(expected)) {
      const pattern = new RegExp(`(${key}:\\{max:)[^,]+`);
      result = result.replace(pattern, (_match, prefix) => prefix + value);
      const whatPattern = new RegExp(`(${key}:\\{max:[^,]+,what:\\(0,f\\.tr\\)\\()"[^\"]+"(\\)\\})`);
      result = result.replace(whatPattern, (_match, prefix, suffix) => prefix + bundleQuote(descriptions[key]) + suffix);
    }
    return result;
  };
  const original = makeProfile(originalValues, originalWhat);
  const legacyPatchedProfile = makeProfile(legacyValues, originalWhat);
  const previousPatchedProfile = makeProfile(previousValues, originalWhat);
  const patchedProfile = makeProfile(patchedValues, patchedWhat);
  const patched = matches(patchedValues) && profile === patchedProfile;
  const upgradeable = matches(legacyValues) || matches(previousValues) || (matches(patchedValues) && profile !== patchedProfile);
  const supported = matches(originalValues) || patched || upgradeable;
  return { supported, patched, upgradeable, restoreable: patched || upgradeable, original, legacyPatchedProfile, previousPatchedProfile, patchedProfile, profile };
}
function readGamePatchStatus(gameDir) {
  const archivePath = path.join(gameDir, 'resources', 'app.asar');
  const archive = fs.readFileSync(archivePath);
  const jsonSize = archive.readUInt32LE(12);
  const header = JSON.parse(archive.subarray(16, 16 + jsonSize).toString('utf8'));
  const found = findBundleEntry(header.files);
  if (!found) throw new Error('이 게임 버전에서 M&A 계산 코드를 찾지 못했습니다.');
  const dataStart = 8 + archive.readUInt32LE(4);
  const entry = found.entry;
  const payload = archive.subarray(dataStart + Number(entry.offset), dataStart + Number(entry.offset) + entry.size);
  const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');
  if (entry.integrity?.hash && entry.integrity.hash !== expectedHash) throw new Error('게임 파일 무결성 확인에 실패했습니다.');
  const source = payload.toString('utf8');
  const storyEvidenceHintPairs = [
    ['회사 재단 이름으로 장학금을 보낸다. 학원비와 노트북.', '회사 재단 이름으로 장학금을 보낸다. 학원비와 노트북. ※ 후속 EP68에서 노아 쪽을 권하면 증거 +1', 'fx:{flag:"jihoon_scholar"},goto:"help"'],
    ['[정보력 150] 이름 없이 그 학교에 컴퓨터실을 지어 준다. 저 아이가 혼자 찾아가게.', '[정보력 150] 이름 없이 그 학교에 컴퓨터실을 지어 준다. 저 아이가 혼자 찾아가게. ※ 후속 EP68에서 노아 쪽을 권하면 증거 +1', 'req:"stat.info >= 150",fx:{info:1,flag:"jihoon_scholar, jihoon_lab"},goto:"lab"'],
    ['노아 쪽에 가 보라고 한다. 대신 무슨 일이 있으면 바로 연락하라고.', '노아 쪽에 가 보라고 한다. 대신 무슨 일이 있으면 바로 연락하라고. ※ 선택 시 증거 +1', 'fx:{info:2,flag:"jihoon_noah"},goto:"noah"'],
    ['맞선다. 원을 키우지 않는다. 터질 거라면 작게 터지게 한다.', '맞선다. 원을 키우지 않는다. 터질 거라면 작게 터지게 한다. ※ 선택 시 증거 +1', 'fx:{int:2,charm:1,flag:"noah_enemy"},goto:"enemy"'],
  ].map(([before, after, tail]) => {
    const escapeKorean = value => [...value].map(char => {
      const point = char.codePointAt(0);
      if (point < 0x80) return char;
      return point <= 0xffff ? `\\u${point.toString(16).padStart(4, '0')}` : [...char].map(part => `\\u${part.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    }).join('');
    return [`text:"${escapeKorean(before)}",${tail}`, `text:"${escapeKorean(after)}",${tail}`];
  });
  const storyEvidenceHintsPatched = storyEvidenceHintPairs.every(([before, after]) => source.split(after).length - 1 === 1 && source.split(before).length - 1 === 0);
  const storyEvidenceHintsSupported = storyEvidenceHintPairs.every(([before, after]) => source.split(before).length - 1 + source.split(after).length - 1 === 1);
  const storyEvidenceHintsUpgradeable = storyEvidenceHintsSupported && !storyEvidenceHintsPatched && storyEvidenceHintPairs.some(([, after]) => source.includes(after));
  const epilogueHellEntryPatched = source.includes(HELL_EPILOGUE_PATCHED_ANCHOR);
  const epilogueHellEntrySupported = epilogueHellEntryPatched || source.split(HELL_EPILOGUE_ACTION_ROW).length - 1 === 1;
  const trainingEffects = readTrainingEffectProfile(source);
  const abilityActionOriginal = 'function be(e){return b(e.i,e)?e.i===r.T.LEAVE?1:0:3+(e.stats.str>=60?1:0)+(e.stats.str>=90?1:0)}';
  const abilityActionFixed = 'function be(e){return b(e.i,e)?e.i===r.T.LEAVE?1:0:50}';
  const abilityActionPatched = 'function be(e){if(b(e.i,e))return e.i===r.T.LEAVE?1:0;const t=Math.max(50,Math.min(300,e.stats.str??50));return 3+(t>=60?1:0)+(t>=90?1:0)+(t<=90?0:Math.floor((t-90)*45/210))}';
  const abilityStarsPatched = 'const n=a.next(),abilityStarBase=n<.15?1:n<.45?2:n<.75?3:n<.92?4:5,abilityProgress=Math.max(0,Math.min(1,((t.stats.int??50)-50)/250)),abilityShift=abilityProgress*(5-abilityStarBase),s=Math.min(5,abilityStarBase+Math.floor(abilityShift)+(abilityShift%1>0&&a.next()<abilityShift%1?1:0));';
  const abilityBuySlipPatched = "l=('buy'===a?(Math.min(M.slipCap,M.slipPerLiq*o/u)+(f?M.rivalSlip:0))/(1+5*Math.max(0,Math.min(1,((e.stats.info??50)-50)/250))):Math.min(M.slipCap,M.slipPerLiq*o/u)+(f?M.rivalSlip:0))";
  const abilityCoinRiskOriginal = `function kt(t,a,o){const i=k(t),s=r.ECON3.coins.custody[o],c=(i.coins??[]).filter(t=>t.custody===o).reduce((n,r)=>n+r.qty*et(a,r.id,t.i),0);if(c<=0)return 0;const l=.035*Math.max(0,Math.log10(c/1e8)),u=(i.coins??[]).reduce((n,r)=>n+r.qty*et(a,r.id,t.i),0)/Math.max(1,(0,n.netWorth)(t,a)),f=.15*Math.max(0,u-.3),h='hardware'===o?gt:null;if(h){const n=Math.min(h.per_cap??1/0,(h.per_month??s.per_month)*i.expo);return Math.min(.6,(h.base??s.base)+n+(l+f)*(h.size_k??1)+S(t,a)/(h.ti_div||2500))}return Math.min(.6,s.base+s.per_month*i.expo+l+f+S(t,a)/2500)}`;
  const abilityCoinRiskPrevious = abilityCoinRiskOriginal.replace('function kt(t,a,o){', "function kt(t,a,o){if('wallet'===o)return 0;");
  const abilityCoinRiskPatched = `function kt(t,a,o){const g=.2*(1-Math.max(0,Math.min(1,((t.stats.guts??50)-50)/250)));if(g<=0)return 0;const i=k(t),s=r.ECON3.coins.custody[o],c=(i.coins??[]).filter(t=>t.custody===o).reduce((n,r)=>n+r.qty*et(a,r.id,t.i),0);if(c<=0)return 0;const l=.035*Math.max(0,Math.log10(c/1e8)),u=(i.coins??[]).reduce((n,r)=>n+r.qty*et(a,r.id,t.i),0)/Math.max(1,(0,n.netWorth)(t,a)),f=.15*Math.max(0,u-.3),h='hardware'===o?gt:null;if(h){const n=Math.min(h.per_cap??1/0,(h.per_month??s.per_month)*i.expo);return Math.min(.6,(h.base??s.base)+n+(l+f)*(h.size_k??1)+S(t,a)/(h.ti_div||2500))*g}return Math.min(.6,s.base+s.per_month*i.expo+l+f+S(t,a)/2500)*g}`;
  const abilityCoinRiskPreviousEffect = abilityCoinRiskPatched.replace('const g=.2*(1-', 'const g=1-').replace('/250)));if', '/250));if');
  const abilityCoinEventOriginal = "d=f.events?.[c]??0;if(!(h.next()<kt(t,a,l)||d>0&&h.next()<d))continue;const m='exchange'===l?d>0?.9:h.uniform(.5,1):1;";
  const abilityCoinEventPatched = "d=f.events?.[c]??0,g=.2*(1-Math.max(0,Math.min(1,((t.stats.guts??50)-50)/250)));if(!(h.next()<kt(t,a,l)||d>0&&h.next()<d*g))continue;const m=('exchange'===l?d>0?.9:h.uniform(.5,1):1)*g;";
  const abilityCoinEventPreviousEffect = abilityCoinEventPatched.replace('g=.2*(1-', 'g=1-').replace('/250)));if', '/250));if');
  const abilityListingOriginal = "v*=1-(0,r.statBuff)(n,'net');const C=S>0&&n.appraised?.includes(D)?S:0,G=v;C&&(v*=1-C),A.push({key:D,region:p,type:u,name:N,price:v,rival:b,haggle:C,listPrice:G,";
  const abilityListingPatched = "v*=1-(0,r.statBuff)(n,'net');const C=S>0&&n.appraised?.includes(D)?S:0,G=v;C&&(v*=1-C),A.push({key:D,region:p,type:u,name:N,marketPrice:G/(1-(0,r.statBuff)(n,'net')),price:v,rival:b,haggle:C,listPrice:G,";
  const abilityBasisOriginal = 'basis:p.price,type:p.type';
  const abilityBasisPatched = 'basis:p.marketPrice??p.price,type:p.type';
  const abilityDisplayBranchesOriginal = [
    "'info'===e?(0,d.tr)(\"\\uC8FC\\uC2DD \\uB2E8\\uC18D \\uC704\\uD5D8 \\u2212{0}\",i(t,0))",
    "'int'===e?(0,d.tr)(\"\\uC0AC\\uC5C5 \\uB9E4\\uCD9C +{0}\",i(t))",
    "'str'===e?(0,d.tr)(\"\\uC721\\uC131 \\uB300\\uC131\\uACF5 +{0}p\",i(t))",
    "'charm'===e?(0,d.tr)(\"\\uBD80\\uB3D9\\uC0B0 \\uC6D4\\uC138 +{0}\",i(t))",
    "'net'===e?(0,d.tr)(\"\\uBD80\\uB3D9\\uC0B0 \\uB9E4\\uC785\\uAC00 \\u2212{0}\",i(t))",
    "(0,d.tr)(\"\\uC791\\uC804\\uC8FC \\uAC1C\\uBBF8\\uD138\\uAE30 \\u2212{0}\",i(t,0))",
  ].map(value => value.replace(/\\u([0-9A-F]{4})/g, (_match, code) => '\\u' + code.toLowerCase()));
  const abilityDisplayBranchesPatched = [
    "'info'===e?(0,d.tr)(\"\\uC8FC\\uC2DD \\uB2E8\\uC18D \\uC704\\uD5D8 \\u2212{0} \\u00B7 \\uB9E4\\uC218 \\uCDA9\\uACA9 \\uCD5C\\uB300 6\\uBC30 \\uC644\\uD654\",i(t,0))",
    "'int'===e?(0,d.tr)(\"\\uC0AC\\uC5C5 \\uB9E4\\uCD9C +{0} \\u00B7 5\\uC131 \\uC784\\uC6D0 \\uD655\\uB960\\uC0C1\\uC2B9\",i(t))",
    "'str'===e?(0,d.tr)(\"\\uB300\\uC131\\uACF5\\uB960 {0} \\u00B7 \\uC6D4 \\uD589\\uB3D9 \\uCD5C\\uB300 50\\uD68C\",(12+100*t).toFixed(0)+\"%\")",
    "'charm'===e?(0,d.tr)(\"\\uBD80\\uB3D9\\uC0B0 \\uC6D4\\uC138 +{0} \\u00B7 \\uCD5C\\uB300 10\\uBC30\",i(t))",
    "'net'===e?(0,d.tr)(\"\\uBD80\\uB3D9\\uC0B0 \\uB9E4\\uC785 \\uD560\\uC778 {0} \\u00B7 \\uC2DC\\uAC00 \\uD3C9\\uAC00\",i(t))",
    "(0,d.tr)(\"\\uC791\\uC804\\uC8FC \\uAC1C\\uBBF8\\uD138\\uAE30 \\u2212{0} \\u00B7 \\uCF54\\uC778 \\uC0AC\\uACE0\\u00B7\\uC190\\uC2E4 \\uAC10\\uC18C\",i(t,0))",
  ].map(value => value.replace(/\\u([0-9A-F]{4})/g, (_match, code) => '\\u' + code.toLowerCase()));
  const abilityDropdownParentOriginal = 'return(0,u.jsxs)(s.default,{children:[(0,u.jsxs)(r.default,{onPress:()=>i(!l),';
  const abilityDropdownParentPatched = 'return(0,u.jsxs)(s.default,{style:{position:\'relative\',zIndex:l?999:1,elevation:l?999:1},children:[(0,u.jsxs)(r.default,{onPress:()=>i(!l),';
  const abilityDropdownPopupOriginal = 'style:{position:\'absolute\',top:34,right:0,width:420,padding:12,gap:6,borderRadius:12,zIndex:20}';
  const abilityDropdownPopupPatched = 'style:{position:\'absolute\',top:34,right:0,width:420,padding:12,gap:6,borderRadius:12,zIndex:9999,elevation:9999}';
  const abilityDropdownHeaderOriginal = 'style:{flexDirection:\'row\',alignItems:\'center\',gap:16,paddingHorizontal:16,paddingVertical:8,borderRadius:14}';
  const abilityDropdownHeaderPatched = 'style:{position:\'relative\',zIndex:10000,elevation:10000,overflow:\'visible\',flexDirection:\'row\',alignItems:\'center\',gap:16,paddingHorizontal:16,paddingVertical:8,borderRadius:14}';
  const coinPrincipalCapOriginal = 'st={3:1e10,4:1e11};';
  const coinPrincipalCapLegacy = 'st={3:1e15,4:1e16};';
  const coinPrincipalCapPatched = 'st={3:1e17,4:1e18};';
  const coinPrincipalCapPatchedStatus = source.includes(coinPrincipalCapPatched);
  const coinPrincipalCapUpgradeable = source.includes(coinPrincipalCapLegacy);
  const coinPrincipalCapSupported = coinPrincipalCapPatchedStatus || coinPrincipalCapUpgradeable || source.split(coinPrincipalCapOriginal).length - 1 === 1;

  const mnaCompanyPatched = source.includes('.5*(e.capital-(e.adds??[]).reduce((t,e)=>t+e.a,0)),effect:');
  const mnaSupplierPatched = source.includes('price:1.5*(e.capital-(e.adds??[]).reduce((t,e)=>t+e.a,0))*y(t.i),effect:');
  const mnaCompanySupported = mnaCompanyPatched || (source.match(/\.5\*e\.capital,effect:/g) || []).length === 1;
  const mnaSupplierSupported = mnaSupplierPatched || (source.match(/price:1\.5\*e\.capital\*y\(t\.i\),effect:/g) || []).length === 1;
  const mnaPatched = mnaCompanyPatched && mnaSupplierPatched;
  const mnaSupported = mnaPatched || (mnaCompanySupported && mnaSupplierSupported);
  const mnaUpgradeable = mnaSupported && !mnaPatched;
  const stockHeatLevels = 'v=e=>e<20?0:e<45?1:e<75?2:3';
  const stockProbeParams = 'pFrom:45,pSpan:120';
  const stockHeatFormula = "d=(M.perLiq*o/s+(m&&h>M.concFrom?M.concBuy:0))/('buy'===a?M.buyHeatScale:M.sellHeatScale)*(O[n]??1)";
  const stockScales = source.match(/buyHeatScale:(\d+),sellHeatScale:(\d+)/);
  const stockPatched = source.includes(stockHeatLevels) && source.includes(stockProbeParams) && source.includes(stockHeatFormula)
    && stockScales?.[1] === '20' && stockScales?.[2] === '1000';
  const stockUpgradeable = source.includes(stockHeatLevels) && source.includes(stockProbeParams) && source.includes(stockHeatFormula) && !!stockScales;
  const stockSupported = stockPatched || stockUpgradeable
    || (source.includes(stockHeatLevels) && source.includes(stockProbeParams) && source.includes('perLiq*o/s+') && !source.includes('buyHeatScale:'));
  const buySlipOldFormula = "l=Math.min(M.slipCap,M.slipPerLiq*o/u)+(f?M.rivalSlip:0)";
  const buySlipNewFormula = "l=('buy'===a?(Math.min(M.slipCap,M.slipPerLiq*o/u)+(f?M.rivalSlip:0))/5:Math.min(M.slipCap,M.slipPerLiq*o/u)+(f?M.rivalSlip:0))";
  const buySlipPatched = source.includes(buySlipNewFormula);
  const buySlipSupported = buySlipPatched || source.split(buySlipOldFormula).length - 1 === 1;
  // Current builds may compute the maximum from stats rather than a fixed value.
  const trueEndingTargetsOriginal = 'hold_months:12,G4:{re:.1,biz:.1},G6:{re:.1,biz:.1},true4:{re:.05,biz:.1,biz_sectors:["ai_startup","robotics","fabless"]}}';
  const trueEndingTargets112Patched = 'hold_months:12,G4:{re:.1,biz:.1},G6:{re:.1,biz:.1},true4:{re:.005,biz:.01,biz_sectors:["ai_startup","robotics","fabless"]}}';
  const trueEndingTargets50Patched = 'hold_months:12,G4:{re:.1,biz:.1},G6:{re:.1,biz:.1},true4:{re:.002222222222222222,biz:.01,biz_sectors:["ai_startup","robotics","fabless"]}}';
  const trueEndingTargets30Patched = 'hold_months:12,G4:{re:.1,biz:.1},G6:{re:.1,biz:.1},true4:{re:.0013333333333333333,biz:.01,biz_sectors:["ai_startup","robotics","fabless"]}}';
  const trueEndingTargetsPatched = 'hold_months:12,G4:{re:.1,biz:.1},G6:{re:.1,biz:.1},true4:{re:.0013333333333333333,biz:.3333333333333333,biz_sectors:["ai_startup","robotics","fabless"]}}';
  const trueEndingTargetsFormulaOriginal = 'M=k*b.re,P=k*b.biz';
  const trueEndingTargetsFormulaPatched = "M='true4'===s?3e13:k*b.re,P='true4'===s?5*(l.ch4Snap?.entry??0):k*b.biz";
  const trueEndingTargetsFormulaPatchedStatus = source.includes(trueEndingTargetsFormulaPatched);
  const trueEndingTargets30PatchedStatus = source.includes(trueEndingTargets30Patched);
  const trueEndingTargets50PatchedStatus = source.includes(trueEndingTargets50Patched);
  const trueEndingTargets112PatchedStatus = source.includes(trueEndingTargets112Patched);
  const trueEndingTargetsPatchedStatus = source.includes(trueEndingTargetsPatched) && trueEndingTargetsFormulaPatchedStatus;
  const trueEndingTargetsUpgradeable = !trueEndingTargetsPatchedStatus && (trueEndingTargets30PatchedStatus || trueEndingTargets50PatchedStatus || trueEndingTargets112PatchedStatus || source.split(trueEndingTargetsOriginal).length - 1 === 1) && (trueEndingTargetsFormulaPatchedStatus || source.split(trueEndingTargetsFormulaOriginal).length - 1 === 1);
  const trueEndingTargetsSupported = trueEndingTargetsPatchedStatus || trueEndingTargetsUpgradeable;
  const offlineSlotsPatched = source.includes("R90_OFFLINE_KEY='return1990.offlineSlots.v1'");
  const offlineHellSlotsPatched = source.includes('parkHell:async(e,t,r,n,a)=>') && source.includes('if(o.local){const s=R90_READ();s[String(e)]=JSON.parse(JSON.stringify(l));if(!R90_WRITE(s))return!1}');
  const offlineSeasonRanksPatched = source.includes('return1990.localSeasonRanks.v1') && source.includes('rank_submit_local');
  const offlineSeasonRankSyntaxBroken = source.includes('return i()}}},bn={girlTime:');
  const offlineSlotsNeedsUpdate = offlineSlotsPatched && (source.includes('game_month:t.state.i??0') || source.includes('park:async(t,n)=>') || source.includes("onPress:()=>x({kind:'pick',slot:h})") || !offlineHellSlotsPatched || !offlineSeasonRanksPatched || offlineSeasonRankSyntaxBroken);
  const offlineSlotsSupported = offlineSlotsPatched || (source.includes('$r=(0,c.useCallback)(async()=>{') && source.includes('Vr=async()=>{') && source.includes("slot.swap") && source.includes("slot.park") && !!offlineSlotParkMethodStart(source) && source.includes(',startJh:async()=>'));
  const walletRiskOriginal = 'function kt(t,a,o){';
  const walletRiskPatched = "function kt(t,a,o){if('wallet'===o)return 0;";
  const walletRiskZeroPatched = source.includes(walletRiskPatched);
  const walletRiskZeroSupported = walletRiskZeroPatched || source.split(walletRiskOriginal).length - 1 === 1;
  const execStarsOriginal = 'const n=a.next(),s=n<.15?1:n<.45?2:n<.75?3:n<.92?4:5;';
  const execStarsPatched = 'const n=a.next(),s=5;';
  const execFiveStarPatched = source.includes(execStarsPatched);
  const execFiveStarSupported = execFiveStarPatched || source.split(execStarsOriginal).length - 1 === 1;
  const abilityStarsSupported = source.includes(abilityStarsPatched) || source.split(execStarsOriginal).length - 1 === 1 || source.split(execStarsPatched).length - 1 === 1;
  const abilityBuySlipSupported = source.includes(abilityBuySlipPatched) || source.split(buySlipOldFormula).length - 1 === 1 || source.split(buySlipNewFormula).length - 1 === 1;
  const abilityActionPatchedStatus = source.includes(abilityActionPatched);
  const abilityCoinRiskPatchedStatus = source.includes(abilityCoinRiskPatched);
  const abilityCoinEventPatchedStatus = source.includes(abilityCoinEventPatched);
  const abilityPropertyPricePatchedStatus = source.includes(abilityListingPatched) && source.includes(abilityBasisPatched);
  const abilityDisplayPatchedStatus = abilityDisplayBranchesPatched.every(branch => source.includes(branch));
  const abilityDropdownParts = [[abilityDropdownParentOriginal, abilityDropdownParentPatched], [abilityDropdownPopupOriginal, abilityDropdownPopupPatched], [abilityDropdownHeaderOriginal, abilityDropdownHeaderPatched]];
  const abilityDropdownSupported = abilityDropdownParts.every(([original, patched]) => source.split(original).length - 1 + source.split(patched).length - 1 === 1);
  const abilityDropdownPatchedStatus = abilityDropdownParts.every(([, patched]) => source.includes(patched));
  const abilityDropdownUpgradeable = abilityDropdownSupported && !abilityDropdownPatchedStatus && abilityDropdownParts.some(([original, patched]) => source.includes(patched));
  const trainingEffectsPatchedStatus = trainingEffects.patched && abilityActionPatchedStatus && abilityStarsSupported && source.includes(abilityStarsPatched) && abilityBuySlipSupported && source.includes(abilityBuySlipPatched) && abilityCoinRiskPatchedStatus && abilityCoinEventPatchedStatus && abilityPropertyPricePatchedStatus && abilityDisplayPatchedStatus;
  const trainingEffectsUpgradeable = trainingEffects.supported && !trainingEffectsPatchedStatus
    && (source.includes(abilityActionOriginal) || source.includes(abilityActionFixed) || abilityActionPatchedStatus)
    && (source.includes(execStarsOriginal) || source.includes(execStarsPatched) || source.includes(abilityStarsPatched))
    && (source.includes(buySlipOldFormula) || source.includes(buySlipNewFormula) || source.includes(abilityBuySlipPatched))
    && (source.includes(abilityCoinRiskOriginal) || source.includes(abilityCoinRiskPrevious) || source.includes(abilityCoinRiskPreviousEffect) || abilityCoinRiskPatchedStatus)
    && (source.includes(abilityCoinEventOriginal) || source.includes(abilityCoinEventPreviousEffect) || abilityCoinEventPatchedStatus)
    && (source.includes(abilityListingOriginal) || abilityPropertyPricePatchedStatus)
    && (source.includes(abilityBasisOriginal) || abilityPropertyPricePatchedStatus)
    && (abilityDisplayBranchesOriginal.every(branch => source.includes(branch)) || abilityDisplayPatchedStatus);
  const trainingEffectsStatus = { ...trainingEffects, patched: trainingEffectsPatchedStatus, upgradeable: trainingEffectsUpgradeable, restoreable: trainingEffectsPatchedStatus || trainingEffectsUpgradeable };
  const actionMatch = [...source.matchAll(/function be\(e\)\{return b\(e\.i,e\)\?e\.i===r\.T\.LEAVE\?1:0:([^}]+)\}/g)];
  const actionRule = actionMatch.length === 1 ? actionMatch[0][0] : null;
  const actionMaxMatch = actionRule?.match(/:(20|30|50)\}$/) || null;
  return {
    archivePath, header, dataStart, entry, entryPath: found.fullName, source, payload,
    mnaPatched, mnaSupported, mnaUpgradeable, stockPatched, stockSupported, stockUpgradeable,
    buySlipPatched, buySlipSupported, buySlipOldFormula, buySlipNewFormula,
    trainingEffects: trainingEffectsStatus, trainingEffectsUpgradeable, abilityActionOriginal, abilityActionFixed, abilityActionPatched, abilityStarsPatched, abilityBuySlipPatched, abilityCoinRiskOriginal, abilityCoinRiskPrevious, abilityCoinRiskPreviousEffect, abilityCoinRiskPatched, abilityCoinEventOriginal, abilityCoinEventPreviousEffect, abilityCoinEventPatched, abilityListingOriginal, abilityListingPatched, abilityBasisOriginal, abilityBasisPatched, abilityPropertyPricePatchedStatus, abilityDisplayBranchesOriginal, abilityDisplayBranchesPatched, abilityDropdownParentOriginal, abilityDropdownParentPatched, abilityDropdownPopupOriginal, abilityDropdownPopupPatched, abilityDropdownHeaderOriginal, abilityDropdownHeaderPatched, abilityDisplayPatchedStatus, abilityDropdownPatchedStatus, abilityDropdownSupported, abilityDropdownUpgradeable, abilityDropdownParts, coinPrincipalCapPatchedStatus, coinPrincipalCapUpgradeable, coinPrincipalCapSupported, coinPrincipalCapOriginal, coinPrincipalCapLegacy, coinPrincipalCapPatched,
    execFiveStarPatched, execFiveStarSupported, execStarsOriginal, execStarsPatched,
    walletRiskZeroPatched, walletRiskZeroSupported, walletRiskOriginal, walletRiskPatched,
    offlineSlotsPatched, offlineSlotsSupported, offlineSlotsNeedsUpdate, offlineHellSlotsPatched, offlineSeasonRanksPatched,
    storyEvidenceHintPairs, storyEvidenceHintsPatched, storyEvidenceHintsSupported, storyEvidenceHintsUpgradeable,
    epilogueHellEntryPatched, epilogueHellEntrySupported,
    trueEndingTargetsPatchedStatus, trueEndingTargets30PatchedStatus, trueEndingTargets50PatchedStatus, trueEndingTargets112PatchedStatus, trueEndingTargetsFormulaPatchedStatus, trueEndingTargetsFormulaOriginal, trueEndingTargetsFormulaPatched, trueEndingTargetsUpgradeable, trueEndingTargetsSupported, trueEndingTargetsOriginal, trueEndingTargetsPatched, trueEndingTargets30Patched, trueEndingTargets50Patched, trueEndingTargets112Patched,
    actionMax: actionMaxMatch ? Number(actionMaxMatch[1]) : null,
    actionMaxSupported: actionMatch.length === 1,
    actionRule,
  };
}

function applyActionMaxPatch(gameDir, requestedMax) {
  const max = Number(requestedMax);
  if (![20, 30, 50].includes(max)) throw new Error('최대 행동 수는 20, 30, 50 중에서 선택해 주세요.');
  const info = readGamePatchStatus(gameDir);
  if (!info.actionMaxSupported) throw new Error('이 게임 버전의 월별 행동 초기화 코드는 아직 지원하지 않습니다.');
  if (info.actionMax === max) return { alreadyPatched: true, gameDir, archivePath: info.archivePath, actionMax: max };
  if (gameIsRunning()) throw new Error('게임이 실행 중입니다. 저장한 뒤 종료하고 다시 적용해 주세요.');
  if (!info.actionRule || (info.source.split(info.actionRule).length - 1) !== 1) throw new Error('월별 행동 초기화 코드를 정확히 하나 찾지 못했습니다.');
  const newRule = info.actionRule.replace(
    /^(function be\(e\)\{return b\(e\.i,e\)\?e\.i===r\.T\.LEAVE\?1:0:)[^}]+(?=})/,
    (_match, prefix) => prefix + max,
  );
  if (newRule === info.actionRule) throw new Error('월별 행동 초기화 규칙을 안전하게 변경하지 못했습니다.');
  const patchedSource = info.source.replace(info.actionRule, newRule);
  return { ...writeArchiveEntryPatch(info, gameDir, patchedSource), actionMax: max };
}

const CAP_RULES_ORIGINAL = '$={floor:15e8,a:3e10,cap:5e11},Y={1:$,2:{floor:r.ECON2.ch_limit.floor,a:r.ECON2.ch_limit.A,cap:r.ECON2.ch_limit.cap},3:{floor:r.ECON3.ch_limit.floor,a:r.ECON3.ch_limit.A,cap:r.ECON3.ch_limit.cap},4:{floor:0,a:r.ECON4.ch_limit.A,cap:r.ECON4.ch_limit.cap},5:{floor:0,a:r.ECON4.ch5_limit.A,cap:1/0}},Q=';
const CAP_RULES_PATCHED = '$={floor:15e8,a:3e10,cap:5e13},Y={1:$,2:{floor:r.ECON2.ch_limit.floor,a:r.ECON2.ch_limit.A,cap:r.ECON2.ch_limit.cap*100},3:{floor:r.ECON3.ch_limit.floor,a:r.ECON3.ch_limit.A,cap:r.ECON3.ch_limit.cap*100},4:{floor:0,a:r.ECON4.ch_limit.A,cap:r.ECON4.ch_limit.cap*100},5:{floor:0,a:r.ECON4.ch5_limit.A,cap:1/0}},Q=';
const CAP_RULES_PATCHED_10000 = '$={floor:15e8,a:3e10,cap:5e15},Y={1:$,2:{floor:r.ECON2.ch_limit.floor,a:r.ECON2.ch_limit.A,cap:r.ECON2.ch_limit.cap*10000},3:{floor:r.ECON3.ch_limit.floor,a:r.ECON3.ch_limit.A,cap:r.ECON3.ch_limit.cap*10000},4:{floor:0,a:r.ECON4.ch_limit.A,cap:r.ECON4.ch_limit.cap*10000},5:{floor:0,a:r.ECON4.ch5_limit.A,cap:1/0}},Q=';
const ENTRY_CAP_ORIGINAL = 'he={2:1e11,3:3e12,4:r.ECON4.ch_limit.entry_cap};';
const ENTRY_CAP_PATCHED = 'he={2:1e13,3:3e14,4:r.ECON4.ch_limit.entry_cap*100};';
const ENTRY_CAP_PATCHED_10000 = 'he={2:1e15,3:3e16,4:r.ECON4.ch_limit.entry_cap*10000};';

function readAssetCapPatchStatus(gameDir, info = readGamePatchStatus(gameDir)) {
  const source = info.source;
  const markers100 = [CAP_RULES_PATCHED, ENTRY_CAP_PATCHED, 'r.ECON4.ch_limit.ep_entry_cap*100)', 'cap:2e14}', 'entryCap:1e14,g3Min:', 'cap:2e15}'];
  const markers10000 = [CAP_RULES_PATCHED_10000, ENTRY_CAP_PATCHED_10000, 'r.ECON4.ch_limit.ep_entry_cap*10000)', 'cap:2e16}', 'entryCap:1e16,g3Min:', 'cap:2e17}'];
  const originals = [CAP_RULES_ORIGINAL, ENTRY_CAP_ORIGINAL, 'r.ECON4.ch_limit.ep_entry_cap)', 'cap:2e12}', 'entryCap:1e12,g3Min:', 'cap:2e13}'];
  const patched100 = markers100.every(marker => source.includes(marker));
  const patched10000 = markers10000.every(marker => source.includes(marker));
  const supported = patched100 || patched10000 || originals.every(marker => source.includes(marker));
  return { ...info, capPatched: patched10000, capPatched100: patched100, capSupported: supported };
}

function readWindowPatchStatus(gameDir) {
  const info = readArchiveEntry(gameDir, 'main.js', '이 게임 버전에서 창 모드 설정 코드를 찾지 못했습니다.');
  const marker = "const WINDOW_STATE_FILE = path.join(app.getPath('userData'), 'window-state.json');";
  const patched = info.source.includes(marker)
    && info.source.includes('fullscreen: readFullscreenPreference(),')
    && info.source.includes("win.on('leave-full-screen', () => saveFullscreenPreference(false))");
  const supported = patched || (info.source.includes('show: false, fullscreen: true,') && info.source.includes('function createWindow() {'));
  return { ...info, windowPatched: patched, windowSupported: supported };
}

function makeGamePatchBackup(archivePath) {
  const backupDir = path.join(BACKUP_DIR, 'game-patch');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destination = path.join(backupDir, `${stamp}-app.asar`);
  fs.copyFileSync(archivePath, destination, fs.constants.COPYFILE_EXCL);
  return destination;
}

function readOriginalBackupEntry(gameDir, target) {
  const backupDir = path.join(BACKUP_DIR, 'game-patch');
  let names = [];
  try { names = fs.readdirSync(backupDir).filter(name => /^\d{4}-\d{2}-\d{2}T.*-app\.asar$/.test(name)).sort(); } catch {}
  if (!names.length) throw new Error('복구에 필요한 원본 백업을 찾지 못했습니다.');
  const backupPath = path.join(backupDir, names[0]);
  const archive = fs.readFileSync(backupPath);
  const jsonSize = archive.readUInt32LE(12);
  const header = JSON.parse(archive.subarray(16, 16 + jsonSize).toString('utf8'));
  const found = findArchiveEntry(header.files, target);
  if (!found) throw new Error('원본 백업에서 해당 게임 코드를 찾지 못했습니다.');
  const dataStart = 8 + archive.readUInt32LE(4);
  const entry = found.entry;
  const payload = archive.subarray(dataStart + Number(entry.offset), dataStart + Number(entry.offset) + entry.size);
  if (entry.integrity?.hash && entry.integrity.hash !== crypto.createHash('sha256').update(payload).digest('hex')) throw new Error('원본 백업 무결성 확인에 실패했습니다.');
  return { backupPath, entryPath: found.fullName, source: payload.toString('utf8') };
}

function writeArchiveEntryPatch(info, gameDir, patchedSource) {
  const newPayload = Buffer.from(patchedSource, 'utf8');
  const oldOffset = Number(info.entry.offset);
  const oldSize = info.entry.size;
  const delta = newPayload.length - oldSize;
  const archive = fs.readFileSync(info.archivePath);
  const oldData = archive.subarray(info.dataStart);
  const newData = Buffer.concat([oldData.subarray(0, oldOffset), newPayload, oldData.subarray(oldOffset + oldSize)]);

  function shiftEntries(files) {
    for (const entry of Object.values(files || {})) {
      if (entry.files) shiftEntries(entry.files);
      else if (entry.offset != null && entry !== info.entry && Number(entry.offset) > oldOffset) entry.offset = String(Number(entry.offset) + delta);
    }
  }
  shiftEntries(info.header.files);
  info.entry.size = newPayload.length;
  const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
  info.entry.integrity.hash = sha256(newPayload);
  info.entry.integrity.blocks = [];
  const blockSize = info.entry.integrity.blockSize || 4194304;
  for (let offset = 0; offset < newPayload.length; offset += blockSize) info.entry.integrity.blocks.push(sha256(newPayload.subarray(offset, Math.min(newPayload.length, offset + blockSize))));

  const headerBytes = Buffer.from(JSON.stringify(info.header), 'utf8');
  const out = Buffer.alloc(16 + headerBytes.length + newData.length);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerBytes.length + 8, 4);
  out.writeUInt32LE(headerBytes.length + 4, 8);
  out.writeUInt32LE(headerBytes.length, 12);
  headerBytes.copy(out, 16);
  newData.copy(out, 16 + headerBytes.length);

  const backup = makeGamePatchBackup(info.archivePath);
  const temp = `${info.archivePath}.save-editor.tmp`;
  try {
    fs.writeFileSync(temp, out, { flag: 'wx' });
    fs.renameSync(temp, info.archivePath);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
  return { alreadyPatched: false, gameDir, archivePath: info.archivePath, backup };
}

function applyCoinPrincipalCapPatch(gameDir) {
  const info = readGamePatchStatus(gameDir);
  if (info.coinPrincipalCapPatchedStatus) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (!info.coinPrincipalCapSupported) throw new Error('이 게임 버전의 코인 장별 보유 원금 한도를 아직 지원하지 않습니다.');
  if (gameIsRunning()) throw new Error('게임 실행 중에는 적용할 수 없습니다. 저장한 뒤 게임을 종료해 주세요.');
  const current = info.coinPrincipalCapUpgradeable ? info.coinPrincipalCapLegacy : info.coinPrincipalCapOriginal;
  if (info.source.split(current).length - 1 !== 1) throw new Error('코인 장별 보유 원금 한도를 정확히 하나 찾지 못했습니다.');
  return writeArchiveEntryPatch(info, gameDir, info.source.replace(current, info.coinPrincipalCapPatched));
}

function applyAbilityEffectSource(info) {
  if (!info.trainingEffects.supported || !info.trainingEffectsUpgradeable) throw new Error('이 게임 버전의 능력치 효과 계산식을 아직 지원하지 않습니다.');
  let patchedSource = info.source;
  const replaceUnique = (currentOptions, replacement, label) => {
    const matches = [...new Set(currentOptions)].filter(value => value && patchedSource.split(value).length - 1 === 1);
    if (matches.length !== 1) throw new Error(`${label} 코드를 정확히 하나 찾지 못했습니다.`);
    patchedSource = patchedSource.replace(matches[0], replacement);
  };
  replaceUnique([info.trainingEffects.profile], info.trainingEffects.patchedProfile, '능력치 설명');
  replaceUnique([info.abilityActionOriginal, info.abilityActionFixed, info.abilityActionPatched], info.abilityActionPatched, '체력별 행동 수');
  replaceUnique([info.execStarsOriginal, info.execStarsPatched, info.abilityStarsPatched], info.abilityStarsPatched, '지력별 임원 별점');
  replaceUnique([info.buySlipOldFormula, info.buySlipNewFormula, info.abilityBuySlipPatched], info.abilityBuySlipPatched, '정보력별 매수 충격');
  replaceUnique([info.abilityCoinRiskOriginal, info.abilityCoinRiskPrevious, info.abilityCoinRiskPreviousEffect, info.abilityCoinRiskPatched], info.abilityCoinRiskPatched, '담력별 코인 사고 위험');
  replaceUnique([info.abilityCoinEventOriginal, info.abilityCoinEventPreviousEffect, info.abilityCoinEventPatched], info.abilityCoinEventPatched, '담력별 고정 사고 위험');
  replaceUnique([info.abilityListingOriginal, info.abilityListingPatched], info.abilityListingPatched, '인맥별 매물 평가액');
  replaceUnique([info.abilityBasisOriginal, info.abilityBasisPatched], info.abilityBasisPatched, '인맥별 매입 후 자산 평가');
  for (let index = 0; index < info.abilityDisplayBranchesOriginal.length; index++) {
    replaceUnique([info.abilityDisplayBranchesOriginal[index], info.abilityDisplayBranchesPatched[index]], info.abilityDisplayBranchesPatched[index], '능력치 효과 설명');
  }
  return patchedSource;
}

function applyTrainingEffectsPatch(gameDir) {
  const info = readGamePatchStatus(gameDir);
  if (info.trainingEffects.patched) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (gameIsRunning()) throw new Error('게임 실행 중에는 적용할 수 없습니다. 저장한 뒤 게임을 종료해 주세요.');
  return writeArchiveEntryPatch(info, gameDir, applyAbilityEffectSource(info));
}

function applyCoinRiskDropdownPatch(gameDir) {
  const info = readGamePatchStatus(gameDir);
  if (info.abilityDropdownPatchedStatus) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (!info.abilityDropdownSupported) throw new Error('이 게임 버전의 코인 사고 안내창 코드를 아직 지원하지 않습니다.');
  if (gameIsRunning()) throw new Error('게임 실행 중에는 적용할 수 없습니다. 저장한 뒤 게임을 종료해 주세요.');
  let patchedSource = info.source;
  for (const [current, replacement, label] of [
    [info.abilityDropdownParentOriginal, info.abilityDropdownParentPatched, '코인 사고 안내창 위치'],
    [info.abilityDropdownPopupOriginal, info.abilityDropdownPopupPatched, '코인 사고 안내창 겹침 순서'],
    [info.abilityDropdownHeaderOriginal, info.abilityDropdownHeaderPatched, '코인 화면 안내창 표시 영역'],
  ]) {
    if (patchedSource.split(current).length - 1 !== 1 && patchedSource.split(replacement).length - 1 !== 1) throw new Error(`${label} 코드를 정확히 하나 찾지 못했습니다.`);
    patchedSource = patchedSource.replace(current, replacement);
  }
  return writeArchiveEntryPatch(info, gameDir, patchedSource);
}

function applyTrueEndingTargetsPatch(gameDir) {
  const info = readGamePatchStatus(gameDir);
  if (info.trueEndingTargetsPatchedStatus) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (!info.trueEndingTargetsSupported) throw new Error('이 게임 버전의 진 엔딩 자산 조건을 아직 지원하지 않습니다.');
  if (gameIsRunning()) throw new Error('게임 실행 중에는 적용할 수 없습니다. 저장한 뒤 게임을 종료해 주세요.');
  const current = info.trueEndingTargets30PatchedStatus ? info.trueEndingTargets30Patched : info.trueEndingTargets50PatchedStatus ? info.trueEndingTargets50Patched : info.trueEndingTargets112PatchedStatus ? info.trueEndingTargets112Patched : info.trueEndingTargetsOriginal;
  if (info.source.split(current).length - 1 !== 1) throw new Error('진 엔딩 자산 조건을 정확히 하나 찾지 못했습니다.');
  let patchedSource = info.source.replace(current, info.trueEndingTargetsPatched);
  if (!info.trueEndingTargetsFormulaPatchedStatus) {
    if (patchedSource.split(info.trueEndingTargetsFormulaOriginal).length - 1 !== 1) throw new Error('진 엔딩 조건 계산식을 정확히 하나 찾지 못했습니다.');
    patchedSource = patchedSource.replace(info.trueEndingTargetsFormulaOriginal, info.trueEndingTargetsFormulaPatched);
  }
  return writeArchiveEntryPatch(info, gameDir, patchedSource);
}

function scopedSourceRegion(source, scopeStart, scopeEnd, regionStart, regionEnd, label) {
  const scopeA = scopeStart ? source.indexOf(scopeStart) : 0;
  if (scopeA < 0 || (scopeStart && source.indexOf(scopeStart, scopeA + scopeStart.length) !== -1)) throw new Error(`${label} 범위를 찾지 못했습니다.`);
  const scopeB = scopeEnd ? source.indexOf(scopeEnd, scopeA + scopeStart.length) : source.length;
  if (scopeB < 0 || (scopeEnd && source.indexOf(scopeEnd, scopeB + scopeEnd.length) !== -1)) throw new Error(`${label} 범위를 정확히 하나 찾지 못했습니다.`);
  const a = source.indexOf(regionStart, scopeA);
  const b = a < 0 ? -1 : source.indexOf(regionEnd, a + regionStart.length);
  if (a < 0 || b < 0 || a >= scopeB || b > scopeB || source.indexOf(regionStart, a + regionStart.length) < scopeB && source.indexOf(regionStart, a + regionStart.length) >= 0) throw new Error(`${label} 코드를 정확히 하나 찾지 못했습니다.`);
  return { a, b, text: source.slice(a, b) };
}

function replaceOfflineSlotRegion(source, scopeStart, scopeEnd, regionStart, regionEnd, replacement, label) {
  const { a, b } = scopedSourceRegion(source, scopeStart, scopeEnd, regionStart, regionEnd, label);
  return source.slice(0, a) + replacement + source.slice(b);
}

function restoreOfflineSlotRegion(source, original, currentStart, currentEnd, originalStart, originalEnd, label, currentScopeStart = '', currentScopeEnd = '', originalScopeStart = currentScopeStart, originalScopeEnd = currentScopeEnd) {
  const current = scopedSourceRegion(source, currentScopeStart, currentScopeEnd, currentStart, currentEnd, label);
  const prior = scopedSourceRegion(original, originalScopeStart, originalScopeEnd, originalStart, originalEnd, label);
  return source.slice(0, current.a) + prior.text + source.slice(current.b);
}

function escapeBundleText(value) {
  return Array.from(value).map(character => {
    const code = character.codePointAt(0);
    if (code < 128) return character;
    if (code <= 255) return String.fromCharCode(92) + 'x' + code.toString(16).padStart(2, '0');
    return String.fromCharCode(92) + 'u' + code.toString(16).padStart(4, '0');
  }).join('');
}

function replaceOfflineSlotsText(source, reverse = false) {
  const pairs = [
    ['\ud558\ub358 \uc9c4\ud589\uae4c\uc9c0 \ucd5c\ub300 3\uac1c. \ubcf4\uad00\ud55c \uc9c4\ud589\uc740 \uc11c\ubc84\uc5d0 \uc788\uc5b4\uc11c \uc5b8\uc81c\ub4e0 \ubc14\uafd4 \uae38 \uc218 \uc788\uc5b4\uc694. \uace8\ub4dc\u00b7\uc870\uac01\u00b7\uc5d4\ub529 \ub3c4\uac10\uc740 \uacc4\uc815\uc5d0 \ub0a8\uc544\uc694.', '\ud558\ub358 \uc9c4\ud589\uae4c\uc9c0 \ucd5c\ub300 3\uac1c. \uc624\ud504\ub77c\uc778 \ubcf4\uad00 \uc9c4\ud589\uc740 \uc774 PC\uc5d0 \uc800\uc7a5\ub418\uace0, \uc11c\ubc84 \uc2ac\ub86f\uc740 \uc5f0\uacb0\ud574\uc57c \uc774\uc6a9\ud560 \uc218 \uc788\uc5b4\uc694. \uace8\ub4dc\u00b7\uc870\uac01\u00b7\uc5d4\ub529 \ub3c4\uac10\uc740 \uacc4\uc815\uc5d0 \ub0a8\uc544\uc694.'],
    ['Up to 3 including your current game. Stored games live on the server, so you can swap any time. Gold, shards and your ending collection stay with your account.', 'Up to 3 including your current game. Offline slots stay on this PC; server slots need a connection. Gold, shards and your ending collection stay with your account.'],
    ['\uc9c0\uae08 \uc9c4\ud589\uc744 \ubcf4\uad00\ud558\uace0 \ub2e4\ub978 \uc7a5\uc744 \ucc98\uc74c\ubd80\ud130 \u2014 \uc5b8\uc81c\ub4e0 \ub2e4\uc2dc \ubc14\uafc0 \uc218 \uc788\uc5b4\uc694', '\ud604\uc7ac \uc9c4\ud589\uc744 \uc2ac\ub86f\uc5d0 \ubcf4\uad00\ud558\uace0 \uacc4\uc18d\ud560 \uc218 \uc788\uc5b4\uc694. \uc2ac\ub86f\uc744 \ubc14\uafb8\uba74 \uc9c4\ud589\uc774 \uc11c\ub85c \uad50\ud658\ub3fc\uc694.'],
    ['\uc9c0\uae08 \uc9c4\ud589\uc744 \uc5ec\uae30 \ubcf4\uad00\ud558\uace0 \uc0c8\ub85c \uc2dc\uc791', '\uc9c0\uae08 \uc9c4\ud589\uc744 \uc5ec\uae30\uc5d0 \ubcf4\uad00\ud558\uace0 \uacc4\uc18d \uc9c4\ud589'],
  ];
  for (const [oldText, newText] of pairs) {
    const before = escapeBundleText(reverse ? newText : oldText);
    const after = escapeBundleText(reverse ? oldText : newText);
    if (source.includes(before)) source = source.split(before).join(after);
  }
  return source;
}

function replaceOfflineSlotsUi(source, reverse = false) {
  const oldHandler = "onPress:()=>x({kind:'pick',slot:h})";
  const newHandler = 'onPress:async()=>{const l=h;await e.slots.park(l)&&(g?.(),a())}';
  const oldLabel = '(0,t.tr)("' + escapeBundleText('\ubcf4\uad00\ud558\uace0 \uc0c8\ub85c') + '")';
  const newLabel = '(0,t.tr)("' + escapeBundleText('\ubcf4\uad00') + '")';
  const beforeHandler = reverse ? newHandler : oldHandler;
  const afterHandler = reverse ? oldHandler : newHandler;
  const beforeLabel = reverse ? newLabel : oldLabel;
  const afterLabel = reverse ? oldLabel : newLabel;
  if (source.split(beforeHandler).length - 1 === 0 && source.includes(afterHandler)) return source;
  if (source.split(beforeHandler).length - 1 !== 1) throw new Error('빈 슬롯 보관 버튼을 정확히 하나 찾지 못했습니다.');
  const handlerAt = source.indexOf(beforeHandler);
  const labelAt = source.indexOf(beforeLabel, handlerAt);
  if (labelAt < 0 || source.indexOf(beforeLabel, labelAt + beforeLabel.length) >= 0) throw new Error('빈 슬롯 보관 버튼 문구를 찾지 못했습니다.');
  source = source.slice(0, labelAt) + afterLabel + source.slice(labelAt + beforeLabel.length);
  return source.replace(beforeHandler, afterHandler);
}

function offlineSlotsSaveOnlyMethod() {
  const conflict = escapeBundleText('\uc11c\ubc84 \uc9c4\ud589\uc774 \ubc14\uafb8\uc5c8\uc5b4\uc694. \uc7a0\uc2dc \ub4a4 \ub2e4\uc2dc \ud574 \uc8fc\uc138\uc694');
  const saved = escapeBundleText('{0}\ubc88 \uc2ac\ub86f\uc5d0 \ubcf4\uad00\ud588\uc5b4\uc694. \uc774\uc5b4\uc11c \uc9c4\ud589\ud569\ub2c8\ub2e4.');
  return `park:async(t)=>{if(jr)return!1;Fr(!0);try{let o=await Vr();if(!o)return!1;if(o.local){const s=R90_READ();s[String(t)]=JSON.parse(JSON.stringify(Qt.current));if(!R90_WRITE(s))return!1}else{let s=await zr('slot.park',{slot:t,rev:o.rev,chapter:z(Qt.current.state)},o.c);if(s.ok&&s.conflict&&Le.current?.id===o.c.id){if(o=await Vr(),!o)return!1;s=await zr('slot.park',{slot:t,rev:o.rev,chapter:z(Qt.current.state)},o.c)}if(!s.ok||s.conflict||Le.current?.id!==o.c.id)return We(s.ok?(0,_.tr)("${conflict}"):s.error,'warn'),!1}return We((0,_.tr)("${saved}",t)),y.track('slot_park',{slot:t,ch:z(Qt.current.state)}),await $r(),!0}finally{Fr(!1)}}`;
}

function offlineHellSlotsSaveOnlyMethod() {
  const conflict = escapeBundleText('\uc11c\ubc84 \uc9c4\ud589\uc774 \ubc14\uafb8\uc5c8\uc5b4\uc694. \uc7a0\uc2dc \ub4a4 \ub2e4\uc2dc \ud574 \uc8fc\uc138\uc694');
  const saved = escapeBundleText('{0}\ubc88 \uc2ac\ub86f\uc5d0 \ud5ec {1}\uc7a5 {2} \uc2dc\uc791 \uc9c4\ud589\uc744 \ubcf4\uad00\ud588\uc5b4\uc694.');
  return `parkHell:async(e,t,r,n,a)=>{if(jr)return!1;const o=Qt.current.book??N();if(!je('ch'+t))return We((0,_.tr)('\uc774 \ucc55\ud130\ub97c \uba3c\uc800 \uc9c4\ud589\ud574 \uc8fc\uc138\uc694'),'warn'),!1;if(r>S.hellOpenLv(o.hell,t,ae(o,t)))return We((0,_.tr)('\uc544\uc9c1 \uc5f4\ub9ac\uc9c0 \uc54a\uc740 \ud5ec \ub2e8\uacc4\uc785\ub2c8\ub2e4.'),'warn'),!1;const l=tn(t,r,n,a);Fr(!0);try{let o=await Vr();if(!o)return!1;if(o.local){const s=R90_READ();s[String(e)]=JSON.parse(JSON.stringify(l));if(!R90_WRITE(s))return!1}else{let s=await zr('slot.park',{slot:e,rev:o.rev,chapter:z(Qt.current.state)},o.c);if(s.ok&&s.conflict&&Le.current?.id===o.c.id){if(o=await Vr(),!o)return!1;s=await zr('slot.park',{slot:e,rev:o.rev,chapter:z(Qt.current.state)},o.c)}if(!s.ok||s.conflict||Le.current?.id!==o.c.id)return We(s.ok?(0,_.tr)(\"${conflict}\"):s.error,'warn'),!1}return We((0,_.tr)(\"${saved}\",e,t,r)),y.track('slot_park',{slot:e,ch:z(Qt.current.state),hell:{chapter:t,level:r}}),setTimeout(()=>{Qt.current=l,y(l)},0),await $r(),!0}finally{Fr(!1)}}`;
}

function offlineSeasonRankTopMethod() {
  return `top:async(e,t)=>{const r=await ne(()=>p.call('rank.top',{chapter:e,sv:1,...t?{season:t}:{}},Le.current)),n='return1990.localSeasonRanks.v1';let o={};try{o=JSON.parse(localStorage.getItem(n)||'{}')}catch{};if(r.ok){if(r.seasons?.length)o.seasons=r.seasons;else if(r.season&&!o.seasons?.length)o.seasons=[r.season];o.targets??={};o.targets[String(e)]=t||r.season?.id||o.seasons?.[0]?.id||'s5';try{localStorage.setItem(n,JSON.stringify(o))}catch{};const s=o.records?.[String(o.targets[String(e)])+':'+String(e)];if(s){const l={...s,rank:1,localOnly:!0};return{...r,top:[l,...(r.top??[])].filter((e,t,n)=>n.findIndex(r=>String(r.run)===String(e.run)&&Number(r.score)===Number(e.score))===t).slice(0,100),mine:l}}return{...r,top:(r.top??[]).map(e=>({...e,score:Number(e.score),run:null==e.run?null:Number(e.run)})),mine:r.mine?{...r.mine,score:Number(r.mine.score),rank:Number(r.mine.rank),run:null==r.mine.run?null:Number(r.mine.run)}:null}}const s=o.targets?.[String(e)]||t||o.seasons?.[0]?.id||'s5',l=o.records?.[String(s)+':'+String(e)],i=(o.seasons??[]).find(e=>e.id===s)??{id:s,name:'Season '+String(s).replace(/^s/, '')};return{ok:!0,top:l?[{...l,rank:1,localOnly:!0}]:[],mine:l?{...l,rank:1,localOnly:!0}:null,season:i,seasons:o.seasons??[i],localOnly:!0}}`;
}

function offlineSeasonRankSubmitMethod() {
  const saved = escapeBundleText('\uc2dc\uc98c \uae30\ub85d\uc744 \uc11c\ubc84\uc5d0 \uc62c\ub9ac\uc9c0 \ubabb\ud574 \uc774 PC\uc5d0 \ubcf4\uad00\ud588\uc5b4\uc694.');
  return `submit:async(e,t,r,n)=>{const a=Qt.current.state,o=a.runNew?Date.now():a.runAt??0,k='return1990.localSeasonRanks.v1';let l={};try{l=JSON.parse(localStorage.getItem(k)||'{}')}catch{};const i=async()=>{const s=l.targets?.[String(e)]||l.seasons?.[0]?.id||'s5',i=String(s)+':'+String(e),c=l.records?.[i],u={chapter:e,score:Math.floor(t),run:r,game_month:n,runAt:o,localOnly:!0};if(!c||Number(u.score)>Number(c.score)||Number(u.score)===Number(c.score)&&String(n)<String(c.game_month??'9999')){l.records??={};l.records[i]=u}l.targets??={};l.targets[String(e)]=s;try{localStorage.setItem(k,JSON.stringify(l))}catch{return!1}We((0,_.tr)(\"${saved}\"),'warn');y.track('rank_submit_local',{chapter:e,eok:Math.round(t/1e8),season:s});return s};if(p.LOCAL_ONLY||!Le.current||!navigator.onLine)return i();const c=await p.call('rank.submit',{chapter:e,score:Math.floor(t),run:r,gameMonth:n,runAt:o},Le.current).catch(()=>({ok:!1}));if(c.ok){y.track('rank_submit',{chapter:e,eok:Math.round(t/1e8)});return'string'==typeof c.season?c.season:''}return i()`;
}

function validateOfflineSlotsBundle(source) {
  try { new vm.Script(source, { filename: 'Return1990 offline slots patch' }); }
  catch (error) { throw new Error(`\uc624\ud504\ub77c\uc778 \uc2ac\ub86f \ud328\uce58 \ubb38\ubc95 \uac80\uc99d \uc2e4\ud328: ${error.message}`); }
}

function offlineSlotParkMethodStart(source) {
  const candidates = ['park:async(t)=>', 'park:async(t,n)=>'];
  const matches = candidates.filter(marker => source.split(marker).length - 1 === 1);
  return matches.length === 1 ? matches[0] : null;
}

function applyOfflineSlotsSource(source) {
  let next = source;
  const refreshStart = '$r=(0,c.useCallback)(async()=>{';
  const refreshEnd = ',[Hr,Wr]=(0,c.useState)(!1);';
  const refresh = "R90_OFFLINE_KEY='return1990.offlineSlots.v1',R90_READ=()=>{try{const e=JSON.parse(localStorage.getItem(R90_OFFLINE_KEY)||'{}');return e&&'object'==typeof e?e:{}}catch{return{}}},R90_WRITE=e=>{try{localStorage.setItem(R90_OFFLINE_KEY,JSON.stringify(e));return!0}catch{return!1}},R90_INFO=()=>{const e=R90_READ(),t=Object.entries(e).filter(([,e])=>e?.state).map(([e,t])=>({slot:Number(e),mode:S.isHell(t.state)?'hell':'story',chapter:S.isHell(t.state)?t.state.hell?.ch:S.chapterOf(t.state),game_month:S.MONTHS[t.state.i]??'',net_worth:null}));return{slots:S.slotCount(Qt.current.wallet),rows:t}},$r=(0,c.useCallback)(async()=>{const e=Le.current;if(!e||p.LOCAL_ONLY||!navigator.onLine)return Ir(R90_INFO());const t=await p.call('slot.list',{},e),r=Qt.current,n=!p.SERVER_WALLET||(r.outbox??[]).some(e=>'slot'===e.op);t.ok&&Le.current?.id===e.id?Ir({slots:n?Math.max(t.slots,S.slotCount(r.wallet)):t.slots,rows:t.rows}):Ir(R90_INFO())},[])";
  next = replaceOfflineSlotRegion(next, '', '', refreshStart, refreshEnd, refresh, '슬롯 목록');

  const vrStart = 'Vr=async()=>{';
  const vrEnd = ',zr=async';
  const vr = scopedSourceRegion(next, 'const Br=Dr?.slots??-1', ',[qr,Kr]=(0,c.useState)(!1)', vrStart, vrEnd, '슬롯 연결 검사').text;
  const replayStart = vr.indexOf('if(Qt.current.replay)');
  const replayEnd = vr.indexOf(';if(Qt.current.outbox', replayStart);
  if (replayStart < 0 || replayEnd < 0) throw new Error('슬롯 다시 보기 보호 코드를 찾지 못했습니다.');
  const replayGuard = vr.slice(replayStart, replayEnd);
  const patchedVr = `Vr=async()=>{const e=Le.current;${replayGuard};if(!e||!Yt.current||p.LOCAL_ONLY||!navigator.onLine)return{local:!0,c:e};if(Qt.current.outbox?.length&&!await er())return{local:!0,c:e};let t=!1;for(let e=0;e<3&&!t;e++)t=await ur.current(),t||await new Promise(e=>setTimeout(e,800));const r=Qt.current.cloudRev;return t&&r&&Le.current?.id===e.id?{c:e,rev:r}:{local:!0,c:e}}`;
  next = replaceOfflineSlotRegion(next, 'const Br=Dr?.slots??-1', ',[qr,Kr]=(0,c.useState)(!1)', vrStart, vrEnd, patchedVr, '슬롯 연결 검사');

  const parkScopeStart = offlineSlotParkMethodStart(next);
  if (!parkScopeStart) throw new Error('\uc2ac\ub86f \ubcf4\uad00 \ud568\uc218 \ud615\ud0dc\ub97c \ud558\ub098\ub9cc \ucc3e\uc544\uc57c \ud569\ub2c8\ub2e4.');
  const parkScopeEnd = ',startJh:async()=>';
  const offlinePark = offlineSlotsSaveOnlyMethod();
  next = replaceOfflineSlotRegion(next, parkScopeStart, parkScopeEnd, parkScopeStart, parkScopeEnd, offlinePark, '슬롯 보관');

  const hellParkScopeStart = 'parkHell:async(e,t,r,n,a)=>';
  const hellParkScopeEnd = ',replaceHell:async(';
  next = replaceOfflineSlotRegion(next, hellParkScopeStart, hellParkScopeEnd, hellParkScopeStart, hellParkScopeEnd, offlineHellSlotsSaveOnlyMethod(), '헬 슬롯 보관');

  next = replaceOfflineSlotRegion(next, 'top:async(e,t)=>', ',submit:async(e,t,r,n)=>', 'top:async(e,t)=>', ',submit:async(e,t,r,n)=>', offlineSeasonRankTopMethod(), '시즌 순위 조회');
  next = replaceOfflineSlotRegion(next, 'submit:async(e,t,r,n)=>', '}},bn={girlTime:', 'submit:async(e,t,r,n)=>', '}},bn={girlTime:', offlineSeasonRankSubmitMethod(), '시즌 기록 저장');

  const swapScopeStart = 'swap:async e=>';
  const swapScopeEnd = '}};ye.current=rn;';
  const swapStart = 'let t=await Vr();if(!t)return!1;';
  const swapEnd = "let n=await zr('slot.swap'";
  const swap = `${swapStart}if(t.local){const n=R90_READ(),a=n[String(e)];if(!a?.state)return!1;a.state.slotAt=Date.now();const o=JSON.parse(JSON.stringify(Qt.current));n[String(e)]=o;if(!R90_WRITE(n))return!1;const s=a,l=e=>({...s,book:H(s.book,e.book),wallet:e.wallet,energy:e.energy,outbox:e.outbox??[],cloudRev:e.cloudRev,pulled:e.pulled,replay:null});Qt.current=l(o),r(l),Ir(R90_INFO()),I.current=!1;return!0}`;
  next = replaceOfflineSlotRegion(next, swapScopeStart, swapScopeEnd, swapStart, swapEnd, swap, '슬롯 교체');

  const clearScopeStart = 'clear:async e=>';
  const clearScopeEnd = ',swap:async e=>';
  const clearStart = 'const t=Le.current;';
  const clearEnd = "const r=await p.call('slot.clear'";
  const clear = "const t=Le.current;Fr(!0);try{if(!t||!Yt.current||p.LOCAL_ONLY||!navigator.onLine){const r=R90_READ();if(!r[String(e)])return!1;delete r[String(e)];R90_WRITE(r);await $r();return!0}";
  next = replaceOfflineSlotRegion(next, clearScopeStart, clearScopeEnd, clearStart, clearEnd, clear, '슬롯 비우기');
  next = replaceOfflineSlotsUi(next);
  next = replaceOfflineSlotsText(next);
  return next;
}

function restoreOfflineSlotsSource(source, original) {
  let next = source;
  next = restoreOfflineSlotRegion(next, original, 'R90_OFFLINE_KEY=', ',[Hr,Wr]=(0,c.useState)(!1);', '$r=(0,c.useCallback)(async()=>{', ',[Hr,Wr]=(0,c.useState)(!1);', '슬롯 목록');
  next = restoreOfflineSlotRegion(next, original, 'Vr=async()=>{', ',zr=async', 'Vr=async()=>{', ',zr=async', '슬롯 연결 검사', 'const Br=Dr?.slots??-1', ',[qr,Kr]=(0,c.useState)(!1)');
  next = restoreOfflineSlotRegion(next, original, 'park:async(', ',startJh:async()=>', 'park:async(', ',startJh:async()=>', '슬롯 보관', 'park:async(', ',startJh:async()=>');
  next = restoreOfflineSlotRegion(next, original, 'parkHell:async(e,t,r,n,a)=>', ',replaceHell:async(', 'parkHell:async(e,t,r,n,a)=>', ',replaceHell:async(', '헬 슬롯 보관');
  next = restoreOfflineSlotRegion(next, original, 'top:async(e,t)=>', ',submit:async(e,t,r,n)=>', 'top:async(e,t)=>', ',submit:async(e,t,r,n)=>', '시즌 순위 조회');
  next = restoreOfflineSlotRegion(next, original, 'submit:async(e,t,r,n)=>', '}},bn={girlTime:', 'submit:async(e,t,r,n)=>', '}},bn={girlTime:', '시즌 기록 저장');
  next = restoreOfflineSlotRegion(next, original, 'let t=await Vr();if(!t)return!1;', "let n=await zr('slot.swap'", 'let t=await Vr();if(!t)return!1;', "let n=await zr('slot.swap'", '슬롯 교체', 'swap:async e=>', '}};ye.current=rn;');
  next = restoreOfflineSlotRegion(next, original, 'const t=Le.current;', "const r=await p.call('slot.clear'", 'const t=Le.current;', "const r=await p.call('slot.clear'", '슬롯 비우기', 'clear:async e=>', ',swap:async e=>');
  next = replaceOfflineSlotsText(next, true);
  next = replaceOfflineSlotsUi(next, true);
  return next;
}

function applyOfflineSlotsPatch(gameDir) {
  const info = readGamePatchStatus(gameDir);
  if (info.offlineSlotsPatched && !info.offlineSlotsNeedsUpdate) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (!info.offlineSlotsSupported) throw new Error('이 게임 버전의 세이브 슬롯 코드를 아직 지원하지 않습니다.');
  if (gameIsRunning()) throw new Error('게임 실행 중에는 적용할 수 없습니다. 저장한 뒤 게임을 종료해 주세요.');
  if (info.offlineSlotsNeedsUpdate) {
    let patchedSource = info.source;
    const oldMonthField = 'game_month:t.state.i??0';
    const newMonthField = "game_month:S.MONTHS[t.state.i]??''";
    if (patchedSource.includes(oldMonthField)) {
      if (patchedSource.split(oldMonthField).length - 1 !== 1) throw new Error('오프라인 슬롯 월 표시 코드를 정확히 하나 찾지 못했습니다.');
      patchedSource = patchedSource.replace(oldMonthField, newMonthField);
    }
    const parkScopeStart = offlineSlotParkMethodStart(patchedSource);
    if (!parkScopeStart) throw new Error('\uc2ac\ub86f \ubcf4\uad00 \ud568\uc218 \ud615\ud0dc\ub97c \ud558\ub098\ub9cc \ucc3e\uc544\uc57c \ud569\ub2c8\ub2e4.');
    const parkScopeEnd = ',startJh:async()=>';
    patchedSource = replaceOfflineSlotRegion(patchedSource, parkScopeStart, parkScopeEnd, parkScopeStart, parkScopeEnd, offlineSlotsSaveOnlyMethod(), '슬롯 보관');
    const hellParkScopeStart = 'parkHell:async(e,t,r,n,a)=>';
    const hellParkScopeEnd = ',replaceHell:async(';
    patchedSource = replaceOfflineSlotRegion(patchedSource, hellParkScopeStart, hellParkScopeEnd, hellParkScopeStart, hellParkScopeEnd, offlineHellSlotsSaveOnlyMethod(), '헬 슬롯 보관');
    patchedSource = replaceOfflineSlotRegion(patchedSource, 'top:async(e,t)=>', ',submit:async(e,t,r,n)=>', 'top:async(e,t)=>', ',submit:async(e,t,r,n)=>', offlineSeasonRankTopMethod(), '시즌 순위 조회');
    patchedSource = replaceOfflineSlotRegion(patchedSource, 'submit:async(e,t,r,n)=>', '}},bn={girlTime:', 'submit:async(e,t,r,n)=>', '}},bn={girlTime:', offlineSeasonRankSubmitMethod(), '시즌 기록 저장');
    patchedSource = replaceOfflineSlotsUi(patchedSource);
    patchedSource = replaceOfflineSlotsText(patchedSource);
    validateOfflineSlotsBundle(patchedSource);
    return writeArchiveEntryPatch(info, gameDir, patchedSource);
  }
  const patchedSource = applyOfflineSlotsSource(info.source);
  validateOfflineSlotsBundle(patchedSource);
  return writeArchiveEntryPatch(info, gameDir, patchedSource);
}

function applyStoryEvidenceHintsPatch(gameDir) {
  const info = readGamePatchStatus(gameDir);
  if (info.storyEvidenceHintsPatched) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (!info.storyEvidenceHintsSupported) throw new Error('이 게임 버전에서 EP68·EP75 선택지 문구를 찾지 못했습니다.');
  if (gameIsRunning()) throw new Error('게임 실행 중에는 적용할 수 없습니다. 저장한 뒤 게임을 종료해 주세요.');
  let patchedSource = info.source;
  for (const [before, after] of info.storyEvidenceHintPairs) {
    if (patchedSource.split(before).length - 1 !== 1) throw new Error('증거 안내 문구를 넣을 선택지를 정확히 하나 찾지 못했습니다.');
    patchedSource = patchedSource.replace(before, after);
  }
  return writeArchiveEntryPatch(info, gameDir, patchedSource);
}

function applyEpilogueHellEntryPatch(gameDir) {
  const info = readGamePatchStatus(gameDir);
  if (info.epilogueHellEntryPatched) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (!info.epilogueHellEntrySupported) throw new Error('이 게임 버전에서 에필로그 결산 화면의 버튼 위치를 찾지 못했습니다.');
  if (gameIsRunning()) throw new Error('게임 실행 중에는 적용할 수 없습니다. 저장한 뒤 게임을 종료해 주세요.');
  if (info.source.split(HELL_EPILOGUE_ACTION_ROW).length - 1 !== 1) throw new Error('에필로그 결산 화면의 버튼 영역을 정확히 하나 찾지 못했습니다.');
  const patchedSource = info.source.replace(HELL_EPILOGUE_ACTION_ROW, HELL_EPILOGUE_PATCHED_ANCHOR);
  return writeArchiveEntryPatch(info, gameDir, patchedSource);
}

function applyWalletRiskZeroPatch(gameDir) {
  const info = readGamePatchStatus(gameDir);
  if (info.walletRiskZeroPatched) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (!info.walletRiskZeroSupported) throw new Error('이 게임 버전의 개인 지갑 분실 위험 계산식을 아직 지원하지 않습니다.');
  if (gameIsRunning()) throw new Error('게임 실행 중에는 적용할 수 없습니다. 저장한 뒤 게임을 종료해 주세요.');
  if (info.source.split(info.walletRiskOriginal).length - 1 !== 1) throw new Error('개인 지갑 위험 계산 함수를 정확히 하나 찾지 못했습니다.');
  return writeArchiveEntryPatch(info, gameDir, info.source.replace(info.walletRiskOriginal, info.walletRiskPatched));
}

function applyExecFiveStarPatch(gameDir) {
  const info = readGamePatchStatus(gameDir);
  if (info.execFiveStarPatched) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (!info.execFiveStarSupported) throw new Error('이 게임 버전의 임원 후보 별점 코드를 아직 지원하지 않습니다.');
  if (gameIsRunning()) throw new Error('게임이 실행 중입니다. 저장한 뒤 종료하고 다시 적용해 주세요.');
  if (info.source.split(info.execStarsOriginal).length - 1 !== 1) throw new Error('임원 후보 별점 코드를 정확히 하나 찾지 못했습니다.');
  return writeArchiveEntryPatch(info, gameDir, info.source.replace(info.execStarsOriginal, info.execStarsPatched));
}

function applyBuySlipPatch(gameDir) {
  const info = readGamePatchStatus(gameDir);
  if (info.buySlipPatched) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (!info.buySlipSupported) throw new Error('이 게임 버전의 매수 가격 충격 계산식은 아직 지원하지 않습니다.');
  if (gameIsRunning()) throw new Error('게임이 실행 중입니다. 저장한 뒤 종료하고 다시 적용해 주세요.');
  if ((info.source.split(info.buySlipOldFormula).length - 1) !== 1) throw new Error('매수 가격 충격 계산식을 정확히 하나 찾지 못했습니다.');
  const patchedSource = info.source.replace(info.buySlipOldFormula, info.buySlipNewFormula);
  return writeArchiveEntryPatch(info, gameDir, patchedSource);
}

function restoreGamePatch(gameDir, type) {
  if (gameIsRunning()) throw new Error('게임이 실행 중입니다. 저장한 뒤 종료하고 다시 복구해 주세요.');
  let info;
  let patchedSource;
  if (type === 'window') {
    info = readArchiveEntry(gameDir, 'main.js', '이 게임 버전에서 창 모드 설정 코드를 찾지 못했습니다.');
    const helpers = [
      "const WINDOW_STATE_FILE = path.join(app.getPath('userData'), 'window-state.json');",
      "function readFullscreenPreference() { try { return JSON.parse(fs.readFileSync(WINDOW_STATE_FILE, 'utf8')).fullscreen !== false; } catch { return true; } }",
      "function saveFullscreenPreference(value) { try { fs.writeFileSync(WINDOW_STATE_FILE, JSON.stringify({ fullscreen: !!value })); } catch (e) { console.error('[window] 상태 저장 실패', e); } }",
      '',
    ].join('\n');
    const menuSetup = 'Menu.setApplicationMenu(null);';
    const eventHandlers = [menuSetup, "  win.on('enter-full-screen', () => saveFullscreenPreference(true));", "  win.on('leave-full-screen', () => saveFullscreenPreference(false));", '  win.on(\'close\', () => saveFullscreenPreference(win.isFullScreen()));'].join('\n');
    patchedSource = info.source;
    for (const [before, after] of [[eventHandlers, menuSetup], ['show: false, fullscreen: readFullscreenPreference(),', 'show: false, fullscreen: true,'], [`${helpers}function createWindow() {`, 'function createWindow() {']]) {
      if (patchedSource.split(before).length - 1 !== 1) throw new Error('창 모드 패치 코드를 정확히 하나 찾지 못했습니다.');
      patchedSource = patchedSource.replace(before, after);
    }
  } else {
    info = readGamePatchStatus(gameDir);
    const original = readOriginalBackupEntry(gameDir, info.entryPath);
    const originalRuleMatch = original.source.match(/function be\(e\)\{return b\(e\.i,e\)\?e\.i===r\.T\.LEAVE\?1:0:[^}]+\}/);
    const currentRuleMatch = info.source.match(/function be\(e\)\{return b\(e\.i,e\)\?e\.i===r\.T\.LEAVE\?1:0:[^}]+\}/);
    patchedSource = info.source;
    const replaceOnce = (before, after, label) => {
      if (patchedSource.split(before).length - 1 !== 1) throw new Error(`${label} 코드를 정확히 하나 찾지 못했습니다.`);
      patchedSource = patchedSource.replace(before, after);
    };
    if (type === 'actions') {
      if (!currentRuleMatch || !originalRuleMatch) throw new Error('월별 행동 원본 규칙을 백업에서 찾지 못했습니다.');
      patchedSource = patchedSource.replace(currentRuleMatch[0], originalRuleMatch[0]);
    } else if (type === 'mna') {
      replaceOnce('.5*(e.capital-(e.adds??[]).reduce((t,e)=>t+e.a,0)),effect:', '.5*e.capital,effect:', 'M&A 회사');
      replaceOnce('price:1.5*(e.capital-(e.adds??[]).reduce((t,e)=>t+e.a,0))*y(t.i),effect:', 'price:1.5*e.capital*y(t.i),effect:', 'M&A 공급처');
    } else if (type === 'stock') {
      replaceOnce("d=(M.perLiq*o/s+(m&&h>M.concFrom?M.concBuy:0))/('buy'===a?M.buyHeatScale:M.sellHeatScale)*(O[n]??1)", 'd=(M.perLiq*o/s+(m&&h>M.concFrom?M.concBuy:0))*(O[n]??1)', '주식 주목도');
      replaceOnce('buyHeatScale:20,sellHeatScale:1000,', '', '주식 주목도 설정');
    } else if (type === 'coinPrincipalCap') {
      const activeCoinPatch = info.coinPrincipalCapPatchedStatus ? info.coinPrincipalCapPatched : info.coinPrincipalCapLegacy;
      replaceOnce(activeCoinPatch, info.coinPrincipalCapOriginal, '코인 장별 원금 한도');
    } else if (type === 'trainingEffects') {
      if (!info.trainingEffects.restoreable) return { alreadyRestored: true, gameDir, archivePath: info.archivePath };
      const activeProfile = [info.trainingEffects.patchedProfile, info.trainingEffects.legacyPatchedProfile, info.trainingEffects.previousPatchedProfile].find(profile => profile && patchedSource.includes(profile));
      if (!activeProfile) throw new Error('현재 능력치 설명을 복구할 원본과 연결하지 못했습니다.');
      replaceOnce(activeProfile, info.trainingEffects.original, '능력치 설명');
      replaceOnce(info.abilityActionPatched, info.abilityActionOriginal, '체력별 행동 수');
      replaceOnce(info.abilityStarsPatched, info.execStarsOriginal, '지력별 임원 별점');
      replaceOnce(info.abilityBuySlipPatched, info.buySlipOldFormula, '정보력별 매수 충격');
      replaceOnce(info.abilityCoinRiskPatched, info.abilityCoinRiskOriginal, '담력별 코인 사고 위험');
      replaceOnce(info.abilityCoinEventPatched, info.abilityCoinEventOriginal, '담력별 고정 사고 위험');
      replaceOnce(info.abilityListingPatched, info.abilityListingOriginal, '인맥별 매물 평가액');
      replaceOnce(info.abilityBasisPatched, info.abilityBasisOriginal, '인맥별 매입 후 자산 평가');
      for (let index = 0; index < info.abilityDisplayBranchesPatched.length; index++) {
        replaceOnce(info.abilityDisplayBranchesPatched[index], info.abilityDisplayBranchesOriginal[index], '능력치 효과 설명');
      }
    } else if (type === 'coinRiskDropdown') {
      if (!info.abilityDropdownUpgradeable && !info.abilityDropdownPatchedStatus) return { alreadyRestored: true, gameDir, archivePath: info.archivePath };
      for (const [originalPart, patchedPart, label] of [
        [info.abilityDropdownParentOriginal, info.abilityDropdownParentPatched, '코인 사고 안내창 위치'],
        [info.abilityDropdownPopupOriginal, info.abilityDropdownPopupPatched, '코인 사고 안내창 겹침 순서'],
        [info.abilityDropdownHeaderOriginal, info.abilityDropdownHeaderPatched, '코인 화면 안내창 표시 영역'],
      ]) if (patchedSource.includes(patchedPart)) replaceOnce(patchedPart, originalPart, label);
    } else if (type === 'trueEndingTargets') {
      const activeTargetPatch = info.trueEndingTargetsPatchedStatus ? info.trueEndingTargetsPatched : info.trueEndingTargets30PatchedStatus ? info.trueEndingTargets30Patched : info.trueEndingTargets50PatchedStatus ? info.trueEndingTargets50Patched : info.trueEndingTargets112PatchedStatus ? info.trueEndingTargets112Patched : null;
      if (activeTargetPatch) replaceOnce(activeTargetPatch, info.trueEndingTargetsOriginal, '진 엔딩 부동산·사업 조건');
      if (info.trueEndingTargetsFormulaPatchedStatus) replaceOnce(info.trueEndingTargetsFormulaPatched, info.trueEndingTargetsFormulaOriginal, '진 엔딩 목표 계산식');
    } else if (type === 'offlineSlots') {
      if (!info.offlineSlotsPatched) return { alreadyRestored: true, gameDir, archivePath: info.archivePath };
      patchedSource = restoreOfflineSlotsSource(patchedSource, original.source);
    } else if (type === 'storyEvidenceHints') {
      for (const [before, after] of info.storyEvidenceHintPairs) {
        if (patchedSource.includes(after)) replaceOnce(after, before, 'EP68·EP75 증거 안내');
      }
    } else if (type === 'epilogueHellEntry') {
      if (!info.epilogueHellEntryPatched) return { alreadyRestored: true, gameDir, archivePath: info.archivePath };
      replaceOnce(HELL_EPILOGUE_PATCHED_ANCHOR, HELL_EPILOGUE_ACTION_ROW, '에필로그 헬모드 진입 버튼');
    } else if (type === 'walletRiskZero') {
      replaceOnce(info.walletRiskPatched, info.walletRiskOriginal, '개인 지갑 분실 위험');
    } else if (type === 'execFiveStar') {
      const originalStars = original.source.match(/const n=a\.next\(\),s=n<\.15\?1:n<\.45\?2:n<\.75\?3:n<\.92\?4:5;/);
      if (!originalStars) throw new Error('원본 백업에서 임원 후보 별점 확률식을 찾지 못했습니다.');
      replaceOnce(info.execStarsPatched, originalStars[0], '임원 후보 별점');
    } else if (type === 'buySlip') {
      replaceOnce("l=('buy'===a?(Math.min(M.slipCap,M.slipPerLiq*o/u)+(f?M.rivalSlip:0))/5:Math.min(M.slipCap,M.slipPerLiq*o/u)+(f?M.rivalSlip:0))", 'l=Math.min(M.slipCap,M.slipPerLiq*o/u)+(f?M.rivalSlip:0)', '매수 가격 충격');
    } else if (type === 'cap100') {
      const capStatus = readAssetCapPatchStatus(gameDir, info);
      const pairs = capStatus.capPatched ? [
        [CAP_RULES_PATCHED_10000, CAP_RULES_ORIGINAL], [ENTRY_CAP_PATCHED_10000, ENTRY_CAP_ORIGINAL],
        ['r.ECON4.ch_limit.ep_entry_cap*10000)', 'r.ECON4.ch_limit.ep_entry_cap)'],
        ['n={floor:0,a:3e11,cap:2e16}', 'n={floor:0,a:3e11,cap:2e12}'],
        ['j={entryCap:1e16,g3Min:', 'j={entryCap:1e12,g3Min:'],
        ['p={floor:0,a:3e12,cap:2e17}', 'p={floor:0,a:3e12,cap:2e13}'],
      ] : [
        [CAP_RULES_PATCHED, CAP_RULES_ORIGINAL], [ENTRY_CAP_PATCHED, ENTRY_CAP_ORIGINAL],
        ['r.ECON4.ch_limit.ep_entry_cap*100)', 'r.ECON4.ch_limit.ep_entry_cap)'],
        ['n={floor:0,a:3e11,cap:2e14}', 'n={floor:0,a:3e11,cap:2e12}'],
        ['j={entryCap:1e14,g3Min:', 'j={entryCap:1e12,g3Min:'],
        ['p={floor:0,a:3e12,cap:2e15}', 'p={floor:0,a:3e12,cap:2e13}'],
      ];
      for (const [after, before] of pairs) replaceOnce(after, before, '자산 상한');
    } else throw new Error('복구할 패치 항목을 확인할 수 없습니다.');
    if (patchedSource === info.source) return { alreadyRestored: true, gameDir, archivePath: info.archivePath };
  }
  const result = writeArchiveEntryPatch(info, gameDir, patchedSource);
  return { ...result, alreadyRestored: false };
}

function applyGamePatch(gameDir, type) {
  const info = readGamePatchStatus(gameDir);
  const isMna = type === 'mna';
  const alreadyPatched = isMna ? info.mnaPatched : info.stockPatched;
  const supported = isMna ? info.mnaSupported : info.stockSupported;
  if (alreadyPatched) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (!supported) throw new Error(isMna ? '이 게임 버전의 M&A 계산식은 아직 지원하지 않습니다.' : '이 게임 버전의 주식 주목도 계산식은 아직 지원하지 않습니다.');
  if (gameIsRunning()) throw new Error('게임이 실행 중입니다. 저장한 뒤 종료하고 다시 적용해 주세요.');

  let patchedSource = info.source;
  if (isMna) {
    const oldFormula = '.5*e.capital,effect:';
    const newFormula = '.5*(e.capital-(e.adds??[]).reduce((t,e)=>t+e.a,0)),effect:';
    const oldSupplierFormula = 'price:1.5*e.capital*y(t.i),effect:';
    const newSupplierFormula = 'price:1.5*(e.capital-(e.adds??[]).reduce((t,e)=>t+e.a,0))*y(t.i),effect:';
    const count = (text, value) => text.split(value).length - 1;
    const oldCompanyCount = count(patchedSource, oldFormula);
    const newCompanyCount = count(patchedSource, newFormula);
    const oldSupplierCount = count(patchedSource, oldSupplierFormula);
    const newSupplierCount = count(patchedSource, newSupplierFormula);
    if (!((oldCompanyCount === 1 && newCompanyCount === 0) || (oldCompanyCount === 0 && newCompanyCount === 1))
      || !((oldSupplierCount === 1 && newSupplierCount === 0) || (oldSupplierCount === 0 && newSupplierCount === 1))) {
      throw new Error('M&A 회사 또는 공급처 가격식을 정확히 하나 찾지 못했습니다.');
    }
    if (oldCompanyCount) patchedSource = patchedSource.replace(oldFormula, newFormula);
    if (oldSupplierCount) patchedSource = patchedSource.replace(oldSupplierFormula, newSupplierFormula);
  } else {
    if (info.stockUpgradeable) {
      const previousScales = /buyHeatScale:\d+,sellHeatScale:\d+/g;
      if ((patchedSource.match(previousScales) || []).length !== 1) throw new Error('기존 주식 주목도 배수 설정을 확인하지 못했습니다.');
      patchedSource = patchedSource.replace(previousScales, 'buyHeatScale:20,sellHeatScale:1000');
    } else {
      const oldFormula = 'd=(M.perLiq*o/s+(m&&h>M.concFrom?M.concBuy:0))*(O[n]??1)';
      const newFormula = "d=(M.perLiq*o/s+(m&&h>M.concFrom?M.concBuy:0))/('buy'===a?M.buyHeatScale:M.sellHeatScale)*(O[n]??1)";
      if ((patchedSource.split(oldFormula).length - 1) !== 1) throw new Error('주식 주목도 계산식이 예상한 모양과 다릅니다.');
      patchedSource = patchedSource.replace(oldFormula, newFormula);
      const heatTuning = 'perLiq:30,slipPerLiq:';
      if ((patchedSource.split(heatTuning).length - 1) !== 1) throw new Error('주식 주목도 설정값이 예상한 모양과 다릅니다.');
      patchedSource = patchedSource.replace(heatTuning, 'perLiq:30,buyHeatScale:20,sellHeatScale:1000,slipPerLiq:');
    }
  }
  return writeArchiveEntryPatch(info, gameDir, patchedSource);
}

function applyAssetCapPatch(gameDir) {
  const info = readAssetCapPatchStatus(gameDir);
  if (info.capPatched) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (!info.capSupported) throw new Error('이 게임 버전의 자산 상한 계산식을 아직 지원하지 않습니다.');
  if (gameIsRunning()) throw new Error('게임이 실행 중입니다. 저장한 뒤 종료하고 다시 적용해 주세요.');
  const replacements = info.capPatched100 ? [
    [CAP_RULES_PATCHED, CAP_RULES_PATCHED_10000],
    [ENTRY_CAP_PATCHED, ENTRY_CAP_PATCHED_10000],
    ['r.ECON4.ch_limit.ep_entry_cap*100)', 'r.ECON4.ch_limit.ep_entry_cap*10000)'],
    ['n={floor:0,a:3e11,cap:2e14}', 'n={floor:0,a:3e11,cap:2e16}'],
    ['j={entryCap:1e14,g3Min:', 'j={entryCap:1e16,g3Min:'],
    ['p={floor:0,a:3e12,cap:2e15}', 'p={floor:0,a:3e12,cap:2e17}'],
  ] : [
    [CAP_RULES_ORIGINAL, CAP_RULES_PATCHED_10000],
    [ENTRY_CAP_ORIGINAL, ENTRY_CAP_PATCHED_10000],
    ['r.ECON4.ch_limit.ep_entry_cap)', 'r.ECON4.ch_limit.ep_entry_cap*10000)'],
    ['n={floor:0,a:3e11,cap:2e12}', 'n={floor:0,a:3e11,cap:2e16}'],
    ['j={entryCap:1e12,g3Min:', 'j={entryCap:1e16,g3Min:'],
    ['p={floor:0,a:3e12,cap:2e13}', 'p={floor:0,a:3e12,cap:2e17}'],
  ];
  let patchedSource = info.source;
  for (const [before, after] of replacements) {
    if ((patchedSource.split(before).length - 1) !== 1) throw new Error('10,000배 자산 상한 패치에 필요한 코드를 정확히 하나 찾지 못했습니다.');
    patchedSource = patchedSource.replace(before, after);
  }
  return writeArchiveEntryPatch(info, gameDir, patchedSource);
}

function applyWindowPatch(gameDir) {
  const info = readWindowPatchStatus(gameDir);
  if (info.windowPatched) return { alreadyPatched: true, gameDir, archivePath: info.archivePath };
  if (!info.windowSupported) throw new Error('이 게임 버전의 창 모드 설정 코드는 아직 지원하지 않습니다.');
  if (gameIsRunning()) throw new Error('게임이 실행 중입니다. 저장한 뒤 종료하고 다시 적용해 주세요.');

  const helpers = [
    "const WINDOW_STATE_FILE = path.join(app.getPath('userData'), 'window-state.json');",
    "function readFullscreenPreference() { try { return JSON.parse(fs.readFileSync(WINDOW_STATE_FILE, 'utf8')).fullscreen !== false; } catch { return true; } }",
    "function saveFullscreenPreference(value) { try { fs.writeFileSync(WINDOW_STATE_FILE, JSON.stringify({ fullscreen: !!value })); } catch (e) { console.error('[window] 상태 저장 실패', e); } }",
    '',
  ].join('\n');
  let patchedSource = info.source;
  const createWindow = 'function createWindow() {';
  if ((patchedSource.split(createWindow).length - 1) !== 1) throw new Error('창 생성 코드를 정확히 하나 찾지 못했습니다.');
  patchedSource = patchedSource.replace(createWindow, `${helpers}${createWindow}`);
  const fullscreenOption = 'show: false, fullscreen: true,';
  if ((patchedSource.split(fullscreenOption).length - 1) !== 1) throw new Error('초기 전체 화면 설정을 찾지 못했습니다.');
  patchedSource = patchedSource.replace(fullscreenOption, 'show: false, fullscreen: readFullscreenPreference(),');
  const menuSetup = 'Menu.setApplicationMenu(null);';
  const eventHandlers = [
    menuSetup,
    "  win.on('enter-full-screen', () => saveFullscreenPreference(true));",
    "  win.on('leave-full-screen', () => saveFullscreenPreference(false));",
    '  win.on(\'close\', () => saveFullscreenPreference(win.isFullScreen()));',
  ].join('\n');
  if ((patchedSource.split(menuSetup).length - 1) !== 1) throw new Error('창 상태 저장 위치를 찾지 못했습니다.');
  patchedSource = patchedSource.replace(menuSetup, eventHandlers);
  return writeArchiveEntryPatch(info, gameDir, patchedSource);
}

function readSave(raw) {
  if (!raw || raw[0] !== 0) throw new Error('게임 저장 레코드 형식이 예상과 다릅니다.');
  const save = JSON.parse(raw.subarray(1).toString('utf16le'));
  if (!save?.state?.stats || !save?.wallet) throw new Error('게임 저장 데이터 구조를 확인할 수 없습니다.');
  return save;
}

function exposed(save) {
  return {
    str: save.state.stats.str,
    info: save.state.stats.info,
    int: save.state.stats.int,
    charm: save.state.stats.charm,
    net: save.state.stats.net,
    guts: save.state.stats.guts,
    ap: save.state.ap,
    apMax: save.state.apMax,
    cash: save.state.cash,
    gold: save.wallet.gold,
    bubble: Number.isFinite(save.state.c4?.bubble) ? save.state.c4.bubble : null,
  };
}

async function inspectDb(dbDir) {
  if (!fs.existsSync(path.join(dbDir, 'CURRENT')) || !fs.existsSync(path.join(dbDir, 'MANIFEST-000001')) && !fs.readdirSync(dbDir).some(x => /^MANIFEST-\d+$/.test(x))) return null;
  const db = new ClassicLevel(dbDir, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
  try {
    await db.open();
    const raw = await db.get(SAVE_KEY, { valueEncoding: 'buffer' });
    const save = readSave(raw);
    return { dbDir: path.resolve(dbDir), values: exposed(save) };
  } catch {
    return null;
  } finally {
    try { await db.close(); } catch {}
  }
}

function candidateDirs() {
  const roots = [...new Set([
    process.env.APPDATA,
    process.env.LOCALAPPDATA,
    process.env.USERPROFILE && path.join(process.env.USERPROFILE, 'AppData', 'Roaming'),
    process.env.USERPROFILE && path.join(process.env.USERPROFILE, 'AppData', 'Local'),
  ].filter(Boolean))];
  const result = [];
  const add = dir => { if (dir && !result.includes(path.resolve(dir))) result.push(path.resolve(dir)); };
  for (const root of roots) {
    add(path.join(root, 'return1990-desktop', 'Local Storage', 'leveldb'));
    try {
      for (const name of fs.readdirSync(root)) {
        if (/return\s*1990|return1990/i.test(name)) {
          add(path.join(root, name, 'Local Storage', 'leveldb'));
          add(path.join(root, name, 'Default', 'Local Storage', 'leveldb'));
        }
      }
    } catch {}
  }
  return result;
}

async function resolveDbDir() {
  const configured = readConfig().saveDir;
  if (configured) {
    const found = await inspectDb(configured);
    if (found) return { ...found, source: 'selected' };
  }
  for (const dir of candidateDirs()) {
    const found = await inspectDb(dir);
    if (found) {
      writeConfig({ ...readConfig(), saveDir: found.dbDir });
      return { ...found, source: 'automatic' };
    }
  }
  return null;
}

function selectedDbDir(inputPath) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) throw new Error('폴더 경로를 입력해 주세요.');
  const selected = path.resolve(inputPath.trim().replace(/^"|"$/g, ''));
  const candidates = [
    selected,
    path.join(selected, 'Local Storage', 'leveldb'),
    path.join(selected, 'leveldb'),
  ];
  return candidates.find(dir => fs.existsSync(path.join(dir, 'CURRENT')) && fs.readdirSync(dir).some(x => /^MANIFEST-\d+$/.test(x))) || null;
}

async function withDb(dbDir, action) {
  const db = new ClassicLevel(dbDir, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
  await db.open();
  try {
    const save = readSave(await db.get(SAVE_KEY, { valueEncoding: 'buffer' }));
    return await action(db, save);
  } finally { await db.close(); }
}

function makeBackup(dbDir) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destination = path.join(BACKUP_DIR, stamp);
  fs.cpSync(dbDir, destination, { recursive: true, errorOnExist: true });
  return destination;
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function pickFolder(description = 'Return1990 저장 폴더 또는 Local Storage\\leveldb 폴더를 선택하세요') {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '[System.Windows.Forms.Application]::EnableVisualStyles()',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
    '$owner.ShowInTaskbar = $false',
    '$owner.Size = New-Object System.Drawing.Size(1, 1)',
    '$owner.Opacity = 0',
    '$owner.Show() | Out-Null',
    '$owner.Activate() | Out-Null',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
    `$d.Description = "${description.replace(/"/g, "'")}"`,
    '$d.ShowNewFolderButton = $false',
    '$result = $d.ShowDialog($owner)',
    'if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($d.SelectedPath) }',
    '$owner.Dispose()',
  ].join('; ');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true, timeout: 60000 }, (error, stdout) => {
      if (error && error.code !== 0) return reject(new Error('폴더 선택 창을 열지 못했습니다. 경로를 직접 입력해 주세요.'));
      resolve(stdout.trim());
    });
  });
}

function serveStatic(req, res) {
  const pathname = new URL(req.url, `http://${HOST}:${PORT}`).pathname;
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  const target = path.resolve(PUBLIC_DIR, relative);
  if (!target.startsWith(`${path.resolve(PUBLIC_DIR)}${path.sep}`) && target !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) { res.writeHead(404); res.end('Not found'); return; }
  res.writeHead(200, { 'Content-Type': target.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  fs.createReadStream(target).pipe(res);
}

const server = http.createServer(async (req, res) => {
  if (!req.url.startsWith('/api/')) return serveStatic(req, res);
  if (req.headers.host !== `${HOST}:${PORT}`) return sendJson(res, 403, { error: '로컬 접속만 허용됩니다.' });

  if (req.method === 'GET' && req.url === '/api/state') {
    try {
      if (gameIsRunning()) return sendJson(res, 409, { error: '먼저 Return1990 게임을 종료해 주세요.' });
      const found = await resolveDbDir();
      if (!found) return sendJson(res, 404, { error: '저장 폴더를 자동으로 찾지 못했습니다. 아래에서 저장 폴더를 선택해 주세요.', saveNotFound: true });
      return sendJson(res, 200, { values: found.values, saveDir: found.dbDir, source: found.source });
    } catch (error) { return sendJson(res, 500, { error: error.message || '저장 데이터를 읽지 못했습니다.' }); }
  }

  if (req.method === 'GET' && req.url === '/api/browse') {
    try {
      const selected = await pickFolder();
      return sendJson(res, 200, { path: selected });
    } catch (error) { return sendJson(res, 500, { error: error.message }); }
  }

  if (req.method === 'GET' && req.url === '/api/game-browse') {
    try {
      const selected = await pickFolder('Return1990.exe와 resources\\app.asar가 있는 게임 설치 폴더를 선택하세요');
      return sendJson(res, 200, { path: selected });
    } catch (error) { return sendJson(res, 500, { error: error.message }); }
  }

  if (req.method === 'GET' && req.url.startsWith('/api/game-patch')) {
    try {
      const requestUrl = new URL(req.url, `http://${HOST}:${PORT}`);
      const requestedPath = requestUrl.searchParams.get('path');
      const chosen = requestedPath ? gameInstallDir(requestedPath) : null;
      if (requestedPath && !chosen) return sendJson(res, 400, { found: false, error: '선택한 폴더에서 Return1990.exe와 resources\\app.asar를 찾지 못했습니다.' });
      const found = chosen ? { gameDir: chosen, source: 'selected' } : resolveGameInstall();
      if (!found) return sendJson(res, 200, { found: false, gameRunning: gameIsRunning() });
      const info = readGamePatchStatus(found.gameDir);
      const cap = readAssetCapPatchStatus(found.gameDir, info);
      const window = readWindowPatchStatus(found.gameDir);
      return sendJson(res, 200, {
        found: true, gameDir: found.gameDir, source: found.source,
        mna: { patched: info.mnaPatched, supported: info.mnaSupported, upgradeable: info.mnaUpgradeable },
        stock: { patched: info.stockPatched, supported: info.stockSupported, upgradeable: info.stockUpgradeable },
        offlineSlots: { patched: info.offlineSlotsPatched && !info.offlineSlotsNeedsUpdate, supported: info.offlineSlotsSupported, upgradeable: info.offlineSlotsNeedsUpdate },
        storyEvidenceHints: { patched: info.storyEvidenceHintsPatched, supported: info.storyEvidenceHintsSupported, upgradeable: info.storyEvidenceHintsUpgradeable },
        epilogueHellEntry: { patched: info.epilogueHellEntryPatched, supported: info.epilogueHellEntrySupported },
        trueEndingTargets: { patched: info.trueEndingTargetsPatchedStatus, supported: info.trueEndingTargetsSupported, upgradeable: info.trueEndingTargetsUpgradeable, restoreable: info.trueEndingTargetsPatchedStatus || info.trueEndingTargetsUpgradeable },
        trainingEffects: { patched: info.trainingEffects.patched, supported: info.trainingEffects.supported && info.trainingEffectsUpgradeable, upgradeable: info.trainingEffectsUpgradeable, restoreable: info.trainingEffects.restoreable },
        coinPrincipalCap: { patched: info.coinPrincipalCapPatchedStatus, supported: info.coinPrincipalCapSupported, upgradeable: info.coinPrincipalCapUpgradeable, restoreable: info.coinPrincipalCapPatchedStatus || info.coinPrincipalCapUpgradeable },
        coinRiskDropdown: { patched: info.abilityDropdownPatchedStatus, supported: info.abilityDropdownSupported, upgradeable: info.abilityDropdownUpgradeable, restoreable: info.abilityDropdownPatchedStatus || info.abilityDropdownUpgradeable },
        cap: { patched: cap.capPatched, supported: cap.capSupported, upgradeable: cap.capPatched100, restoreable: cap.capPatched || cap.capPatched100 },
        window: { patched: window.windowPatched, supported: window.windowSupported },
        gameRunning: gameIsRunning(),
      });
    } catch (error) { return sendJson(res, 500, { error: error.message || '게임 파일을 확인하지 못했습니다.' }); }
  }

  if (req.method === 'POST' && req.url === '/api/game-patch/apply') {
    try {
      if (gameIsRunning()) return sendJson(res, 409, { error: '게임을 저장한 뒤 완전히 종료해 주세요.' });
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 10000) throw new Error('요청 데이터가 너무 큽니다.'); }
      const parsed = body ? JSON.parse(body) : {};
      const chosen = parsed.path ? gameInstallDir(parsed.path) : null;
      if (parsed.path && !chosen) throw new Error('선택한 폴더에서 Return1990.exe와 resources\\app.asar를 찾지 못했습니다.');
      const found = chosen ? { gameDir: chosen, source: 'selected' } : resolveGameInstall();
      if (!found) return sendJson(res, 404, { error: '게임 폴더를 자동으로 찾지 못했습니다. 게임 폴더를 선택해 주세요.', gameNotFound: true });
      if (!['mna', 'stock', 'offlineSlots', 'storyEvidenceHints', 'epilogueHellEntry', 'trueEndingTargets', 'trainingEffects', 'coinPrincipalCap', 'coinRiskDropdown', 'cap100', 'window'].includes(parsed.type)) throw new Error('적용할 패치 종류를 확인할 수 없습니다.');
      const result = parsed.type === 'offlineSlots'
          ? applyOfflineSlotsPatch(found.gameDir)
        : parsed.type === 'storyEvidenceHints'
          ? applyStoryEvidenceHintsPatch(found.gameDir)
        : parsed.type === 'epilogueHellEntry'
          ? applyEpilogueHellEntryPatch(found.gameDir)
        : parsed.type === 'trueEndingTargets'
          ? applyTrueEndingTargetsPatch(found.gameDir)
        : parsed.type === 'trainingEffects'
          ? applyTrainingEffectsPatch(found.gameDir)
        : parsed.type === 'coinPrincipalCap'
          ? applyCoinPrincipalCapPatch(found.gameDir)
        : parsed.type === 'coinRiskDropdown'
          ? applyCoinRiskDropdownPatch(found.gameDir)
        : parsed.type === 'cap100'
        ? applyAssetCapPatch(found.gameDir)
        : parsed.type === 'window'
          ? applyWindowPatch(found.gameDir)
          : applyGamePatch(found.gameDir, parsed.type);
      writeConfig({ ...readConfig(), gameDir: found.gameDir });
      const patched = parsed.type === 'mna' ? readGamePatchStatus(found.gameDir).mnaPatched
        : parsed.type === 'stock' ? readGamePatchStatus(found.gameDir).stockPatched
        : parsed.type === 'offlineSlots' ? (() => { const status = readGamePatchStatus(found.gameDir); return status.offlineSlotsPatched && !status.offlineSlotsNeedsUpdate; })()
        : parsed.type === 'storyEvidenceHints' ? readGamePatchStatus(found.gameDir).storyEvidenceHintsPatched
        : parsed.type === 'epilogueHellEntry' ? readGamePatchStatus(found.gameDir).epilogueHellEntryPatched
        : parsed.type === 'trueEndingTargets' ? readGamePatchStatus(found.gameDir).trueEndingTargetsPatchedStatus
        : parsed.type === 'trainingEffects' ? readGamePatchStatus(found.gameDir).trainingEffects.patched
        : parsed.type === 'coinPrincipalCap' ? readGamePatchStatus(found.gameDir).coinPrincipalCapPatchedStatus
        : parsed.type === 'coinRiskDropdown' ? readGamePatchStatus(found.gameDir).abilityDropdownPatchedStatus
          : parsed.type === 'cap100' ? readAssetCapPatchStatus(found.gameDir).capPatched
            : readWindowPatchStatus(found.gameDir).windowPatched;
      return sendJson(res, 200, {
        found: true, type: parsed.type,
        patched,
        actionMax: result.actionMax,
        alreadyPatched: result.alreadyPatched, gameDir: found.gameDir,
        backup: result.backup ? path.relative(EDITOR_DIR, result.backup) : null,
      });
    } catch (error) { return sendJson(res, 500, { error: error.message || '게임 패치를 적용하지 못했습니다.' }); }
  }

  if (req.method === 'POST' && req.url === '/api/game-patch/restore') {
    try {
      if (gameIsRunning()) return sendJson(res, 409, { error: '게임을 저장한 뒤 완전히 종료해 주세요.' });
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 10000) throw new Error('요청 데이터가 너무 큽니다.'); }
      const parsed = body ? JSON.parse(body) : {};
      const chosen = parsed.path ? gameInstallDir(parsed.path) : null;
      if (parsed.path && !chosen) throw new Error('선택한 폴더에서 Return1990.exe와 resources\\app.asar를 찾지 못했습니다.');
      const found = chosen ? { gameDir: chosen } : resolveGameInstall();
      if (!found) return sendJson(res, 404, { error: '게임 폴더를 자동으로 찾지 못했습니다. 게임 폴더를 선택해 주세요.' });
      if (!['mna', 'stock', 'offlineSlots', 'storyEvidenceHints', 'epilogueHellEntry', 'trueEndingTargets', 'trainingEffects', 'coinPrincipalCap', 'coinRiskDropdown', 'cap100', 'window'].includes(parsed.type)) throw new Error('복구할 패치 종류를 확인할 수 없습니다.');
      const result = restoreGamePatch(found.gameDir, parsed.type);
      writeConfig({ ...readConfig(), gameDir: found.gameDir });
      return sendJson(res, 200, { found: true, type: parsed.type, alreadyRestored: result.alreadyRestored, gameDir: found.gameDir, backup: result.backup ? path.relative(EDITOR_DIR, result.backup) : null });
    } catch (error) { return sendJson(res, 500, { error: error.message || '원본 복구를 적용하지 못했습니다.' }); }
  }

  if (req.method === 'POST' && req.url === '/api/select-folder') {
    try {
      if (gameIsRunning()) return sendJson(res, 409, { error: '게임을 종료한 뒤 저장 폴더를 선택해 주세요.' });
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 10000) throw new Error('요청 데이터가 너무 큽니다.'); }
      const { path: inputPath } = JSON.parse(body);
      const dbDir = selectedDbDir(inputPath);
      if (!dbDir) throw new Error('선택한 폴더에서 Return1990 저장 DB를 찾지 못했습니다. Local Storage\\leveldb 폴더 또는 Return1990 데이터 폴더를 선택해 주세요.');
      const found = await inspectDb(dbDir);
      if (!found) throw new Error('이 폴더에 Return1990 저장 키가 없습니다. 올바른 Windows 사용자 계정의 저장 폴더인지 확인해 주세요.');
      writeConfig({ saveDir: found.dbDir });
      return sendJson(res, 200, { values: found.values, saveDir: found.dbDir, source: 'selected' });
    } catch (error) { return sendJson(res, 400, { error: error.message || '폴더를 선택하지 못했습니다.' }); }
  }

  if (req.method === 'POST' && req.url === '/api/state') {
    try {
      if (gameIsRunning()) return sendJson(res, 409, { error: '게임이 실행 중입니다. 종료한 뒤 다시 저장해 주세요.' });
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 10000) throw new Error('요청 데이터가 너무 큽니다.'); }
      const values = JSON.parse(body);
      for (const field of FIELDS) if (!Number.isSafeInteger(values[field]) || values[field] < 0) throw new Error(`'${field}'에는 0 이상의 정수를 입력해 주세요.`);
      const hasBubble = values.bubble !== undefined && values.bubble !== null && values.bubble !== '';
      if (hasBubble && (!Number.isFinite(values.bubble) || values.bubble < 0 || values.bubble > 100 || Math.abs(values.bubble * 10 - Math.round(values.bubble * 10)) > 1e-8)) throw new Error('AI 버블 지수는 0~100 사이에서 소수 첫째 자리까지 입력해 주세요.');
      const found = await resolveDbDir();
      if (!found) return sendJson(res, 404, { error: '저장 폴더를 찾지 못했습니다. 먼저 아래에서 폴더를 선택해 주세요.', saveNotFound: true });
      if (hasBubble && found.values.bubble == null) throw new Error('AI 버블 지수는 4장 진행 저장에서만 수정할 수 있습니다.');
      const backup = makeBackup(found.dbDir);
      const updated = await withDb(found.dbDir, async (db, save) => {
        Object.assign(save.state.stats, { str: values.str, info: values.info, int: values.int, charm: values.charm, net: values.net, guts: values.guts });
        save.state.ap = values.ap;
        save.state.apMax = values.apMax;
        save.state.cash = values.cash;
        save.wallet.gold = values.gold;
        if (hasBubble) save.state.c4.bubble = values.bubble;
        await db.put(SAVE_KEY, Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(save), 'utf16le')]));
        return exposed(save);
      });
      return sendJson(res, 200, { values: updated, backup: path.relative(EDITOR_DIR, backup), saveDir: found.dbDir });
    } catch (error) { return sendJson(res, 500, { error: error.message || '저장하지 못했습니다.' }); }
  }

  return sendJson(res, 404, { error: '요청을 찾을 수 없습니다.' });
});

server.listen(PORT, HOST, () => console.log(`Return1990 세이브 에디터: http://${HOST}:${PORT}`));
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
