#!/usr/bin/env node
// 사내 MCP 개발 키트 — 개발 플러그인 스크립트(워크스페이스 폴더에서 실행)
//   (Node 가 없으면 먼저 scripts/node.ps1 · node.sh — 사내 Git 패키지 저장소(tools.json)의 휴대용 Node 를 받아 그 경로를 알려 준다)
//   login  [--check 1 | --signup 1] [--kit <주소>]          사내 Git 로그인 — check: 저장된 로그인 있나(창 없이) · signup: 가입 페이지를 브라우저로
//   setup  --kit <주소> [--name <MCP 이름>] [--desc <설명>]   워크스페이스에 mcp-test 설치 + 사내 Git 저장소 연결
//   check                                                    환경 점검 — 이 PC 에서 MCP 를 띄워 툴 목록을 받고 툴을 부를 수 있는지(setup 끝에도 돈다)
//                                                            회사 환경 '개발 샌드박스' mxc(윈도우) = 먼저 MXC 안에서 시험용 MCP 로 확인 → 되면 MXC, 안 되면 샌드박스 없이
//                                                            · 'goose 시험' on = goose 에 점검용 MCP 를 붙여 사내 LLM 이 툴을 부르는지까지
//   ci     [-m <커밋 메시지>]                                  commit·push → 개발감사(바뀐 파일만 SkillSpector 등) 통과/실패 보고
//   test   tools | call <툴> [--args <JSON> | --args-file <파일>] [--with-extension <명령>]
//                                                            검사를 통과한 지금 코드의 MCP 를 띄워 툴 목록 보기 · 툴 하나 불러 결과 보기
//                                                            (tools 는 'goose 시험' on 이면 그 MCP 를 goose 에 붙여 사내 LLM 이 툴 목록을 보는지도)
//   sandbox-probe                                            샌드박스 자동감사 — 지금 이 환경이 이미 샌드박스 안인지 볼 신호를 모아 JSON 으로(스크립트 추정 guess 포함)
//   sandbox-decide inside <종류> | host --why "<근거>"        Claude 가 신호를 읽고 내린 판단을 기록(.kit/sandbox-audit.json) — 회사 환경 mxc + 자동감사 on 일 때
//                                                            시험이 따른다: inside = MXC 를 시도하지 않고 샌드박스 없이 · host = MXC 시도
//   wait                                                     뒤에서 도는 시험의 남은 출력·끝을 기다림
//   deploy                                                   배포감사 요청 — 사내 CI 통과를 기다려 확인한 뒤 그 커밋으로(중앙 검사 → 관리자 승인)
//   secret set <이름> | list                                 MCP 비밀값 — set: 이 PC 에 입력 창을 띄워 받은 값을 사내 키 저장소(이 저장소 비밀값)에 바로 넣는다
//                                                            (값은 Claude 대화·명령줄·파일에 남지 않음) · kit-mcp.json secrets 에 이름도 넣는다
//   status [<요청 번호>]                                      배포 요청 상태
// 키를 PC 에 새로 저장하지 않는다 — 사내 Git 자격 증명(Git Credential Manager 가 OS 저장소에 둔 것)을 그때그때 꺼내 쓴다.
import { spawnSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import tls from "node:tls";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync, openSync, closeSync, statSync, readdirSync, renameSync, cpSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir, homedir, release, hostname } from "node:os";
import { fileURLToPath } from "node:url";

const WIN = process.platform === "win32";
const WS = process.cwd();
const SLOW_MS = 20 * 60000;  // 프로그램이 느리게 뜨는 PC(사내 PC 실측 git 한 번 5초·GCM 14~18초) — 끝날 때까지 기다리고, 20분 넘게(출력을 보는 곳은 출력이 20분 동안 안 바뀔 때) 멈춰 있을 때만 무엇이 멈췄는지 알리고 끝낸다
const KIT = join(WS, ".kit");
const CONF = join(KIT, "workspace.json");
const LAST = join(KIT, "last-ci.json");
// 사내 마켓플레이스에서 받은 플러그인에는 그 회사 키트 주소가 들어 있다(kit.json)
const PLUGIN_KIT = join(dirname(fileURLToPath(import.meta.url)), "..", "kit.json");

// 맨 앞(다시 띄우기 전) 단계가 3초를 넘으면 시간을 찍는다 — 사내 PC 에서 명령마다 드는 고정 시간을 가르게
function early(t0, what) { const s = (Date.now() - t0) / 1000; if (s >= 3) console.log(`  (걸린 시간 ${s.toFixed(1)}초 — ${what})`); }

