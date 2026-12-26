// twin-capture.mjs — 驗收分身學人怎麼驗收的材料，從這台電腦帶上去（control internal/boxes/twin_learn.go）。
//
//   - 交件（sandbox_review）、畫草稿（sandbox_draft）那一刻：那段對話裡人打給 AI 的字，每句連同它回的那則 AI 訊息
//     （打字前看到的最後一則 AI 文字；選項題是題目與選項），記在那顆箱子或那份草稿底下。驗收分身驗這條線時讀它。
//     Claude Code 從 ~/.claude/projects 的對話檔、Codex 從 $CODEX_HOME/sessions 的 rollout 讀；只讀上次讀到之後新寫的。
//   - 第一次在這台電腦用：背景掃一次本機的紀錄，帶兩樣：人在平行驗收送過的回報（回到 Claude Code 對話裡的那些，
//     伺服器上的只留 7 天），每份連同它回的那次交件；與人打給 AI 的字。
// 規範檔（CLAUDE.md、AGENTS.md、memory）不帶：那是人要 AI 怎麼做事，不是人怎麼驗收。
// email、電話、金鑰、token 先換掉。人在設定裡關掉驗收分身，伺服器回 off 就不再帶。

import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";

const TEXT_MAX = 4000;
const REPORT_MAX = 12_000;
const REPLIED_MAX = 3000;
const BATCH = 100;
// 第一次掃本機最多帶多少打的字、看多久以內的對話；回報全帶。
const BOOTSTRAP_CHARS = 1_500_000;
const BOOTSTRAP_DAYS = 90;
// 掃本機這件事的版次：帶的材料換了就加一，掃過舊版次的電腦再掃一次（伺服器同一份不記兩次）。
const BOOTSTRAP_VERSION = 2;

export const twinStateDir = (env = process.env, home = homedir()) =>
  join(dirname(env.PSBX_FEEDBACK_DIR || join(home, ".cache", "parallelsandbox", "feedback")), "twin");

// redact 把 email、電話、金鑰、token 換掉：這些不是人格，也不該離開這台電腦。
export function redact(text) {
  return String(text)
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[email]")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, "[secret]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[secret]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[secret]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[secret]")
    .replace(/(?:\b(?:password|passwd|pwd|token|api[_ -]?key|secret)|密碼)\s*[:=：]\s*[^\s，。、,;；]+/gi, (m) => m.replace(/[:=：]\s*[^\s，。、,;；]+$/, ": [secret]"))
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, "[secret]")
    .replace(/[A-Za-z0-9+/_-]{40,}={0,2}/g, "[secret]")
    .replace(/(?<![\w.])\+?\d[\d\s-]{7,}\d(?![\w.])/g, "[phone]");
}

const clip = (s, n) => (s.length > n ? s.slice(0, n) + "…" : s);

// 不是人打的：系統提示、指令輸出、中斷、回饋提示、別的 session 送來的
const NOT_TYPED = /^\s*(<system-reminder>|<command-name>|<command-message>|<local-command-stdout>|<local-command-caveat>|<task-notification>|<cross-session-message|<user-prompt-submit-hook>|\[Request interrupted|\[ParallelPreview\]|Caveat: The messages below)/;

function blocksText(content, keep = () => true) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b && b.type === "text" && typeof b.text === "string" && keep(b.text)).map((b) => b.text).join("\n");
}

// reportsIn 找出一個工具結果裡人送的回報：每個工具都會帶的 fromHuman，與 sandbox_report 直接回的那一份。
function reportsIn(text) {
  const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
  const isReport = (o) => o && typeof o === "object" && typeof o.id === "string" && Array.isArray(o.notes) && Array.isArray(o.recordings);
  const root = parse(text) ?? parse(text.slice(Math.max(0, text.indexOf("{"))));
  if (!root || typeof root !== "object") return [];
  const left = [].concat(root.fromHuman ?? []).map((x) => (typeof x === "string" ? parse(x) : x));
  return [root, root.report, ...left].filter(isReport);
}