// 프록시 찾기 — 환경 변수 → git http.proxy → OS 설정(윈도우: 인터넷 설정·PAC 를 키트 주소로 물어봄 · 리눅스: GNOME 수동 설정)
function findProxy() {
  const e = process.env;
  const local = ["localhost", "127.0.0.1", "::1"];
  const mk = (url, from, extra = []) => {
    if (!/^[a-z]+:\/\//i.test(url)) url = `http://${url}`;
    const have = (e.NO_PROXY || e.no_proxy || "").split(",").map(x => x.trim()).filter(Boolean);
    return {url, from, show: url.replace(/\/\/[^@/]*@/, "//***@"), bypass: [...new Set([...have, ...extra, ...local])].join(",")};
  };
  const v = e.HTTPS_PROXY || e.https_proxy || e.HTTP_PROXY || e.http_proxy;
  if (v) return mk(v, "환경 변수");
  const g = spawnSync("git", ["config", "--get", "http.proxy"], {encoding: "utf8"});
  if (!g.error && g.status === 0 && g.stdout.trim()) return mk(g.stdout.trim(), "git 설정 http.proxy");
  const i = process.argv.indexOf("--kit");
  const pub = f => { try { return JSON.parse(readFileSync(f, "utf8")).public; } catch { return ""; } };  // readJson 은 아래에서 정의된다
  const target = (i > 0 && process.argv[i + 1]) || pub(CONF) || pub(PLUGIN_KIT) || "https://nodejs.org";
  if (WIN) {
    // GetSystemWebProxy = 브라우저와 같은 판단(수동 프록시·PAC·WPAD·예외 목록). 키트에 바로 가면 아무것도 안 낸다
    const ps = `$u=[Uri]'${target.replace(/'/g, "")}'; $p=[System.Net.WebRequest]::GetSystemWebProxy().GetProxy($u); ` +
      "if($p -and $p.Authority -ne $u.Authority){ $p.AbsoluteUri; " +
      "(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue).ProxyOverride }";
    const t0 = Date.now();
    const r = spawnSync("powershell", ["-NoProfile", "-Command", ps], {encoding: "utf8", timeout: SLOW_MS});
    early(t0, "프록시 찾기(윈도우 인터넷 설정 · PowerShell)");
    const [url, over = ""] = (r.stdout || "").split(/\r?\n/).map(x => x.trim());
    if (url) return mk(url.replace(/\/$/, ""), "윈도우 인터넷 설정", over.split(";").map(x => x.trim().replace(/^\*\./, ".")).filter(x => x && x !== "<local>"));
    return null;
  }
  const gs = k => (spawnSync("gsettings", ["get", ...k], {encoding: "utf8"}).stdout || "").trim().replace(/^'|'$/g, "");
  if (gs(["org.gnome.system.proxy", "mode"]) === "manual") {
    const host = gs(["org.gnome.system.proxy.https", "host"]), port = gs(["org.gnome.system.proxy.https", "port"]);
    if (host) return mk(`${host}:${port || 8080}`, "GNOME 프록시 설정");
  }
  return null;
}

// 사내 CA 는 회사 PC 의 OS 인증서 저장소에 있다 — Node 가 그것을 쓰게 한 번 다시 띄운다.
// --use-system-ca 가 없는 Node(22.15·23.8 전 — 2026-11-14 Azure 사용자 PC 22.12 실측)는 OS 신뢰 저장소(윈도우는 PEM 으로 내보내서)를 NODE_EXTRA_CA_CERTS 로
if (!process.env.KITDEV_REEXEC) {
  // 다른 에이전트의 샌드박스(Codex 등) 안에서 불렸으면 멈춘다 — 키트는 MCP 를 띄우고 사내 키트에 닿아야 하는데
  // Codex 윈도우 샌드박스는 Node 의 자식 프로세스(파이프)를 EPERM 으로 막고 바깥 네트워크도 막는다(2026-11-23 Azure admin-window-pc · Codex 0.171.0 :workspace 실측)
  {
    const e = process.env, pk = Object.keys(e).find(k => k.toUpperCase() === "PATH") || "PATH";
    const codex = Object.keys(e).some(k => k.startsWith("CODEX_SANDBOX")) || /[\\/]\.sbx-denybin([;:]|$)/i.test(e[pk] || "") || /\/\/127\.0\.0\.1:9\/?$/.test(e.GIT_HTTP_PROXY || "");
    // 막힘은 EPERM·EACCES 로만 본다 — 프로세스 하나 뜨는 데 몇 초씩 걸리는 PC 가 있다(2026-11-23 사내 PC: node -v 3.8초 · git credential-manager 13.7초), 시간 초과는 샌드박스가 아니다
    const t0 = Date.now();
    const p = spawnSync(process.execPath, ["-e", ""], {stdio: "pipe", timeout: SLOW_MS});
    early(t0, "샌드박스 확인(Node 자식 프로세스 띄우기)");
    if (p.error?.code === "ETIMEDOUT") die(`Node 자식 프로세스가 ${SLOW_MS / 60000}분 안에 끝나지 않았습니다 — 이 PC 에서 프로그램이 뜨지 않습니다`);
    if (p.error && !["EPERM", "EACCES"].includes(p.error.code)) p.error = null;
    if (codex || p.error) {
      console.log(`KITDEV-SANDBOXED: 이 명령이 다른 샌드박스${codex ? "(Codex)" : ""} 안에서 실행됐습니다${p.error ? ` — 자식 프로세스를 띄우지 못함(${p.error.code})` : ""}. `
        + "키트는 MCP 를 띄우고 사내 키트에 연결해야 해서 그 안에서는 설치·시험을 할 수 없습니다. 같은 명령을 샌드박스 밖에서 다시 실행하세요 "
        + "(Codex: 이 명령에 샌드박스 밖 실행 승인을 요청 — sandbox_permissions=require_escalated).");
      process.exit(3);
    }
  }
  const env = {...process.env, KITDEV_REEXEC: "1"};
  // 인증서 경로 환경 변수를 쓸 수 없으면(없음·읽기 권한 없음·PEM 아님) — Node 는 경고만 내지만 이 뒤의 pip(.venv 설치)·Python MCP 는 HTTPS 를 아예 못 한다.
  // OS 신뢰 저장소(회사 CA 포함)로 새로 만들어 그 파일을 가리키게 한다. 키트 폴더에 못 쓰면 임시 폴더, 명령이 실패하면 다음 자리, 다 안 되면 뺀다
  const caProblem = (p, dirOk) => {
    let st;
    try { st = statSync(p); } catch (e) { return e.code === "ENOENT" || e.code === "ENOTDIR" ? "없는 파일" : `열 수 없음(${e.code})`; }
    try {
      if (st.isDirectory()) { if (!dirOk) return "파일이 아니라 폴더"; readdirSync(p); return null; }
      if (!st.isFile()) return "보통 파일이 아님";
      return readFileSync(p, "latin1").includes("-----BEGIN CERTIFICATE-----") ? null : "인증서(PEM)가 들어 있지 않은 파일";
    } catch (e) { return `읽을 권한 없음(${e.code})`; }
  };
  const makeOsCa = () => {
    for (const f of [join(homedir(), ".mcp-kit", "ca", "os-ca.pem"), join(tmpdir(), `kitdev-os-ca-${randomBytes(3).toString("hex")}.pem`)]) {
      const tmp = `${f}.${process.pid}.tmp`;
      try {
        mkdirSync(dirname(f), {recursive: true});
        if (WIN) {
          const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", "$o=@(); foreach($s in 'Cert:\\LocalMachine\\Root','Cert:\\CurrentUser\\Root'){ foreach($c in Get-ChildItem $s){ " +
            "$o += '-----BEGIN CERTIFICATE-----'; $o += [Convert]::ToBase64String($c.RawData,'InsertLineBreaks'); $o += '-----END CERTIFICATE-----' } }; " +
            `[IO.File]::WriteAllLines('${tmp.replace(/'/g, "''")}', $o)`], {stdio: "ignore", windowsHide: true, timeout: SLOW_MS});
          if (r.error || r.status !== 0) continue;
        } else {
          const sys = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"].find(x => !caProblem(x));
          if (!sys) return null;
          writeFileSync(tmp, readFileSync(sys));
        }
        if (caProblem(tmp)) continue;
        renameSync(tmp, f);
        return f;
      } catch { /* 다음 자리 */ } finally { try { rmSync(tmp, {force: true}); } catch {} }
    }
    return null;
  };
  const caGone = [];
  let caMade;
  for (const k of Object.keys(env)) {
    const K = k.toUpperCase();
    if (!["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"].includes(K) || !env[k]) continue;
    const why = caProblem(env[k], K === "REQUESTS_CA_BUNDLE");
    if (!why) continue;
    if (caMade === undefined) caMade = makeOsCa();
    console.log(`인증서 환경 변수 ${k}=${env[k]} — ${why}. ${caMade ? `OS 인증서 저장소로 새로 만든 ${caMade} 로 바꿉니다` : "새로 만들지도 못해 이번 실행에서는 뺍니다"}`);
    caGone.push(k);
    if (caMade) env[k] = caMade; else delete env[k];
  }
  const flags = [];
  if (process.allowedNodeEnvironmentFlags.has("--use-system-ca")) flags.push("--use-system-ca");
  else if (WIN) {
    // 이미 있던 NODE_EXTRA_CA_CERTS(회사 TLS 검사 CA 등)는 덮어쓰지 않고 OS 저장소 PEM 뒤에 합친다
    const pem = join(tmpdir(), "kitdev-os-ca.pem");
    const ps = "$o=@(); foreach($s in 'Cert:\\LocalMachine\\Root','Cert:\\CurrentUser\\Root'){ foreach($c in Get-ChildItem $s){ " +
      "$o += '-----BEGIN CERTIFICATE-----'; $o += [Convert]::ToBase64String($c.RawData,'InsertLineBreaks'); $o += '-----END CERTIFICATE-----' } }; " +
      `[IO.File]::WriteAllLines('${pem}', $o)`;
    if (spawnSync("powershell", ["-NoProfile", "-Command", ps], {stdio: "ignore"}).status === 0 && existsSync(pem)) {
      const prev = env.NODE_EXTRA_CA_CERTS;
      if (prev && !caProblem(prev)) try { writeFileSync(pem, readFileSync(pem, "utf8") + "\n" + readFileSync(prev, "utf8")); } catch {}
      env.NODE_EXTRA_CA_CERTS = pem;
    }
  } else {
    // 리눅스: 회사 CA 는 시스템 묶음에 들어 있다 — Node 내장 목록만 보면 사내 서버를 못 믿는다(2026-11-15 Azure 리눅스 PC · 휴대용 Node 22.12 실측)
    const sys = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"].find(existsSync);
    const prev = env.NODE_EXTRA_CA_CERTS;
    if (sys && prev !== sys) {
      env.NODE_EXTRA_CA_CERTS = sys;
      if (prev && !caProblem(prev)) {
        // 합친 파일을 못 쓰면(권한·디스크) 시스템 묶음만
        const pem = join(tmpdir(), `kitdev-os-ca-${process.getuid()}.pem`);
        try { writeFileSync(pem, readFileSync(sys, "utf8") + "\n" + readFileSync(prev, "utf8")); env.NODE_EXTRA_CA_CERTS = pem; } catch {}
      }
    }
  }
  // 회사 프록시 — 사내망 PC 는 바깥(키트 포함)이 프록시로만 나가는데, Node fetch 는 HTTPS_PROXY 를 NODE_USE_ENV_PROXY=1 일 때만 따른다
  // (Node 22.21·24 부터). 설치·로그인 전에 찾아 넣는다 — 못 찾고 넘어가면 로그인 확인이 시간 초과로 끝난다(2026-11-17 사내 윈도우 PC 실측)
  const px = findProxy();
  if (px) {
    const [maj, min] = process.versions.node.split(".").map(Number);
    if (!(maj >= 24 || (maj === 22 && min >= 21))) {
      console.log(`KITDEV-FAIL: 회사 프록시(${px.show})를 쓰는 PC 인데 이 Node(${process.versions.node})는 프록시를 따르지 못합니다 — node.ps1·node.sh 가 알려 준 Node 로 실행하세요`);
      process.exit(1);
    }
    if (!process.env.NODE_USE_ENV_PROXY) console.log(`회사 프록시를 씁니다: ${px.show} (${px.from}에서 찾음)`);
    if (process.allowedNodeEnvironmentFlags.has("--disable-warning")) flags.push("--disable-warning=UNDICI-EHPA");  // 'EnvHttpProxyAgent is experimental' 경고 줄
    Object.assign(env, {NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: px.url, HTTP_PROXY: px.url, https_proxy: px.url, http_proxy: px.url, NO_PROXY: px.bypass, no_proxy: px.bypass});
  }
  if (flags.length || caGone.length || env.NODE_EXTRA_CA_CERTS !== process.env.NODE_EXTRA_CA_CERTS || (px && !process.env.NODE_USE_ENV_PROXY)) {
    const r = spawnSync(process.execPath, [...flags, ...process.argv.slice(1)], {stdio: "inherit", env});
    process.exit(r.status ?? 1);
  }
}

// 휴대용 Node(node.ps1 이 받은 것)로 돌 때도 설치 스크립트·자식 프로세스가 같은 node 를 찾게
{
  const bin = dirname(process.execPath), key = Object.keys(process.env).find(k => k.toUpperCase() === "PATH") || "PATH";
  if (!(process.env[key] || "").split(WIN ? ";" : ":").includes(bin)) process.env[key] = `${bin}${WIN ? ";" : ":"}${process.env[key] || ""}`;
}

const say = m => console.log(m);
// 실행 기록(디버깅용) — 명령 · 출력 그대로 · PC 상태를 워크스페이스 .kit/log 에 남기고(최근 30개), 실패하면 사내 키트에 보낸다.
// 관리자(관리자 플러그인 '개발자 오류 보여줘')와 키트를 고치는 사람이 모인 기록으로 원인을 찾는다. 비밀값처럼 보이는 것은 키트가 받을 때 가린다(services/devkit/pcreports.py)
const REC = {argv: process.argv.slice(2), at: Date.now(), out: [], lines: [], part: ""};
if (!process.env.KITDEV_NO_RECORD && !["_bg", "_report"].includes(process.argv[2])) {
  for (const s of [process.stdout, process.stderr]) {
    const w = s.write.bind(s);
    s.write = (c, ...r) => {
      const t = String(c); REC.out.push(t);
      const parts = (REC.part + t).split("\n"); REC.part = parts.pop();
      for (const l of parts) if (l.trim() && REC.lines.length < 3000) REC.lines.push([+((Date.now() - REC.at) / 1000).toFixed(1), l.replace(/\x1b\[[0-9;]*m/g, "").slice(0, 300)]);
      return w(c, ...r);
    };
  }
  process.on("exit", code => { try { saveRecord(code); } catch {} });
}
function recordState() {
  const rj = f => { try { return JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, "")); } catch { return null; } };
  const ws = rj(CONF) || {};
  let plugin = "";
  try { plugin = JSON.parse(readFileSync(join(dirname(SELF_PATH), "..", ".claude-plugin", "plugin.json"), "utf8")).version; } catch {}
  const g = spawnSync("git", ["--version"], {encoding: "utf8", timeout: 5000});
  return {ws, plugin, state: {
    host: hostname(), cwd: WS, node: process.version, git: (g.stdout || "").trim(),
    proxy: (process.env.HTTPS_PROXY || "").replace(/\/\/[^@/]*@/, "//***@"), workspace: !!ws.public, venv: existsSync(join(WS, ".venv")),
    last_ci: rj(LAST), plugin_kit: rj(PLUGIN_KIT)?.public || "", weak_ca: !!REC.weakCa}};
}
const SELF_PATH = fileURLToPath(import.meta.url);
function saveRecord(code) {
  const text = REC.out.join("").replace(/\x1b\[[0-9;]*m/g, "");
  const dir = existsSync(KIT) ? join(KIT, "log") : join(homedir(), ".mcp-kit", "log");
  mkdirSync(dir, {recursive: true});
  const {ws, plugin, state} = recordState();
  let fail = (text.match(/^.*(KITDEV-FAIL|KIT-ENV-FAIL|실패 —).*$/m) || [""])[0].trim();
  // 호환 모드로 접속한 PC 는 성공했어도 PC 마다 한 번 키트에 알린다 — 관리자가 1024비트 회사 인증서 PC 가 몇 대인지 센다
  const weakMark = join(homedir(), ".mcp-kit", "weak-ca-reported"), weakNew = REC.weakCa && !existsSync(weakMark);
  if (weakNew && !fail) fail = "회사 TLS 검사 인증서 키가 2048비트보다 짧음 — 호환 모드(OpenSSL 보안 수준 1)로 접속함";
  const rec = {cmd: REC.argv[0] || "", argv: REC.argv, code, fail, output: text.slice(-60000), os: `${process.platform} ${release()}`,
               plugin, kit: ws.public || (REC.argv.includes("--kit") ? REC.argv[REC.argv.indexOf("--kit") + 1] : "") || state.plugin_kit, repo: ws.repo || "", state,
               seconds: Math.round((Date.now() - REC.at) / 1000), timeline: REC.lines};
  const file = join(dir, `${new Date(REC.at).toISOString().replace(/[:.]/g, "-")}-${rec.cmd || "none"}.json`);
  writeFileSync(file, JSON.stringify(rec, null, 1));
  for (const old of readdirSync(dir).sort().slice(0, -30)) { try { rmSync(join(dir, old)); } catch {} }
  // 툴이 오류를 돌려준 것(isError)만으로 끝난 시험은 개발 중 정상 — 보내지 않는다
  // 샌드박스 자동감사 판단 요청(KITDEV-SANDBOX-AUDIT)은 실패가 아니다 — 보내지 않는다
  if ((code === 0 && !weakNew) || (!fail && /isError/.test(text)) || REC.audit) return;
  if (!rec.kit) { process.stdout.write(`(이 실패 기록은 ${file} 에 남겼습니다 — 키트 주소를 아직 몰라 보내지 않았습니다)\n`); return; }
  const r = spawnSync(process.execPath, [SELF_PATH, "_report", file], {encoding: "utf8", timeout: 30000,
    env: {...process.env, KITDEV_NO_RECORD: "1", GCM_INTERACTIVE: "never", GIT_TERMINAL_PROMPT: "0"}});
  const id = /KITDEV-REPORT: (\S+)/.exec(r.stdout || "")?.[1];
  if (id && weakNew) try { mkdirSync(dirname(weakMark), {recursive: true}); writeFileSync(weakMark, id); } catch {}
  if (code === 0) { if (id) process.stdout.write(`(호환 모드로 접속한 것을 사내 키트에 한 번 알렸습니다 — 기록 ${id})\n`); return; }
  process.stdout.write(id ? `(이 실패의 명령·출력·PC 상태를 사내 키트에 보냈습니다 — 기록 ${id} · 관리자가 원인을 찾는 데 씁니다)\n`
                          : `(이 실패 기록은 ${file} 에 남겼습니다 — 사내 키트로는 보내지 못했습니다)\n`);
}
// 기록 보내기(자식 프로세스) — 로그인 창은 띄우지 않는다(저장된 사내 Git 로그인이 있으면 붙이고, 없으면 로그인 없이 보낸다)
async function report(a) {
  const rec = JSON.parse(readFileSync(a._[1], "utf8"));
  const pub = (rec.kit || "").replace(/\/+$/, "");
  if (!/^https:\/\//.test(pub)) return;
  const headers = {"Content-Type": "application/json"};
  const u = new URL(pub);
  const c = spawnSync("git", ["credential", "fill"], {input: `protocol=https\nhost=${u.host}\npath=git\n\n`, encoding: "utf8", timeout: 15000,
    env: {...process.env, GCM_INTERACTIVE: "never", GIT_TERMINAL_PROMPT: "0"}});
  const user = /^username=(.*)$/m.exec(c.stdout || "")?.[1], pw = /^password=(.*)$/m.exec(c.stdout || "")?.[1];
  if (c.status === 0 && user && pw) headers.Authorization = `Basic ${Buffer.from(`${user}:${pw}`).toString("base64")}`;
  try {
    const r = await fetch(`${pub}/api/devkit/reports`, {method: "POST", headers, body: JSON.stringify(rec)});
    if (r.ok) console.log(`KITDEV-REPORT: ${(await r.json()).id}`);
  } catch {}
}
// 진행 단계 — 'KITDEV-STEP n/N (p%) 이름' 줄. mcp-setup 이 이 이름들로 할 일 목록을 만들어 줄이 나올 때마다 하나씩 체크한다(환경 세팅이 오래 걸려도 어디까지 왔는지 보이게)
const STEPS = {
  setup: ["사내 키트 로그인 확인", "시험 도구(mcp-test) 받기", "사내 Git 저장소 연결", "환경 점검(MCP 띄우기 · 툴 목록 · 툴 호출)"],
  check: ["시험 도구(mcp-test) 받기", "환경 점검(MCP 띄우기 · 툴 목록 · 툴 호출)"],
};
let steps = [];
const step = name => { const i = steps.indexOf(name); if (i >= 0) say(`KITDEV-STEP ${i + 1}/${steps.length} (${Math.round(i * 100 / steps.length)}%) ${name}`); };
// 연결 실패의 실제 까닭 — fetch 는 'fetch failed' 만 주고 까닭은 cause 에 있다. 인증서 확인 실패(OpenSSL X509 코드)는 네트워크 문제가 아니라고 따로 말한다
const TLS_CODES = /^(UNSPECIFIED|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|CERT_|ERR_TLS|INVALID_CA|INVALID_PURPOSE|HOSTNAME_MISMATCH|ERR_SSL)/;
const netErr = e => {
  const c = e.cause || e, code = c.code || "";
  const msg = `${code}${c.message && c.message !== code ? ` ${c.message}` : ""}`.trim() || e.message;
  return TLS_CODES.test(code) ? `인증서 확인 실패(${msg}) — 연결은 됐지만 이 PC 의 Node 가 받은 서버 인증서를 믿지 못합니다. 회사가 TLS 를 검사해 회사 인증서로 바꿔 주는 망이면 그 회사 루트 인증서가 윈도우 '신뢰할 수 있는 루트'에 있는지 관리자에게 확인하세요` : msg;
};
// 연결 실패 줄에 어느 길로 갔는지 붙인다 — 프록시가 틀렸는지 키트가 죽었는지 가르게
const via = () => process.env.HTTPS_PROXY ? ` (회사 프록시 ${process.env.HTTPS_PROXY.replace(/\/\/[^@/]*@/, "//***@")} 경유 — 프록시 주소가 맞는지, 그 프록시가 키트 주소를 허용하는지 확인)` : " (프록시 없이 바로 연결)";
function die(msg, code = 1) { console.log(`KITDEV-FAIL: ${msg}`); process.exit(code); }
// 회사 프록시가 이어 쓰던 연결을 응답 사이에 닫는다 — 다음 요청이 그 소켓에 실려 'other side closed'·'write ECONNABORTED' 로 끝난다
// (2026-11-19 사내 윈도우 PC 실측: 같은 명령을 다시 치면 통과). 서버에 닿기 전에 끊긴 것이니 새 연결로 두 번까지 다시 보낸다.
// 몸통이 있는 요청(POST)은 요청을 다 쓰기 전에 끊긴 경우(write 오류)만 — 서버가 받았을 수도 있는 요청을 두 번 내지 않게
const DROPPED = /^(UND_ERR_SOCKET|UND_ERR_CLOSED|ECONNRESET|ECONNABORTED|EPIPE)$/;
// 회사 TLS 검사 CA 키가 1024비트인 PC 가 있다 — Node 24(OpenSSL 보안 수준 2)는 'CA certificate key too weak' 로 거부하고 Node 22 는 받는다
// (2026-11-17 사내 윈도우 PC · 같은 회사 다른 PC 는 2048비트라 됨 · 2026-11-26 이 리눅스 PC 에서 Node 24.12 + 1024비트 CA 로 재현).
// 그 오류가 난 PC 에서만 보안 수준을 Node 22 와 같은 1 로 낮춰 다시 보낸다 — 인증서 확인은 그대로 하고 받아 주는 최소 키 길이만 달라진다.
// 이 뒤에 띄우는 node(mcp-test·_bg·기록 보내기)도 같게 NODE_OPTIONS 에 넣는다. 2048비트 PC 는 지금과 같다
const WEAK_CA = /CA certificate key too weak|ca md too weak|ee key too small/i;
const weakCa = () => {
  if (REC.weakCa) return;
  REC.weakCa = true;
  const list = `${tls.DEFAULT_CIPHERS.replace(/:?@SECLEVEL=\d/g, "")}:@SECLEVEL=1`;
  tls.DEFAULT_CIPHERS = list;
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--tls-cipher-list=${list}`].filter(Boolean).join(" ");
  say("이 PC 의 회사 TLS 검사 인증서 키가 2048비트보다 짧아 Node 가 거부했습니다 — 이 PC 에서만 호환 모드(OpenSSL 보안 수준 1, 인증서 확인은 그대로)로 다시 접속합니다. "
    + "회사 IT 에 'TLS 검사(Somansa 등) 루트 인증서를 2048비트 이상으로 바꿔 달라'고 요청하세요 — 확인: cmd 에서 certutil -dump %NODE_EXTRA_CA_CERTS% | findstr 길이");
};
{
  const raw = globalThis.fetch;
  globalThis.fetch = async (url, opt = {}) => {
    for (let i = 0; ; i++) {
      try { return await raw(url, opt); }
      catch (e) {
        const c = e.cause || {}, idem = !opt.method || /^(GET|HEAD)$/i.test(opt.method);
        // TLS 손잡기에서 끊긴 것이라 서버는 요청을 받지 않았다 — 몸통 있는 요청도 다시 보내도 된다
        if (!REC.weakCa && WEAK_CA.test(c.message || "")) { weakCa(); i--; continue; }
        if (i >= 2 || !DROPPED.test(c.code || "") || !(idem || c.syscall === "write")) throw e;
        await new Promise(r => setTimeout(r, 500 * (i + 1)));
      }
    }
  };
}

function args(argv) {
  const out = {_: []};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) out[a.slice(2)] = argv[++i];
    else if (a === "-m") out.m = argv[++i];
    else out._.push(a);
  }
  return out;
}

const slow = (what, t0) => { const s = (Date.now() - t0) / 1000; if (s >= 3) say(`  (걸린 시간 ${s.toFixed(1)}초 — ${what})`); };
function run(cmd, argv, opt = {}) {
  const t0 = Date.now();
  const r = spawnSync(cmd, argv, {cwd: WS, encoding: "utf8", ...opt});
  slow(`${cmd.split(/[\\/]/).pop()} ${argv.filter(x => !String(x).startsWith("-")).slice(0, 2).join(" ")}`, t0);
  if (r.error) die(`${cmd} 를 실행하지 못했습니다: ${r.error.message}`);
  return r;
}
function git(...a) {
  const r = run("git", a);
  return {ok: r.status === 0, out: (r.stdout || "").trim(), err: (r.stderr || "").trim()};
}
function mustGit(...a) {
  const r = git(...a);
  if (!r.ok) die(`git ${a.join(" ")} 실패: ${r.err || r.out}`);
  return r.out;
}

const readJson = (f, d = null) => { try { return JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, "")); } catch { return d; } };  // PowerShell 이 쓴 파일은 BOM 이 붙기도 한다
const conf = () => readJson(CONF) || die("이 워크스페이스는 아직 준비되지 않았습니다 — 먼저 mcp-setup 을 실행하세요");

// Git Credential Manager 로그인 창을 띄울 수 있게 — GIT_TERMINAL_PROMPT=0 이면 GCM 이 창까지 막는다
// ("Cannot prompt because user interactivity has been disabled" — 2026-11-14 Azure 사용자 PC 실측, Claude 의 Bash 에서 실행될 때)
// 키트(Gitea)는 Windows 통합 인증을 쓰지 않는다 — 켜 두면 GCM 이 저장된 로그인이 없을 때 키트 주소로 HEAD 를 보내 확인부터 하는데,
// 회사 프록시가 그 요청에 답하지 않으면 20초 넘게 멈춘다(2026-11-23 Azure admin-window-pc 재현: 21.6초 → 끄면 2.6초 · 사내 임직원 PC login --check 'spawnSync git ETIMEDOUT')
function credEnv() {
  const env = {...process.env, GCM_INTERACTIVE: "always", GCM_ALLOW_WINDOWSAUTH: "false"};
  delete env.GIT_TERMINAL_PROMPT;
  return env;
}

// 리눅스 Git 에는 Git Credential Manager 가 없다 — 이 PC 에 쓸 자격 증명 도우미가 없으면 사내 Git 패키지 저장소에서 GCM 을 받아
// ~/.mcp-kit/gcm 에 두고 키트 주소에만 쓴다(관리자 권한 없음 · 저장은 데스크톱 키링 secretservice). 윈도우는 Git for Windows 에 든 GCM 그대로
async function ensureGcm(pub) {
  if (WIN) return;
  const origin = new URL(pub).origin, key = `credential.${origin}`;
  const exe = join(homedir(), ".mcp-kit", "gcm", "git-credential-manager");
  const mine = git("config", "--global", "--get-all", `${key}.helper`).out.split("\n").at(-1);
  if (mine === exe && existsSync(exe)) return;
  const have = git("config", "--get-urlmatch", "credential.helper", `${origin}/git`);
  if (have.ok && have.out && have.out !== exe) return;   // 회사·개발자가 이미 정해 둔 도우미
  if (!existsSync(exe)) await fetchTool(pub, "gcm/linux-x64", dirname(exe));
  git("config", "--global", "--unset-all", `${key}.helper`);
  mustGit("config", "--global", "--add", `${key}.helper`, "");
  mustGit("config", "--global", "--add", `${key}.helper`, exe);
  mustGit("config", "--global", `${key}.credentialStore`, "secretservice");
  say(`사내 Git 로그인 도우미(Git Credential Manager)를 사내 Git 패키지 저장소에서 받아 두었습니다 — ${exe} (키트 주소에만 · 키링에 저장)`);
}

// 플러그인 tools.json 의 도구 하나를 사내 Git 패키지 저장소에서 받아 sha256 을 맞춘 뒤 dest 에 푼다(unpack:false 면 파일 그대로 dest/<파일>)
async function fetchTool(pub, key, dest) {
  const t = readJson(join(dirname(fileURLToPath(import.meta.url)), "..", "tools.json"))?.tools?.[key];
  if (!t) die(`플러그인 tools.json 에 ${key} 가 없습니다 — 사내 마켓플레이스에서 플러그인을 다시 받으세요`);
  const url = `${pub.replace(/\/+$/, "")}/download/tools/${key.split("/")[0]}/${t.version}/${t.file}`;
  let buf;
  try {
    const r = await fetch(url);
    if (!r.ok) die(`${url} 을 받지 못했습니다(HTTP ${r.status}) — 관리자가 사내 Git 패키지 저장소에 올렸는지 확인하세요`);
    buf = Buffer.from(await r.arrayBuffer());
  } catch (e) { die(`${url} 에 닿지 않습니다: ${netErr(e)}${via()}`); }
  if (createHash("sha256").update(buf).digest("hex") !== t.sha256) die(`받은 ${t.file} 의 sha256 이 tools.json 과 다릅니다`);
  if (t.unpack === false) {
    mkdirSync(dest, {recursive: true});
    writeFileSync(join(dest, t.file), buf);
    return join(dest, t.file);
  }
  const tmp = join(tmpdir(), `kitdev-${process.pid}-${t.file}`);
  writeFileSync(tmp, buf);
  rmSync(dest, {recursive: true, force: true});
  mkdirSync(dest, {recursive: true});
  const r = run("tar", ["xf", tmp, "-C", dest]);
  rmSync(tmp, {force: true});
  if (r.status !== 0) die(`${t.file} 을 풀지 못했습니다: ${(r.stderr || "").trim()}`);
}

// 사내 Git 자격 증명 — 처음이면 Git Credential Manager 가 로그인 창을 띄운다
function gitToken(pub) {
  const u = new URL(pub);
  const input = `protocol=${u.protocol.replace(":", "")}\nhost=${u.host}\npath=git\n\n`;
  const r = run("git", ["credential", "fill"], {input, env: credEnv()});
  const pw = /^password=(.*)$/m.exec(r.stdout || "");
  if (r.status !== 0 || !pw) die(`사내 Git(${u.host}) 로그인 정보를 얻지 못했습니다 — ${WIN ? "Git for Windows(Git Credential Manager)가 설치돼 있는지 확인하고, " : "이 PC 데스크톱 화면에서 실행 중인지 확인하고(로그인 창), "}로그인 창이 뜨면 로그인하세요. (${(r.stderr || "").trim().slice(0, 200)})`);
  const user = /^username=(.*)$/m.exec(r.stdout)?.[1] || "";
  const back = verb => () => run("git", ["credential", verb], {input: r.stdout});
  // 저장(approve)은 같은 자격 증명이면 한 번만 — 사내 PC 는 Git Credential Manager 한 번이 십수 초라(2026-11-23 사내 PC 실측 13.7초)
  // 명령마다 approve 두 번이 그대로 기다림이 됐다(2026-11-26 이 PC 에서 ci 한 번에 도우미 5번 — fill · push 의 get·store · approve 두 번)
  const mark = join(homedir(), ".mcp-kit", "cred-approved"), sig = createHash("sha256").update(`${u.host}\n${user}\n${pw[1]}`).digest("hex");
  const approve = () => {
    if (readJson(mark)?.[u.host] === sig) return;
    back("approve")();
    try { mkdirSync(dirname(mark), {recursive: true}); writeFileSync(mark, JSON.stringify({...readJson(mark, {}), [u.host]: sig}), {mode: 0o600}); } catch {}
  };
  const reject = () => {
    back("reject")();
    try { const m = readJson(mark, {}); delete m[u.host]; writeFileSync(mark, JSON.stringify(m)); } catch {}
  };
  return {user, token: pw[1], approve, reject};
}

class Kit {
  constructor(pub) { this.pub = pub.replace(/\/+$/, ""); this.cred = null; }
  // 사내 Git 계정 하나로 — GCM 이 OAuth 토큰을 줬든 비밀번호 창에 넣은 비밀번호든 Basic <계정:값> 으로 키트·Gitea 둘 다 받는다
  auth() {
    this.cred ??= gitToken(this.pub);
    return `Basic ${Buffer.from(`${this.cred.user}:${this.cred.token}`).toString("base64")}`;
  }
  async call(method, path, body, {raw = false, git = false} = {}) {
    const url = git ? `${this.pub}/git/api/v1${path}` : `${this.pub}${path}`;
    let r;
    for (let i = 0; i < 2; i++) {
      const headers = {Authorization: this.auth(), ...(body ? {"Content-Type": "application/json"} : {})};
      const t0 = Date.now();
      try { r = await fetch(url, {method, headers, body: body ? JSON.stringify(body) : undefined, redirect: "manual"}); slow(`키트 ${method} ${path}`, t0); }
      catch (e) { die(`${this.pub} 에 닿지 않습니다: ${netErr(e)}${via()}`); }
      if (r.status !== 401) { if (!this.approved) { this.cred.approve(); this.approved = true; } break; }
      // 저장된 자격 증명이 낡았다(비밀번호 바뀜·지워진 토큰) — 지우고 GCM 로그인 창으로 한 번 다시 묻는다
      this.cred.reject();
      this.cred = null;
      if (i === 0) say("사내 Git 로그인이 거절됐습니다 — 저장된 자격 증명을 지우고 다시 묻습니다(로그인 창이 뜨면 사내 Git 계정으로 로그인하세요)");
    }
    if (r.status === 401) die("사내 서버가 로그인을 받아들이지 않았습니다 — 로그인 창에 사내 Git 계정·비밀번호를 넣었는지 확인하고 다시 실행하세요");
    const text = await r.text();
    if (!r.ok) return {status: r.status, error: (() => { try { return JSON.parse(text).detail || text; } catch { return text; } })().toString().slice(0, 600)};
    return {status: r.status, data: raw ? text : (text ? JSON.parse(text) : null)};
  }
  async must(method, path, body, opt) {
    const r = await this.call(method, path, body, opt);
    if (r.error !== undefined) die(`${method} ${path} → ${r.status}: ${r.error}`);
    return r.data;
  }
}

function ensureIgnore() {
  const f = join(WS, ".gitignore");
  const have = existsSync(f) ? readFileSync(f, "utf8") : "";
  // .claude/ = 이 PC 의 Claude 설정(플러그인을 프로젝트 범위로 깔면 생김) — ci 의 git add -A 가 MCP 저장소에 올리지 않게(2026-11-25 Azure 실측)
  const need = [".kit/", ".venv/", "__pycache__/", ".claude/"].filter(l => !have.split(/\r?\n/).includes(l));
  if (need.length) appendFileSync(f, (have && !have.endsWith("\n") ? "\n" : "") + need.join("\n") + "\n");
}

function writeBom(file, text) { writeFileSync(file, "﻿" + text, "utf8"); }

// 설치 스크립트에는 클라이언트 파일 해시가 들어 있다 — 지난번에 받은 것과 다르면 키트가 바뀐 것이니 다시 설치(setup·test 공용)
async function ensureKit(kit, force) {
  const script = join(KIT, WIN ? "install.ps1" : "install.sh");
  const body = await kit.must("GET", WIN ? "/download/install.ps1" : "/download/install.sh", null, {raw: true});
  const prev = existsSync(script) ? readFileSync(script, "utf8").replace(/^\uFEFF/, "") : null;
  if (!existsSync(join(KIT, "kit.json")) || force || prev !== body) {
    if (prev !== null && prev !== body) say("사내 키트가 바뀌어 시험 도구(mcp-test)를 새로 받습니다");
    say("시험 도구(mcp-test)를 받습니다 — 20초마다 '몇 % 완료되었습니다' 줄이 나오면 받는 중이니 끊지 말고 기다리세요");
    const code = (await kit.must("POST", "/api/dlcode")).code;
    const env = {...process.env, KIT_TOKEN: code, KIT_DIR: KIT};
    let r;
    if (WIN) {
      writeBom(script, body);
      // Claude Code 의 Git Bash 에서 뜨면 PATH 앞에 Git 의 GNU tar 가 있다 — 'D:\...' 를 원격 호스트 D 로 읽어 못 푼다(2026-11-17 사내 윈도우 PC 실측).
      // 윈도우 tar(System32) 를 앞에 두고, 출력은 UTF-8 로(파이프로 받으면 CP949 라 한글이 깨진다)
      const pk = Object.keys(env).find(k => k.toUpperCase() === "PATH") || "PATH";
      env[pk] = `${join(process.env.SystemRoot || "C:\\Windows", "System32")};${env[pk] || ""}`;
      r = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
        `[Console]::OutputEncoding = [Text.Encoding]::UTF8; & '${script.replace(/'/g, "''")}'; exit 0`], {cwd: WS, env, stdio: "inherit"});
    } else {
      writeFileSync(script, body);
      r = spawnSync("sh", [script], {cwd: WS, env, stdio: "inherit"});
    }
    if (r.status !== 0) die("시험 도구(mcp-test) 설치가 실패했습니다(위 출력 참고)");
  } else say(`시험 도구(mcp-test)는 최신입니다 (${KIT})`);
}

function kitAddr(a) {
  const pub = (a.kit || readJson(CONF)?.public || readJson(PLUGIN_KIT)?.public || "").replace(/\/+$/, "");
  if (!/^https:\/\/[^/]+/.test(pub)) die("사내 MCP 키트 주소가 필요합니다 — 예: mcp-setup --kit https://mcp.사내도메인");
  return pub;
}

function openBrowser(url) {
  const [cmd, argv] = WIN ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try { spawn(cmd, argv, {detached: true, stdio: "ignore"}).unref(); } catch { /* 못 열면 주소를 보고 직접 연다 */ }
}

// 환경 구성 첫 단계 — 계정이 있나부터. 없으면 가입 페이지, 있으면 Git Credential Manager 로그인 창
// 이 PC 저장소에 있는 사내 Git 자격 증명(창을 띄우지 않는다)
// 시간 제한 20분(SLOW_MS) — 프로그램 하나 뜨는 데 십수 초 걸리는 PC 가 있어(2026-11-23 사내 PC: credential fill 14.2초, 개발자 Claude 실측 git 7~9초 + GCM 18초)
// 옛 20초 제한이 'spawnSync git ETIMEDOUT' 로 끊었다. 입력을 기다리며 멈출 길(GCM 창·터미널 질문·ASKPASS)은 아래 환경 변수로 다 끄고, 오래 걸리면 15초마다 경과를 낸다
function storedCred(pub) {
  const u = new URL(pub);
  return new Promise(res => {
    const c = spawn("git", ["credential", "fill"], {cwd: WS, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      // VS Code·Cursor 터미널의 GIT_ASKPASS 는 입력을 기다리며 멈춘다 — 확인할 때는 끈다
      env: {...process.env, GCM_INTERACTIVE: "never", GCM_ALLOW_WINDOWSAUTH: "false", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: ""}});
    let out = "";
    const t0 = Date.now(), tick = setInterval(() => say(`사내 Git 저장 로그인 확인 중 — ${Math.round((Date.now() - t0) / 1000)}초째 (이 PC 는 git 이 뜨는 데 오래 걸립니다, 기다리면 됩니다)`), 15000);
    c.stdout.on("data", d => out += d);
    c.stderr.resume();
    const kill = setTimeout(() => { c.kill(); clearInterval(tick); die(`git credential fill 이 ${SLOW_MS / 60000}분 안에 끝나지 않았습니다 — 이 PC 에서 git·Git Credential Manager 가 뜨지 않거나 멈췄습니다. 터미널에서 'git credential-manager --version' 이 끝나는지 확인하세요`); }, SLOW_MS);
    c.on("error", e => { clearTimeout(kill); clearInterval(tick); die(`git 를 실행하지 못했습니다: ${e.message}`); });
    c.on("close", code => {
      clearTimeout(kill); clearInterval(tick);
      res(code !== 0 ? {} : {user: /^username=(.*)$/m.exec(out)?.[1], pw: /^password=(.*)$/m.exec(out)?.[1]});
    });
    c.stdin.end(`protocol=${u.protocol.replace(":", "")}\nhost=${u.host}\npath=git\n\n`);
  });
}