// reportText 是一份回報裡人自己講的：整體一句、每個圈寫的與圖上的字、錄影的逐字稿。驗收分身自己挑的點（id 是 twin- 開頭）不是人講的。
function reportText(report) {
  const out = [String(report.text || "").trim()];
  for (const n of report.notes) {
    if (!n || typeof n !== "object" || String(n.id || "").startsWith("twin-")) continue;
    const labels = (Array.isArray(n.labels) ? n.labels : []).map((l) => String(l?.text || "").trim()).filter(Boolean);
    const text = [String(n.text || "").trim(), ...labels].filter(Boolean).join(" / ");
    if (text) out.push(`- ${text}`);
  }
  for (const r of report.recordings) {
    const said = (Array.isArray(r?.transcript) ? r.transcript : []).map((seg) => String(seg?.text || "").trim()).filter(Boolean).join(" ");
    if (said) out.push(said);
  }
  return out.filter(Boolean).join("\n");
}

// claudeReader 一行一行讀 Claude Code 的對話檔，記住最後一則 AI 文字、還沒回的選項題與最後一次交件，
// 吐出人打的每一句（items）與人在平行驗收送的每一份回報（reports）。
export function claudeReader(state = {}) {
  const st = { lastAI: state.lastAI || "", lastAIMessage: state.lastAIMessage || "", questions: state.questions || {}, handed: state.handed || "" };
  const items = [];
  const reports = [];
  function line(raw) {
    // 工具結果佔對話檔的大半：沒有回報、也不是選項題回答的不解析
    if (raw.includes('"tool_result"') && !raw.includes("recordings") && !raw.includes('"answers"')) return;
    let r;
    try { r = JSON.parse(raw); } catch { return; }
    if (!r || r.isSidechain) return;
    if (r.type === "assistant") {
      const m = r.message || {};
      const text = blocksText(m.content).trim();
      if (text) {
        st.lastAI = m.id && m.id === st.lastAIMessage ? clip(`${st.lastAI}\n${text}`, REPLIED_MAX) : clip(text, REPLIED_MAX);
        st.lastAIMessage = m.id || "";
      }
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type === "tool_use" && b.name === "AskUserQuestion" && Array.isArray(b.input?.questions)) {
          st.questions[b.id] = b.input.questions.map((q) => `${q.question}\n${(q.options || []).map((o) => `- ${o.label}${o.description ? `: ${o.description}` : ""}`).join("\n")}`).join("\n\n");
        }
        if (b?.type === "tool_use" && /sandbox_review$/.test(b.name || "") && b.input?.what) st.handed = clip(String(b.input.what), REPLIED_MAX);
        if (b?.type === "tool_use" && /sandbox_draft$/.test(b.name || "") && b.input?.topic) st.handed = clip([b.input.topic, b.input.note].filter(Boolean).join("\n"), REPLIED_MAX);
      }
      return;
    }
    if (r.type === "attachment" && r.attachment?.type === "queued_command" && typeof r.attachment.prompt === "string" && (r.attachment.humanTurn || r.origin?.kind === "human")) {
      push(r.attachment.prompt, st.lastAI, r.timestamp);
      return;
    }
    if (r.type !== "user" || r.isMeta || r.isCompactSummary) return;
    const content = r.message?.content;
    if (Array.isArray(content) && content.some((b) => b?.type === "tool_result")) {
      // 選項題的回答：題目與選項是它回的那則
      const ans = r.toolUseResult?.answers;
      const toolId = content.find((b) => b?.type === "tool_result")?.tool_use_id;
      if (ans && typeof ans === "object" && st.questions[toolId]) {
        push(Object.values(ans).join("\n"), st.questions[toolId], r.timestamp);
        delete st.questions[toolId];
      }
      for (const b of content) {
        if (b?.type !== "tool_result") continue;
        for (const part of typeof b.content === "string" ? [b.content] : (b.content || []).map((c) => c?.text)) pushReports(part, r.timestamp);
      }
      return;
    }
    const origin = r.origin?.kind || r.turnOrigin || "";
    if (origin && origin !== "human") return;
    const text = blocksText(content, (t) => !NOT_TYPED.test(t));
    if (!text.trim() || NOT_TYPED.test(text)) return;
    push(text, st.lastAI, r.timestamp);
  }
  function push(text, repliedTo, at) {
    const t = redact(text).trim();
    if (!t) return;
    items.push({ kind: "reply", text: clip(t, TEXT_MAX), repliedTo: redact(repliedTo || ""), at: at || undefined });
  }
  function pushReports(text, at) {
    if (typeof text !== "string" || !text.includes("recordings")) return;
    for (const report of reportsIn(text)) {
      const said = redact(reportText(report)).trim();
      if (said) reports.push({ kind: "report", reportId: report.id, from: report.from, text: clip(said, REPORT_MAX), repliedTo: redact(st.handed), at: at || undefined });
    }
  }
  return { line, items, reports, state: () => ({ lastAI: st.lastAI, lastAIMessage: st.lastAIMessage, questions: st.questions, handed: st.handed }) };
}