// 로그인은 됐는데 저장이 안 되면 명령마다 창이 다시 뜬다 — 리눅스 키링이 없거나 잠긴 PC(xrdp 세션 등, 2026-11-15 Azure 실측: GCM 'Object does not exist at path')
async function mustBeStored(pub) {
  if (WIN || (await storedCred(pub)).pw) return;
  die("사내 Git 로그인은 됐지만 이 PC 키링에 저장하지 못했습니다 — 데스크톱 로그인 키링(gnome-keyring 'login')이 없거나 잠겨 있습니다. " +
      "데스크톱 화면에서 로그인한 세션인지 확인하고, 원격 데스크톱(xrdp) 세션이면 관리자에게 xrdp 로그인에도 pam_gnome_keyring 을 켜 달라고 하세요(관리자 가이드 '개발자 PC (리눅스)')");
}

async function login(a) {
  const pub = kitAddr(a);
  if (a.signup) {
    const url = `${pub}/git/user/sign_up`;
    openBrowser(url);
    say(`KITDEV-SIGNUP: 브라우저에 사내 Git 가입 페이지를 열었습니다 — ${url}`);
    say("가입을 마치면 알려 주세요. 그다음 로그인 창(Git Credential Manager)에 그 계정을 넣습니다.");
    return;
  }
  if (a.check) {
    // 창을 띄우지 않고 저장된 것만 본다 — 없거나 키트가 거절하면 '없음'
    const {user, pw} = await storedCred(pub);
    let ok = false;
    if (user && pw) {
      try {
        const res = await fetch(`${pub}/api/download`, {headers: {Authorization: `Basic ${Buffer.from(`${user}:${pw}`).toString("base64")}`}, redirect: "manual"});
        ok = res.status === 200;
      } catch (e) { die(`${pub} 에 닿지 않습니다: ${netErr(e)}${via()}`); }
    }
    say(ok ? `KITDEV-LOGIN: 로그인돼 있음 — 계정 ${user}` : "KITDEV-LOGIN: 저장된 로그인 없음 — 사용자에게 사내 Git 계정이 있는지 묻는다");
    return;
  }
  await ensureGcm(pub);
  const kit = new Kit(pub);
  await kit.must("GET", "/api/download");
  kit.cred.approve();
  await mustBeStored(pub);
  say(`KITDEV-LOGIN: 로그인 확인 — 계정 ${kit.cred.user} (다음부터는 묻지 않습니다)`);
}