// codexReader 讀 Codex 的 rollout：UserMessage 是人打的，AgentMessage 是 AI 說的（帶 questions 的是它問的選項題）。
export function codexReader(state = {}) {
  const st = { lastAI: state.lastAI || "" };
  const items = [];
  function line(raw) {
    let r;
    try { r = JSON.parse(raw); } catch { return; }
    const item = r?.type === "event_msg" && r.payload?.type === "item_completed" ? r.payload.item : null;
    if (!item) return;
    const text = blocksText((item.content || []).map((c) => ({ type: "text", text: c?.text })));
    if (item.type === "AgentMessage") {
      const asked = Array.isArray(item.questions) ? item.questions.map((q) => `${q.title}\n${(q.options || []).map((o) => `- ${o}`).join("\n")}`).join("\n\n") : "";
      const said = [text.trim(), asked].filter(Boolean).join("\n\n");
      if (said) st.lastAI = clip(said, REPLIED_MAX);
      return;
    }
    if (item.type === "UserMessage" && text.trim()) {
      items.push({ kind: "reply", text: clip(redact(text).trim(), TEXT_MAX), repliedTo: redact(st.lastAI), at: r.timestamp || undefined });
    }
  }
  return { line, items, reports: [], state: () => ({ lastAI: st.lastAI }) };
}

// readFrom 從 offset 讀到檔尾（只讀完整的行：最後一行還沒寫完就留到下次），回下一次的 offset。
async function readFrom(path, offset, onLine) {
  const size = statSync(path).size;
  if (offset > size) offset = 0; // 檔案被換掉
  if (offset === size) return size;
  const input = createReadStream(path, { start: offset, end: size - 1 });
  const rl = createInterface({ input, crlfDelay: Infinity });
  let pos = offset;
  try {
    for await (const raw of rl) {
      const next = pos + Buffer.byteLength(raw) + 1;
      if (next > size) break;
      pos = next;
      if (raw) onLine(raw);
    }
  } finally {
    rl.close();
    input.destroy();
  }
  return pos;
}

function readJSON(path, fallback) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}

function writeJSON(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, path);
}

function tail(path, bytes) {
  const size = statSync(path).size;
  const start = Math.max(0, size - bytes);
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally { closeSync(fd); }
}

// fileHas 看檔案裡有沒有這串字（英數），一塊一塊比對位元組，不解碼也不切行：對話檔加起來常有幾十 GB。
async function fileHas(path, needle) {
  let tailBytes = Buffer.alloc(0);
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
    if (chunk.includes(needle) || Buffer.concat([tailBytes, chunk.subarray(0, needle.length - 1)]).includes(needle)) return true;
    tailBytes = Buffer.from(chunk.subarray(-(needle.length - 1)));
  }
  return false;
}

const slug = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, "-");

// findClaudeTranscript 找這段 Claude Code 對話的檔：有 session id 直接找；沒有就找這個專案（或任何專案）最近十分鐘寫過、
// 最後一段提到這次交件（箱子或草稿 id）的那一份。
export function findClaudeTranscript({ home = homedir(), env = process.env, cwd = process.cwd(), needles = [], now = Date.now() } = {}) {
  const root = join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects");
  if (!existsSync(root)) return "";
  const sid = env.CLAUDE_CODE_SESSION_ID;
  const dirs = [join(root, slug(cwd)), ...readdirSync(root).map((d) => join(root, d))];
  if (sid) {
    for (const d of dirs) if (existsSync(join(d, `${sid}.jsonl`))) return join(d, `${sid}.jsonl`);
  }
  const seen = new Set();
  for (const d of dirs) {
    if (seen.has(d) || !existsSync(d)) continue;
    seen.add(d);
    let files;
    try { files = readdirSync(d).filter((f) => f.endsWith(".jsonl")).map((f) => join(d, f)); } catch { continue; }
    const recent = files.map((f) => ({ f, m: statSync(f).mtimeMs })).filter((x) => now - x.m < 10 * 60_000).sort((a, b) => b.m - a.m);
    for (const { f } of recent) {
      const end = tail(f, 2 << 20);
      if (needles.some((n) => n && end.includes(n))) return f;
    }
  }
  return "";
}

// findCodexRollout 找 Codex 這個 thread 的 rollout（最近 30 天的 sessions 底下，檔名帶 thread id）。
export function findCodexRollout({ home = homedir(), env = process.env, threadId = "", now = new Date() } = {}) {
  if (!threadId) return "";
  const root = join(env.CODEX_HOME || join(home, ".codex"), "sessions");
  for (let i = 0; i < 30; i++) {
    const d = new Date(now.getTime() - i * 86_400_000);
    const dir = join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
    if (!existsSync(dir)) continue;
    const hit = readdirSync(dir).find((f) => f.startsWith("rollout-") && f.endsWith(`${threadId}.jsonl`));
    if (hit) return join(dir, hit);
  }
  return "";
}

// postCorpus 分批送上去；伺服器說驗收分身關著（off）就回 false，不再送。
async function postCorpus(post, items) {
  for (let i = 0; i < items.length; i += BATCH) {
    const res = await post(items.slice(i, i + BATCH));
    if (res?.off) return false;
  }
  return true;
}

// captureHandOver：交件或畫草稿之後，把那段對話上次帶過之後人打的字帶上去，記在那顆箱子或那份草稿底下。
export async function captureHandOver({ host, meta, boxId = "", designId = "", post, home = homedir(), env = process.env, cwd = process.cwd(), log = () => {} }) {
  let path = "";
  let reader;
  if (host === "claude-code") {
    path = findClaudeTranscript({ home, env, cwd, needles: [designId, boxId] });
    reader = claudeReader;
  } else if (host === "codex") {
    path = findCodexRollout({ home, env, threadId: meta?.threadId || "" });
    reader = codexReader;
  }
  if (!path) return 0;
  const stateFile = join(twinStateDir(env, home), "conversations", `${createHash("sha256").update(path).digest("hex").slice(0, 32)}.json`);
  const saved = readJSON(stateFile, {});
  // 同一段對話換做下一條線（另一顆箱子、另一份草稿）時，從頭再帶一次，記在那條線底下
  const target = designId || boxId;
  const fresh = saved.target !== target;
  const r = reader(fresh ? {} : saved.reader);
  const offset = await readFrom(path, fresh ? 0 : saved.offset || 0, r.line);
  // 出處寫專案的資料夾名（設定頁「它學到的」顯示「CubeLV 的對話」），不寫對話檔的編號
  const items = r.items.map((it) => ({ ...it, boxId: boxId || undefined, designId: designId || undefined, conversation: basename(path, ".jsonl"), client: host, source: basename(cwd) }));
  const keep = items.slice(-300);
  if (keep.length && !(await postCorpus(post, keep))) log("review twin is off for this account; nothing more is sent");
  writeJSON(stateFile, { target, offset, reader: r.state() });
  return keep.length;
}