async function setup(a) {
  if (!WIN && process.platform !== "linux") die("사내 MCP 개발 키트는 윈도우와 리눅스 개발자 PC 를 지원합니다");
  const pub = kitAddr(a);
  if (run("git", ["--version"]).status !== 0) die("git 이 없습니다 — Git for Windows 를 설치하세요");
  mkdirSync(KIT, {recursive: true});
  step("사내 키트 로그인 확인");
  await ensureGcm(pub);
  const kit = new Kit(pub);
  const me = await kit.must("GET", "/api/download");
  kit.cred.approve();
  say(`사내 키트 ${pub} 로그인 확인`);

  // 1) 워크스페이스에 mcp-test (사내 설치 스크립트를 KIT_DIR 로)
  step("시험 도구(mcp-test) 받기");
  await ensureKit(kit, a.reinstall);

  // 2) 사내 Git 저장소 연결
  step("사내 Git 저장소 연결");
  let repo = readJson(CONF)?.repo;
  const origin = git("remote", "get-url", "origin");
  if (origin.ok && origin.out.startsWith(`${pub}/git/`)) {
    repo = origin.out.slice(`${pub}/git/`.length).replace(/\.git$/, "");
  } else if (origin.ok) {
    die(`이 폴더는 이미 다른 저장소(${origin.out})에 연결돼 있습니다 — 빈 폴더나 사내 Git 저장소에서 실행하세요`);
  } else {
    if (!a.name) die("새 이름이 필요합니다 — mcp-setup --kit <주소> --name <영문 소문자 이름> [--kind mcp|skill|plugin] [--desc <설명>]");
    const kind = a.kind || "mcp";
    if (!["mcp", "skill", "plugin"].includes(kind)) die("--kind 는 mcp · skill · plugin 중 하나");
    const p = await kit.call("POST", "/api/projects", {name: a.name, description: a.desc || "", kind});
    if (p.error !== undefined && p.status !== 409 && !/already|exist|이미/i.test(p.error)) die(`저장소를 만들지 못했습니다: ${p.error}`);
    repo = p.data?.repo || `${kit.cred.user}/${a.name}`;
    if (!existsSync(join(WS, ".git"))) mustGit("init", "-q", "-b", "main");
    mustGit("remote", "add", "origin", `${pub}/git/${repo}.git`);
  }
  // 시작 코드 받기 — 처음이든, 지난번에 받다 멈춘 폴더(원격만 연결되고 로컬 커밋이 없음)든
  if (!git("rev-parse", "--verify", "-q", "HEAD").ok) {
    mustGit("fetch", "-q", "origin");
    if (git("rev-parse", "--verify", "-q", "origin/main").ok) {
      mustGit("checkout", "-q", "-f", "-B", "main", "origin/main");
      mustGit("branch", "-q", "--set-upstream-to=origin/main", "main");
    }
  }
  // 3) CI 워크플로(사내 기본값) — 없으면 넣는다
  const wf = join(WS, ".gitea", "workflows", "kit-ci.yml");
  if (!existsSync(wf)) {
    mkdirSync(join(WS, ".gitea", "workflows"), {recursive: true});
    writeFileSync(wf, await kit.must("GET", "/api/ci/workflow", null, {raw: true}));
    say("CI 워크플로(.gitea/workflows/kit-ci.yml)를 넣었습니다 — 다음 mcp-run 때 함께 올라갑니다");
  }
  ensureIgnore();
  if (!git("config", "user.email").ok) {
    mustGit("config", "user.name", me.name || kit.cred.user);
    mustGit("config", "user.email", `${kit.cred.user}@users.noreply`);
  }
  writeFileSync(CONF, JSON.stringify({public: pub, repo}, null, 1));
  say(`설치 끝 — 저장소 ${pub}/git/${repo} · 시험 도구 ${KIT}`);

  // 4) 환경 점검 — 설치만으로 '준비됐다'고 하지 않는다. 이 PC 에서 MCP 를 띄워 툴 목록을 받고 툴을 불러 결과가 오는지까지 본다
  await envCheck();
}