// ---- 第一次在這台電腦用：掃一次本機 ----

function recentFiles(dir, match, days, depth = 0, out = []) {
  if (!existsSync(dir) || depth > 4) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "subagents") continue;
      recentFiles(p, match, days, depth + 1, out);
    } else if (match(e.name)) {
      const m = statSync(p).mtimeMs;
      if (Date.now() - m < days * 86_400_000) out.push({ p, m });
    }
  }
  return out;
}

// bootstrap 掃一次本機（每個帳號網址、每個版次一次，同時只有一個 adapter 在掃），送完記號，之後的回報與交件帶上來的接著長。
export async function bootstrap({ apiUrl, post, home = homedir(), env = process.env, log = () => {} }) {
  const dir = twinStateDir(env, home);
  const done = join(dir, `bootstrap-${createHash("sha256").update(apiUrl).digest("hex").slice(0, 16)}.json`);
  if (readJSON(done, {}).version === BOOTSTRAP_VERSION) return 0;
  mkdirSync(dir, { recursive: true });
  const lock = `${done}.lock`;
  try {
    if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 3_600_000) rmSync(lock, { force: true });
    writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch { return 0; }
  try {
    const claudeHome = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    const codexHome = env.CODEX_HOME || join(home, ".codex");
    const projects = join(claudeHome, "projects");
    // 新的對話先：回報全帶（同一份會回到好幾個工具結果裡，照回報編號只帶一次），人打的字帶到字數上限為止
    const sessions = [
      ...recentFiles(projects, (n) => n.endsWith(".jsonl"), BOOTSTRAP_DAYS).map((x) => ({ ...x, host: "claude-code" })),
      ...recentFiles(join(codexHome, "sessions"), (n) => n.startsWith("rollout-") && n.endsWith(".jsonl"), BOOTSTRAP_DAYS).map((x) => ({ ...x, host: "codex" })),
    ].sort((a, b) => b.m - a.m);
    let chars = 0;
    const typed = [];
    const reports = new Map();
    for (const s of sessions) {
      if (chars >= BOOTSTRAP_CHARS && (s.host === "codex" || !(await fileHas(s.p, "fromHuman")))) continue;
      const r = s.host === "codex" ? codexReader() : claudeReader();
      let cwd = "";
      await readFrom(s.p, 0, (raw) => {
        if (!cwd) cwd = raw.match(/"cwd":"([^"]+)"/)?.[1] || "";
        r.line(raw);
      });
      const from = { conversation: basename(s.p, ".jsonl"), client: s.host, source: cwd ? basename(cwd) : undefined };
      for (const it of r.reports) if (!reports.has(it.reportId)) reports.set(it.reportId, { ...it, ...from });
      for (const it of r.items) {
        if (chars >= BOOTSTRAP_CHARS) break;
        chars += it.text.length + Math.min(it.repliedTo.length, 1200);
        typed.push({ ...it, ...from });
      }
    }
    const sent = await postCorpus(post, [...reports.values(), ...typed]);
    writeJSON(done, { version: BOOTSTRAP_VERSION, at: new Date().toISOString(), reports: reports.size, typed: typed.length, off: !sent });
    log(`review twin: sent ${reports.size} reports and ${typed.length} typed messages from this computer`);
    return reports.size + typed.length;
  } finally {
    rmSync(lock, { force: true });
  }
}