async function envCheck() {
  say("환경 점검 — 이 PC 에서 MCP 를 띄워 툴 목록을 받고 툴을 부를 수 있는지 봅니다");
  // 점검이 끝날 때까지 기다린다 — 줄이 나오는 대로 보여 주고, 출력이 20분(SLOW_MS) 동안 하나도 안 바뀔 때만 멈춘 것으로 보고 끝낸다(출력이 나오면 다시 센다)
  // KIT_SANDBOX_AUDIT_ASK — 회사 환경 mxc + 샌드박스 자동감사 on 인데 이 환경의 AI 판단 기록이 없으면 점검이 MXC 전에 멈추고 KIT-SANDBOX-AUDIT 줄을 낸다
  const c = spawn(process.execPath, [join(KIT, "client", "mcp-test.mjs"), "check"], {cwd: WS, env: {...process.env, KIT_DIR: KIT, KIT_SANDBOX_AUDIT_ASK: "1"}, stdio: ["ignore", "pipe", "pipe"], windowsHide: true});
  let out = "", part = "", last = Date.now(), idle = false;
  const seen = d => {
    last = Date.now(); out += d; part += d;
    const lines = part.split(/\r?\n/); part = lines.pop();
    for (const l of lines) {
      if (!l.trim()) continue;
      if (/점검용 MCP 서버를 띄워/.test(l)) step("환경 점검(MCP 띄우기 · 툴 목록 · 툴 호출)");
      say(l.replace(/^mcp-test: /, "  "));
    }
  };
  c.stdout.on("data", seen);
  c.stderr.on("data", seen);
  const watch = setInterval(() => { if (Date.now() - last >= SLOW_MS) { idle = true; c.kill(); } }, 15000);
  const code = await new Promise(res => { c.on("exit", res); c.on("error", e => { out += e.message; res("error"); }); });
  clearInterval(watch);
  if (part.trim()) say(part.replace(/^mcp-test: /, "  "));
  if (idle) die(`환경 점검 출력이 ${SLOW_MS / 60000}분 동안 바뀌지 않아 멈춘 것으로 보고 끝냈습니다 — 마지막 줄: ${out.trim().split(/\r?\n/).pop()}`);
  const need = /KIT-SANDBOX-AUDIT: (.+)/.exec(out)?.[1];
  if (need) {
    REC.audit = true;
    console.log(`KITDEV-SANDBOX-AUDIT: ${need.trim()} — 개발 환경은 아직 준비되지 않았습니다. sandbox-probe 로 신호를 읽고 이미 샌드박스 안인지 판단해 `
      + `sandbox-decide inside <종류> | host --why "<근거>" 로 기록한 뒤 check 를 다시 실행하세요`);
    process.exit(5);
  }
  if (!/KIT-ENV-OK/.test(out)) die(`환경 점검을 통과하지 못해 개발 환경이 아직 준비되지 않았습니다 — ${/KIT-ENV-FAIL: (.+)/.exec(out)?.[1] || `점검 종료 ${code}`}`);
  say(`KITDEV-STEP ${steps.length}/${steps.length} (100%) 끝`);
  console.log("KITDEV-READY: 개발 환경 점검 통과");
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 실패 로그에서 Claude 가 볼 부분만 — KITCI-FAIL 줄과 그 앞 40줄
function failTail(log) {
  const lines = log.split(/\r?\n/).map(l => l.replace(/^\S+Z\s/, ""));
  const i = lines.findIndex(l => l.includes("KITCI-FAIL"));
  const end = i >= 0 ? i + 1 : lines.length;
  return lines.slice(Math.max(0, end - 40), end).join("\n");
}

async function ciResult(kit, repo, sha, quiet) {
  const t0 = Date.now();
  let last = "";
  for (;;) {
    const st = await kit.call("GET", `/repos/${repo}/commits/${sha}/status`, null, {git: true});
    const state = st.data?.state;
    const n = st.data?.statuses?.length || 0;
    if (n && state && state !== "pending") return st.data;
    const now = n ? "검사 중" : "CI 대기 중(러너 배정 전)";
    if (!quiet && now !== last) { say(`… ${now}`); last = now; }
    if (Date.now() - t0 > 20 * 60e3) die("CI 가 20분 안에 끝나지 않았습니다 — 사내 CI 러너 상태를 관리자에게 확인하세요");
    await sleep(3000);
  }
}

async function failureLog(kit, repo, sha) {
  const runs = await kit.call("GET", `/repos/${repo}/actions/runs?head_sha=${sha}&limit=5`, null, {git: true});
  const run1 = (runs.data?.workflow_runs || []).find(r => r.head_sha === sha);
  if (!run1) return "(실행 기록을 찾지 못했습니다)";
  const jobs = await kit.call("GET", `/repos/${repo}/actions/runs/${run1.id}/jobs`, null, {git: true});
  const bad = (jobs.data?.jobs || []).find(j => j.conclusion === "failure") || (jobs.data?.jobs || [])[0];
  if (!bad) return "(작업을 찾지 못했습니다)";
  const steps = (bad.steps || []).map(s => `${s.conclusion === "failure" ? "✗" : s.conclusion === "success" ? "✓" : "·"} ${s.name}`).join("\n");
  const log = await kit.call("GET", `/repos/${repo}/actions/jobs/${bad.id}/logs`, null, {git: true, raw: true});
  return `${steps}\n---\n${log.data ? failTail(log.data) : `(로그를 받지 못했습니다: ${log.error})`}\n---\n전체 로그: ${run1.html_url || ""}`;
}

// 같은 커밋을 다시 올리면 Gitea 는 CI 를 새로 돌리지 않는다 — 이미 실패로 끝난 결과가 있으면 그 실행을 다시 돌린다(서버 쪽이 고쳐진 경우)
async function rerunIfStale(kit, repo, sha) {
  const st = await kit.call("GET", `/repos/${repo}/commits/${sha}/status`, null, {git: true});
  if (!st.data?.statuses?.length || ["pending", "success"].includes(st.data.state)) return;
  const runs = await kit.call("GET", `/repos/${repo}/actions/runs?head_sha=${sha}&limit=5`, null, {git: true});
  const run1 = (runs.data?.workflow_runs || []).find(r => r.head_sha === sha);
  if (!run1) return;
  const r = await kit.call("POST", `/repos/${repo}/actions/runs/${run1.id}/rerun`, null, {git: true});
  if (r.error !== undefined) die(`이 커밋의 CI 를 다시 돌리지 못했습니다(${r.status}: ${r.error})`);
  say(`이 커밋은 전에 CI 가 ${st.data.state} 로 끝났습니다 — 다시 돌립니다(실행 #${run1.run_number || run1.id})`);
  for (let i = 0; i < 40; i++) {
    const now = await kit.call("GET", `/repos/${repo}/commits/${sha}/status`, null, {git: true});
    if (now.data?.state === "pending" || !now.data?.statuses?.length) return;
    await sleep(1500);
  }
  die("CI 를 다시 돌리라고 했지만 60초 안에 시작되지 않았습니다 — 사내 CI 러너 상태를 관리자에게 확인하세요");
}

// 개발감사 — push 하고 마지막으로 통과한 커밋과 비교해 바뀐 파일만 검사 세트 basic/(SkillSpector 등)로(키트가 바로 돌려 준다).
// 통과한 커밋만 test 로 띄운다. 사내 CI 워크플로는 push 마다 뒤에서 돌고 배포 요청(deploy) 때 확인한다
async function ci(a) {
  const c = conf();
  const kit = new Kit(c.public);
  ensureIgnore();
  mustGit("add", "-A");
  if (git("diff", "--cached", "--quiet").ok === false) mustGit("commit", "-q", "-m", a.m || `kit-dev ${new Date().toISOString().slice(0, 16)}`);
  const sha = mustGit("rev-parse", "HEAD");
  const tree = mustGit("rev-parse", "HEAD^{tree}");
  const prev = readJson(LAST);
  if (prev?.tree === tree && prev.ok && prev.audit === "dev" && git("rev-parse", "origin/main").out === sha) {
    say(`개발감사 통과(이미 검사한 내용 — ${prev.sha.slice(0, 12)}) · 다시 돌리지 않습니다`);
    return;
  }
  // 방금 받은 자격 증명을 push 에 헤더로 준다 — git 이 도우미(Git Credential Manager)를 다시 부르지 않게(get·store 두 번).
  // 명령줄이 아니라 환경 변수(GIT_CONFIG_*)로 넘겨 다른 프로세스 목록에 보이지 않는다
  const hdr = kit.auth(), n = Number(process.env.GIT_CONFIG_COUNT) || 0;
  const push = run("git", ["push", "-q", "origin", "HEAD:main"], {env: {...process.env, GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: `http.${c.public.replace(/\/+$/, "")}/.extraHeader`, [`GIT_CONFIG_VALUE_${n}`]: `Authorization: ${hdr}`}});
  if (push.status !== 0) die(`push 실패: ${(push.stderr || "").trim()}`);
  kit.cred.approve();
  return devAudit(kit, c, sha, tree);
}

async function devAudit(kit, c, sha, tree) {
  say(`올림 ${sha.slice(0, 12)} — 개발감사(바뀐 파일만)`);
  const t0 = Date.now();
  const r = await kit.must("POST", "/api/ci/basic", {repo: c.repo, sha});
  const sec = Math.round((Date.now() - t0) / 1000);
  const ok = r.verdict === "통과";
  writeFileSync(LAST, JSON.stringify({sha, tree, ok, audit: "dev", at: new Date().toISOString(), sec}, null, 1));
  say(`  비교 기준 ${r.base ? r.base.slice(0, 12) : "없음(처음 — 전체 파일)"} · 검사한 파일 ${r.files}개`);
  for (const st of r.steps || []) say(`  - ${st.name}: ${st.ok ? "통과" : "오류 " + (st.error || "")} (${st.sec}초, 걸린 것 ${st.findings ?? 0})`);
  for (const f of (r.findings || []).slice(0, 20)) say(`  [${f.severity}] ${f.title} — ${f.file || ""}${f.line ? ":" + f.line : ""}`);
  if (ok) { say(`개발감사 통과 ${sha.slice(0, 12)} (위험 점수 ${r.risk_score ?? 0}/100, ${sec}초) — 이제 mcp-run 의 시험(test)을 할 수 있습니다`); return; }
  say(`KITCI-FAIL: 개발감사 실패 — 위험 점수 ${r.risk_score ?? "?"}/100(51점 이상이거나 critical 이면 차단, 검사 단계 오류도 실패). 위 항목을 고친 뒤 다시 ci`);
  process.exit(1);
}

function venvPython() { return join(WS, ".venv", WIN ? "Scripts\\python.exe" : "bin/python"); }

// 파이썬 찾기 — 윈도우는 py 런처가 없는 PC 가 있다(python.org 설치에서 런처를 끄거나 MSYS2 만 있는 PC, 2026-11-17 실측).
// py → python → python3 순으로 보고, 3.11 이상이면서 가상환경이 윈도우 배치(.venv\Scripts)인 것만 쓴다 — MSYS2·Cygwin 파이썬은 .venv/bin 이라 시험기가 못 찾는다
function findPython() {
  const probe = "import sys,sysconfig;print(sys.version_info>=(3,11) and (sys.platform!='win32' or sysconfig.get_path('scripts','venv',{'base':'x'}).endswith('Scripts')))";
  const tries = WIN ? [["py", ["-3"]], ["python", []], ["python3", []]] : [["python3", []], ["python", []]];
  const seen = [];
  for (const [cmd, pre] of tries) {
    const r = spawnSync(cmd, [...pre, "-c", probe], {encoding: "utf8"});
    if (r.error || r.status !== 0) continue;
    if (r.stdout.trim() === "True") return [cmd, pre];
    const w = spawnSync(cmd, [...pre, "-c", "import sys;print(sys.executable, sys.version.split()[0])"], {encoding: "utf8"});
    seen.push((w.stdout || cmd).trim());
  }
  const why = seen.length ? `찾은 파이썬은 쓸 수 없습니다(3.11 미만이거나 MSYS2·Cygwin 판): ${seen.join(", ")}` : "파이썬을 찾지 못했습니다";
  die(`${why} — ${WIN ? "python.org 의 윈도우용 Python 3.11 이상을 설치하세요(winget install -e --id Python.Python.3.13). 설치 후 새 터미널에서 다시" : "Python 3.11 이상을 설치하세요"}`);
}

// 가상환경은 pip 없이 만들고 pip 는 사내 Git 패키지 저장소의 단일 파일판(pip.pyz)으로 — Ubuntu 기본 Python 은 python3-venv(ensurepip)가
// 없어 'python3 -m venv' 가 실패한다(2026-11-15 Azure 리눅스 PC 실측). 회사 pip 설정(사내 미러)은 그대로 따른다
async function ensureVenv(c) {
  const marker = join(WS, ".venv", ".kitdev-installed");
  const sig = createHash("sha256").update(["requirements.txt", "pyproject.toml"].map(f => existsSync(join(WS, f)) ? readFileSync(join(WS, f)) : "").join("\0")).digest("hex");
  if (existsSync(marker) && readFileSync(marker, "utf8") === sig) return;
  if (!existsSync(venvPython())) {
    const [cmd, pre] = findPython();
    const r = run(cmd, [...pre, "-m", "venv", "--without-pip", ".venv"], {stdio: "inherit"});
    if (r.status !== 0) die("가상환경(.venv)을 만들지 못했습니다 — 파이썬 3.11 이상이 필요합니다");
  }
  const t = readJson(join(dirname(fileURLToPath(import.meta.url)), "..", "tools.json"))?.tools?.["pip/any"];
  let pip = t && join(homedir(), ".mcp-kit", "pip", t.file);
  if (!pip || !existsSync(pip)) pip = await fetchTool(c.public, "pip/any", join(homedir(), ".mcp-kit", "pip"));
  const r = run(venvPython(), [pip, "install", "-q", "--disable-pip-version-check", "-e", "."], {stdio: "inherit"});
  if (r.status !== 0) die("이 PC 의 .venv 에 MCP 를 설치하지 못했습니다(위 출력 참고)");
  writeFileSync(marker, sig);
}

// 개발자 주간 LLM 한도(배포 검사) — 배포 요청할 때 알린다
async function budgetLine(kit) {
  const r = await kit.call("GET", "/api/devkit/budget");
  if (!r.data) return;
  const b = r.data;
  // 1센트 아래도 0 으로 보이지 않게(시험 한 번은 보통 $0.00x)
  const usd = v => `$${v > 0 && v < 0.01 ? v.toFixed(4) : v.toFixed(2)}`;
  const lim = b.limit_usd ? usd(b.limit_usd) : "무제한";
  say(`이번 주 LLM 사용 ${usd(b.spent_usd)} / 한도 ${lim}${b.left_usd != null ? ` (남은 ${usd(b.left_usd)})` : ""} — 월요일 0시에 다시 시작`);
  if (b.over) say("  한도를 다 써서 배포 요청이 막힙니다 — 관리자에게 한도를 늘려 달라고 하세요");
}

// skill · plugin 시험 — 키트가 마켓플레이스에 올릴 모양 그대로 플러그인 폴더를 만들어 Claude Code 로 검사(claude plugin validate)
const BUNDLE_SKIP = new Set([".git", ".gitea", ".github", ".kit", ".venv", "node_modules", "kit-mcp.json", ".gitignore"]);
function bundleTest(m) {
  const out = join(KIT, "plugin", m.name);
  rmSync(out, {recursive: true, force: true});
  mkdirSync(join(out, ".claude-plugin"), {recursive: true});
  const tops = m.kind === "skill" ? new Set(["skills", "commands", "agents"]) : null;
  for (const e of readdirSync(WS, {withFileTypes: true})) {
    if (BUNDLE_SKIP.has(e.name) || (tops && !tops.has(e.name))) continue;
    cpSync(join(WS, e.name), join(out, e.name), {recursive: true});
  }
  const pj = join(out, ".claude-plugin", "plugin.json");
  const base = readJson(pj) || {};
  writeFileSync(pj, JSON.stringify({...base, name: m.name, version: m.version || base.version || "0.1.0", description: base.description || m.description || m.name}, null, 2));
  const list = [];
  for (const d of ["skills", "commands", "agents"]) {
    if (!existsSync(join(out, d))) continue;
    for (const e of readdirSync(join(out, d), {withFileTypes: true})) {
      if (d === "skills" && e.isDirectory() && existsSync(join(out, d, e.name, "SKILL.md"))) list.push(`스킬 ${e.name}`);
      else if (d !== "skills" && e.name.endsWith(".md")) list.push(`${d === "commands" ? "명령 /" : "에이전트 "}${e.name.slice(0, -3)}`);
    }
  }
  if (existsSync(join(out, "hooks"))) list.push("훅(hooks/) — 배포감사에서 관리자 검토");
  if (existsSync(join(out, ".mcp.json"))) list.push(".mcp.json — 배포감사에서 막힘(MCP 는 kind mcp 저장소로)");
  say(`플러그인 폴더 ${out}`);
  say(`들어 있는 것: ${list.join(" · ") || "없음"}`);
  // claude 가 없는 PC 도 있다 — 못 띄우면 건너뛴다(run 은 못 띄우면 멈추므로 spawnSync 로) · 윈도우 npm 판은 claude.cmd 라 셸로
  const v = spawnSync("claude", ["plugin", "validate", `"${out}"`], {cwd: WS, encoding: "utf8", shell: true, windowsHide: true});
  if (v.error || v.status === null || /not (found|recognized)|찾을 수 없|인식되지/i.test(v.stderr || "")) say("claude 명령을 찾지 못해 형식 검사(claude plugin validate)는 건너뜀");
  else {
    say((v.stdout + v.stderr).trim().split(/\r?\n/).slice(-15).join("\n"));
    if (v.status !== 0) die("claude plugin validate 실패 — 위 내용을 고친 뒤 ci → test");
  }
  if (!list.length) die("플러그인에 든 것이 없습니다(skills/ · commands/ · agents/ · hooks/)");
  say(`KITDEV-TEST-OK: 이 PC 의 Claude Code 에서 써 보려면 새 터미널에서  claude --plugin-dir "${out}"`);
}

async function test(a) {
  const c = conf();
  const m = readJson(join(WS, "kit-mcp.json")) || {};
  if (m.kind === "skill" || m.kind === "plugin") {
    if (git("status", "--porcelain").out) die("개발감사를 거치지 않은 변경이 있습니다 — 먼저 ci 로 올려 통과시키세요");
    const sha = mustGit("rev-parse", "HEAD"), last = readJson(LAST);
    if (!last || last.sha !== sha || !last.ok || last.audit !== "dev") die(`지금 코드(${sha.slice(0, 12)})는 개발감사를 통과하지 않았습니다. 먼저 ci`);
    return bundleTest(m);
  }
  const [, what, tool] = a._;
  if (what !== "tools" && !(what === "call" && tool)) die("사용: test tools  |  test call <툴 이름> [--args <JSON> | --args-file <JSON 파일>]");
  if (git("status", "--porcelain").out) die("개발감사를 거치지 않은 변경이 있습니다 — 먼저 ci 로 올려 통과시키세요");
  const sha = mustGit("rev-parse", "HEAD");
  const last = readJson(LAST);
  if (!last || last.sha !== sha || !last.ok || last.audit !== "dev") die(`지금 코드(${sha.slice(0, 12)})는 개발감사를 통과하지 않았습니다. 먼저 ci`);
  say(`개발감사를 통과한 커밋(${sha.slice(0, 12)})으로 시험합니다`);
  const kit = new Kit(c.public);
  await ensureKit(kit);
  await ensureVenv(c);
  // 실행 토큰을 여기서 받아 mcp-test 에 넘긴다 — mcp-test 가 Git 자격 증명을 다시 묻지 않게(사내 PC 는 한 번에 십수 초).
  // 넘겨받은 토큰을 읽자마자 환경에서 지우는 mcp-test(키트 v1.0.95~)에만 — 옛 mcp-test 는 환경을 그대로 시험하는 MCP 에 물려준다
  const runEnv = {...process.env, KIT_DIR: KIT};
  if (/KIT_RUN_TOKEN/.test((() => { try { return readFileSync(join(KIT, "client", "lib", "server.mjs"), "utf8"); } catch { return ""; } })())) {
    const rt = await kit.call("POST", "/api/devkit/run-token");
    if (rt.data?.token) runEnv.KIT_RUN_TOKEN = rt.data.token;
    // goose 시험(회사 환경 'goose 시험' on)에 넣을 LLM 게이트웨이 전용 토큰 — mcp-test 가 읽자마자 환경에서 지운다
    if (rt.data?.llm_token) runEnv.KIT_LLM_TOKEN = rt.data.llm_token;
  }
  const entry = a["with-extension"] || readJson(join(WS, "kit-mcp.json"))?.entry || die("kit-mcp.json 에 entry 가 없습니다");
  say(`MCP 를 이 PC 에서 띄워 ${what === "tools" ? "툴 목록을 받습니다" : `툴 ${tool} 을 부릅니다`} — MCP: ${entry}`);
  // mcp-test.cmd 를 shell 로 띄우면 Node 가 인자를 따옴표 없이 이어 붙여 공백 든 인자가 쪼개진다 — node 로 바로
  const argv = [join(KIT, "client", "mcp-test.mjs"), what, ...(tool ? [tool] : []), "--with-extension", entry,
    ...(a.args !== undefined ? ["--args", a.args] : []), ...(a["args-file"] ? ["--args-file", a["args-file"]] : [])];
  if (process.stdin.isTTY) {
    const child = spawn(process.execPath, argv, {cwd: WS, stdio: "inherit", env: runEnv});
    child.on("exit", code => process.exit(code ?? 1));
    return;
  }
  // Claude 가 부른 시험 — 뒤에서 돌리고 출력을 이어서 보여 준다(Claude 의 명령 시간 제한에 걸리지 않게)
  rmSync(RUN, {recursive: true, force: true});
  mkdirSync(RUN, {recursive: true});
  writeFileSync(join(RUN, "run.json"), JSON.stringify({argv}));
  const b = spawn(process.execPath, [SELF, "_bg"], {cwd: WS, detached: true, stdio: "ignore", windowsHide: true, env: runEnv});
  b.on("error", e => die(`시험을 뒤에서 띄우지 못했습니다: ${e.message}`));
  if (b.pid) writeFileSync(join(RUN, "bg.pid"), String(b.pid));
  b.unref();
  await follow();
}

const RUN = join(KIT, "run");
const SELF = fileURLToPath(import.meta.url);

// 뒤에서 도는 시험 — 출력은 run/log.txt, 끝나면 run/exit.json
function bg() {
  const {argv} = readJson(join(RUN, "run.json"));
  const fd = openSync(join(RUN, "log.txt"), "a");
  const end = code => { try { closeSync(fd); } catch {} writeFileSync(join(RUN, "exit.json"), JSON.stringify({code})); process.exit(0); };
  const child = spawn(process.execPath, argv, {cwd: WS, stdio: ["ignore", fd, fd], windowsHide: true, env: process.env});
  // 못 띄우면(EPERM 등) exit 가 오지 않는다 — 까닭을 남기고 끝내야 follow 가 20분을 헛기다리지 않는다
  child.on("error", e => { appendFileSync(join(RUN, "log.txt"), `KITDEV-FAIL: mcp-test 를 띄우지 못했습니다: ${e.message}\n`); end(1); });
  child.on("exit", code => end(code ?? 1));
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
// 새 출력을 보이고, 끝나면 멈춘다
async function follow() {
  if (!existsSync(join(RUN, "run.json"))) die("뒤에서 도는 시험이 없습니다 — 먼저 test");
  const st = readJson(join(RUN, "state.json"), {off: 0});
  const t0 = Date.now();
  for (;;) {
    const log = join(RUN, "log.txt");
    if (existsSync(log) && statSync(log).size > st.off) {
      const buf = readFileSync(log);
      process.stdout.write(buf.subarray(st.off));
      st.off = buf.length;
      writeFileSync(join(RUN, "state.json"), JSON.stringify(st));
    }
    const done = readJson(join(RUN, "exit.json"));
    if (done) process.exit(done.code);
    // 뒤 프로세스가 결과 없이 사라졌으면(강제 종료·재부팅) 기다리지 않는다
    const pf = join(RUN, "bg.pid"), pid = existsSync(pf) ? Number(readFileSync(pf, "utf8")) : 0;
    if (pid && !alive(pid) && !readJson(join(RUN, "exit.json"))) die(`뒤에서 돌던 시험(프로세스 ${pid})이 결과 없이 끝났습니다 — 출력: ${join(RUN, "log.txt")}. 다시 test`);
    if (Date.now() - t0 > 20 * 60e3) { say("시험이 아직 진행 중입니다 — 이어서 보려면 wait"); process.exit(0); }
    await sleep(500);
  }
}

async function deploy() {
  const c = conf();
  const kit = new Kit(c.public);
  await budgetLine(kit);
  if (git("status", "--porcelain").out) die("올리지 않은 변경이 있습니다 — 먼저 ci 로 올려 통과시키세요");
  const sha = mustGit("rev-parse", "HEAD");
  git("fetch", "-q", "origin");
  if (git("rev-parse", "origin/main").out !== sha) die("사내 Git 의 main 이 지금 코드와 다릅니다 — 먼저 ci");
  // 배포감사 전 조건 — 사내 CI(빌드·tools/list·테스트·저장소 전체 키트 검사)는 push 마다 뒤에서 돈다. 그 결과를 기다려 확인한다
  say(`배포감사 전에 사내 CI 결과를 확인합니다(커밋 ${sha.slice(0, 12)})`);
  await rerunIfStale(kit, c.repo, sha);
  const st = await ciResult(kit, c.repo, sha);
  if (st.state !== "success") { say(`사내 CI 실패 ${sha.slice(0, 12)} (상태 ${st.state})`); say(await failureLog(kit, c.repo, sha)); process.exit(1); }
  const gate = await kit.must("GET", `/api/ci/gate?repo=${encodeURIComponent(c.repo)}&ref=main`);
  if (!gate.ok) die(`CI 를 통과하지 않은 커밋입니다(${gate.why.join(", ")}) — 고친 뒤 ci 로 올리고 다시 deploy`);
  const r = await kit.must("POST", "/api/requests", {repo: c.repo, ref: "main"});
  writeFileSync(join(KIT, "last-request.json"), JSON.stringify({id: r.id, sha}, null, 1));
  say(`배포 요청 ${r.id} 을 냈습니다 (커밋 ${sha.slice(0, 12)}) — 배포감사(저장소 전체 중앙 검사)가 끝나면 관리자가 승인합니다`);
  say(`화면: ${c.public}/mcp  ·  상태 보기: status ${r.id}`);
}


const STATUS = {queued: "검사 대기", running: "검사 중", done: "검사 끝"};
const DECISION = {pending: "관리자 승인 대기", approved: "승인 — Claude 에 배포됨", rejected: "반려"};

// 승인된 MCP 가 이 PC 의 회사 Claude 에 들어왔는지 — 플러그인 설치 · 조직 허용 목록(이 PC 에 내려온 조직 설정 사본) 등록
function deployedHere(name) {
  const home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const market = readJson(PLUGIN_KIT)?.marketplace || "local-mcp-dev-marketplace";
  const key = `${name}@${market}`;
  const rec = [].concat(readJson(join(home, "plugins", "installed_plugins.json"), {})?.plugins?.[key] || [])[0];
  const srv = rec?.installPath ? readJson(join(rec.installPath, ".mcp.json"))?.mcpServers?.[name] : null;
  const cmd = srv ? JSON.stringify([srv.command, ...(srv.args || [])]) : null;
  const rs = readJson(join(home, "remote-settings.json")) || {};
  const listed = cmd && Array.isArray(rs.allowedMcpServers) ? rs.allowedMcpServers.some(e => JSON.stringify(e?.serverCommand) === cmd) : null;
  return {key, market, installed: !!rec, version: rec?.version, listed, onlyManaged: rs.allowManagedMcpServersOnly === true};
}

function deployGuide(r) {
  if (r.decision !== "approved") return;
  const d = deployedHere(r.name);
  say(`배포 확인 — ${r.name}`);
  say("  ✓ 관리자 승인됨 · 사내 마켓플레이스에 올라감");
  if (!d.installed) {
    say(`  ✗ 이 PC 의 Claude 에 아직 설치 안 됨 — 설치: claude plugin marketplace update ${d.market} && claude plugin install ${d.key}`);
    return;
  }
  say(`  ✓ 이 PC 에 플러그인 설치됨 (${d.key}${d.version ? " " + d.version : ""})`);
  if (d.onlyManaged && d.listed === false) {
    say("  ✗ 회사 Claude 허용 목록에 아직 없음 — 관리자가 Claude 관리자 설정에 등록해야 뜹니다(이 PC 의 조직 설정은 Claude 를 다시 켤 때 새로 받으니, 관리자 등록 뒤 다시 켜서 확인)");
    return;
  }
  say(`  ✓ 배포 완료 — Claude 를 다시 켜면(/exit 뒤 claude) MCP ${r.name} 를 쓸 수 있습니다`);
  // 사내 마켓플레이스 자동 갱신은 Claude 가 첫 메시지를 받은 뒤 최대 10분 안에 돌고 다음 실행부터 적용된다(Claude Code 문서 · 2026-11-15 Azure 확인)
  say(`  · 고친 판이 회사 Claude 에 닿는 때: 첫 메시지 뒤 최대 10분 안에 받아 그다음 실행부터. 바로 받으려면 claude plugin marketplace update ${d.market} && claude plugin update ${d.key}`);
}

async function status(a) {
  const c = conf();
  const kit = new Kit(c.public);
  const id = a._[1] || readJson(join(KIT, "last-request.json"))?.id || die("요청 번호가 없습니다 — status <요청 번호>");
  const r = await kit.must("GET", `/api/requests/${encodeURIComponent(id)}`);
  const v = r.result?.effective_verdict || r.result?.verdict;
  say(`요청 ${r.id} · ${r.name} · ${STATUS[r.status] || r.status}${v ? ` · 검사 판정 ${v}` : ""} · ${DECISION[r.decision] || r.decision}${r.reason ? ` · 사유: ${r.reason}` : ""}`);
  for (const f of (r.result?.findings || []).slice(0, 15)) {
    say(`  [${f.severity}${f.level ? " · " + f.level : ""}] ${f.title} — ${f.file || ""}${f.line ? ":" + f.line : ""}`);
    if (f.explain) say(`      설명: ${f.explain.slice(0, 600)}`);
    if (f.patch?.text) say(`      고치는 법: ${f.patch.text.slice(0, 600)}`);
  }
  deployGuide(r);
}

// 비밀값 입력 창 — 값은 이 프로세스 메모리로만 오고 바로 키트로 간다(Claude 가 보는 출력에 찍지 않는다)
async function askSecret(name) {
  const msg = `사내 MCP 비밀값 ${name} 을 넣어 주세요 — 사내 키 저장소에만 저장됩니다`;
  let r;
  if (WIN) {
    const ps = `$c = Get-Credential -UserName '${name}' -Message '${msg.replace(/'/g, "''")}'; if ($c) { [Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Out.Write($c.GetNetworkCredential().Password) } else { exit 2 }`;
    r = spawnSync("powershell", ["-NoProfile", "-Command", ps], {encoding: "utf8"});
  } else if (process.platform === "darwin") {
    r = spawnSync("osascript", ["-e", `text returned of (display dialog "${msg}" default answer "" with hidden answer with title "사내 MCP 비밀값")`], {encoding: "utf8"});
  } else {
    r = spawnSync("zenity", ["--password", `--title=${msg}`], {encoding: "utf8"});
    if (r.error) r = spawnSync("kdialog", ["--title", "사내 MCP 비밀값", "--password", msg], {encoding: "utf8"});
    if (r.error) r = {status: 0, stdout: await askSecretInBrowser(name, msg)};
  }
  if (r.stdout && !WIN) r.stdout = r.stdout.replace(/\n$/, "");
  if (r.status !== 0 || !r.stdout) die(`${name} 입력을 취소했습니다`);
  return r.stdout;
}

// zenity·kdialog 가 없는 리눅스 — 이 PC 안(127.0.0.1)에만 열리는 한 번짜리 입력 페이지를 브라우저로 띄운다
function askSecretInBrowser(name, msg) {
  const token = randomBytes(16).toString("hex");
  // 비밀번호 칸·폼 전송을 쓰지 않는다 — 브라우저가 '비밀번호 저장?'으로 값을 제 저장소에 넣으려 하기 때문(2026-11-15 Azure 크롬 실측)
  const page = `<!doctype html><meta charset="utf-8"><title>사내 MCP 비밀값</title>
<body style="font:16px sans-serif;max-width:560px;margin:60px auto"><h3>${msg}</h3>
<input id="v" type="text" autofocus autocomplete="off" spellcheck="false" style="-webkit-text-security:disc;width:100%;font-size:16px;padding:8px">
<p><button id="ok">확인</button> <button id="no">취소</button></p>
<script>
const send = (cancel) => { const v = document.getElementById("v"); const body = new URLSearchParams(cancel ? {cancel: "1"} : {v: v.value});
  v.value = ""; document.body.innerHTML = "<p>" + (cancel ? "취소했습니다" : "넣었습니다") + " — 이 탭을 닫으세요</p>"; fetch(location.href, {method: "POST", body}); };
document.getElementById("ok").onclick = () => send(false); document.getElementById("no").onclick = () => send(true);
document.getElementById("v").onkeydown = (e) => { if (e.key === "Enter") send(false); };
</script>`;
  return new Promise(resolve => {
    const done = (v) => { clearTimeout(timer); srv.close(); resolve(v); };
    const srv = createServer((req, res) => {
      if (req.url !== `/${token}`) { res.writeHead(404); return res.end(); }
      const head = {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"};
      if (req.method === "GET") { res.writeHead(200, head); return res.end(page); }
      let body = "";
      req.on("data", d => { body += d; if (body.length > 65536) req.destroy(); });
      req.on("end", () => {
        const f = new URLSearchParams(body);
        res.writeHead(204); res.end();
        done(f.get("cancel") ? "" : f.get("v") || "");
      });
    });
    const timer = setTimeout(() => done(""), 600000);
    srv.listen(0, "127.0.0.1", () => {
      const url = `http://127.0.0.1:${srv.address().port}/${token}`;
      say(`브라우저에 입력 페이지를 엽니다(이 PC 안에서만 열림) — 안 열리면 이 주소를 여세요: ${url}`);
      const o = spawn("xdg-open", [url], {stdio: "ignore", detached: true});
      o.on("error", () => {}); o.unref();
    });
  });
}

async function secret(a) {
  const c = conf();
  const kit = new Kit(c.public);
  const [, sub, name] = a._;
  if (sub === "list") {
    const r = await kit.call("GET", `/repos/${c.repo}/actions/secrets`, null, {git: true});
    const have = (r.data || []).map(x => x.name);
    const want = readJson(join(WS, "kit-mcp.json"), {})?.secrets || [];
    say(`사내 키 저장소(${c.repo}) 비밀값: ${have.join(", ") || "없음"}`);
    const miss = want.filter(n => !have.includes(n.toUpperCase()));
    if (miss.length) say(`kit-mcp.json 에 적혔는데 아직 없는 것: ${miss.join(", ")} — secret set <이름>`);
    return;
  }
  if (sub !== "set" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name || "") || /^(GITEA|GITHUB)_/i.test(name)) die("사용: secret set <이름(영문·숫자·_ , GITEA_/GITHUB_ 로 시작 금지)> | secret list");
  say(`이 PC 에 ${name} 입력 창을 띄웁니다 — 값을 넣고 확인을 누르세요`);
  const value = await askSecret(name);
  const r = await kit.call("PUT", `/repos/${c.repo}/actions/secrets/${name.toUpperCase()}`, {data: value}, {git: true});
  if (r.error !== undefined && ![201, 204].includes(r.status)) die(`키 저장소에 넣지 못했습니다: ${r.error}`);
  const mf = join(WS, "kit-mcp.json"), m = readJson(mf);
  if (m && !(m.secrets || []).includes(name)) { m.secrets = [...(m.secrets || []), name]; writeFileSync(mf, JSON.stringify(m, null, 2) + "\n"); }
  say(`KITDEV-SECRET: ${name} 을 사내 키 저장소(${c.repo})에 넣었습니다 — 시험(mcp-test)과 배포된 MCP 실행 때 환경 변수 ${name} 으로 들어갑니다`);
}

const a = args(process.argv.slice(2));
steps = STEPS[a._[0]] || [];
async function check() {
  const c = conf();
  step("시험 도구(mcp-test) 받기");
  await ensureKit(new Kit(c.public));
  await envCheck();
}

// 샌드박스 자동감사 — 신호는 시험 도구(mcp-test)의 lib/sandboxprobe.mjs 가 모은다(시험 때 판단 기록을 맞춰 보는 것도 같은 코드). 판단은 Claude 가 한다
const PROBE = join(KIT, "sandbox-probe.json"), AUDIT = join(KIT, "sandbox-audit.json");
async function probeNow() {
  const f = join(KIT, "client", "lib", "sandboxprobe.mjs");
  if (!existsSync(f)) {
    const c = conf();
    await ensureKit(new Kit(c.public));
    if (!existsSync(f)) die("이 키트의 시험 도구에 샌드박스 신호 모으기(sandboxprobe)가 없습니다 — 키트를 업데이트해야 합니다");
  }
  const r = spawnSync(process.execPath, [f, "--out", PROBE], {cwd: WS, encoding: "utf8", timeout: SLOW_MS, windowsHide: true});
  if (r.status !== 0) die(`샌드박스 신호를 모으지 못했습니다: ${(r.stderr || r.error?.message || "").trim().slice(0, 400)}`);
  return JSON.parse(r.stdout);
}
async function sandboxProbe() {
  const p = await probeNow();
  console.log(JSON.stringify(p, null, 1));
  const hits = p.signals.filter(x => x.strength !== "info").map(x => `${x.name}=${x.value}`);
  say(`KITDEV-SANDBOX-PROBE: 스크립트 추정 ${p.guess}${p.kind ? ` (${p.kind})` : ""} · 걸린 신호 ${hits.join(" · ") || "없음"} · 지문 ${p.fingerprint}`);
  say("신호를 읽고 스스로 판단해 기록하세요: sandbox-decide inside <종류> --why \"<근거>\" | sandbox-decide host --why \"<근거>\" (추정과 다르게 판단하면 근거에 왜 다른지)");
}
async function sandboxDecide(a) {
  const [, decision, kind = ""] = a._;
  if (!["inside", "host"].includes(decision)) die('사용: sandbox-decide inside <종류> --why "<근거>"  |  sandbox-decide host --why "<근거>"');
  if (decision === "inside" && !/^[a-z0-9][a-z0-9-]{0,29}$/.test(kind)) die("샌드박스 종류를 영문 소문자로 — 예: srt · codex · mxc · appcontainer · windows-sandbox · docker · kubernetes · bwrap · userns · app-sandbox · other");
  const why = String(a.why || "").trim();
  if (why.length < 5) die('판단 근거를 --why "<근거 한 줄>" 로 적어 주세요(어느 신호를 보고 무엇이라 판단했는지)');
  const seen = readJson(PROBE);
  if (!seen?.fingerprint || Date.now() - (seen.at || 0) > 3600000) die("먼저 sandbox-probe 로 신호를 읽으세요(1시간 안의 것만 받습니다)");
  const now = await probeNow();
  if (now.fingerprint !== seen.fingerprint) die(`읽은 신호(${seen.fingerprint})와 지금 환경(${now.fingerprint})이 다릅니다 — sandbox-probe 를 다시 보고 판단하세요`);
  const differs = (decision === "inside") !== (now.guess === "sandbox");
  const rec = {by: "ai", decision, kind: decision === "inside" ? kind : "", why: why.slice(0, 500), guess: now.guess, guess_kind: now.kind || "", differs,
    fingerprint: now.fingerprint, signals: now.signals.filter(x => x.strength !== "info").map(x => x.name), at: Date.now()};
  writeFileSync(AUDIT, JSON.stringify(rec, null, 1));
  say(`KITDEV-SANDBOX-DECIDED: ${decision === "inside" ? `이미 ${kind} 샌드박스 안 — 시험 때 MXC 를 시도하지 않음` : "호스트 — 시험 때 MXC 를 시도"} · 근거 ${rec.why}`
    + (differs ? ` · 스크립트 추정(${now.guess}${now.kind ? ` ${now.kind}` : ""})과 다르게 판단` : ""));
}

const CMDS = {login, secret, setup, check, ci, test, wait: follow, deploy, status, "sandbox-probe": sandboxProbe, "sandbox-decide": sandboxDecide, _bg: bg, _report: report};
(CMDS[a._[0]] || (() => die(`사용: kitdev ${Object.keys(CMDS).join("|")}`, 2)))(a);
