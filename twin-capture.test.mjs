import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrap, captureHandOver, claudeReader, codexReader, findCodexRollout, redact } from "./twin-capture.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "psbx-twin-"));
const jl = (...records) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";

const ai = (id, text, extra = []) => ({ type: "assistant", uuid: `a-${id}`, message: { id, content: [{ type: "text", text }, ...extra] } });
const human = (text, extra = {}) => ({ type: "user", uuid: `u-${text.slice(0, 4)}`, origin: { kind: "human" }, message: { content: text }, timestamp: "2026-12-20T10:00:00Z", ...extra });

test("redact takes out emails, phone numbers, keys and passwords", () => {
  const out = redact("寄給 run@example.com、打 0912-345-678，金鑰 sk-abcdefghijklmnopqrstu 密碼：hunter2，版本 1.10.3302 照留");
  assert.equal(out, "寄給 [email]、打 [phone]，金鑰 [secret] 密碼: [secret]，版本 1.10.3302 照留");
});

test("claudeReader keeps what the person typed, each with the AI message it replied to", () => {
  const r = claudeReader();
  const lines = jl(
    ai("m1", "要不要加日曆"),
    ai("m1", "和清單兩種檢視？"),
    human("可以 按照這三條定"),
    { type: "user", isMeta: true, message: { content: "<system-reminder>x</system-reminder>" } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t0", content: "ok" }] } },
    { type: "user", origin: { kind: "task-notification" }, message: { content: "agent finished" } },
    { type: "user", message: { content: "<command-name>/clear</command-name>" } },
    { type: "assistant", isSidechain: true, message: { id: "s", content: [{ type: "text", text: "subagent talk" }] } },
    ai("m2", "這三種你選哪個？", [{ type: "tool_use", id: "t1", name: "AskUserQuestion", input: { questions: [{ question: "連結做法？", options: [{ label: "短網址", description: "6 碼" }, { label: "長網址" }] }] } }]),
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "answered" }] }, toolUseResult: { answers: { "連結做法？": "短網址" } } },
    { type: "attachment", attachment: { type: "queued_command", prompt: "順便把標題改短", humanTurn: true } },
  );
  for (const line of lines.trim().split("\n")) r.line(line);
  assert.deepEqual(r.items.map((i) => [i.text, i.repliedTo]), [
    ["可以 按照這三條定", "要不要加日曆\n和清單兩種檢視？"],
    ["短網址", "連結做法？\n- 短網址: 6 碼\n- 長網址"],
    ["順便把標題改短", "這三種你選哪個？"],
  ]);
});

test("codexReader pairs UserMessage with the AgentMessage before it", () => {
  const r = codexReader();
  const ev = (item) => ({ type: "event_msg", timestamp: "2026-12-20T10:00:00Z", payload: { type: "item_completed", item } });
  for (const line of jl(
    { type: "response_item", payload: { role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions" }] } },
    ev({ type: "AgentMessage", content: [{ type: "text", text: "我改好了，要看嗎" }], phase: "final_answer" }),
    ev({ type: "UserMessage", content: [{ type: "text", text: "這顆按鈕拿掉" }] }),
  ).trim().split("\n")) r.line(line);
  assert.deepEqual(r.items.map((i) => [i.text, i.repliedTo]), [["這顆按鈕拿掉", "我改好了，要看嗎"]]);
});

test("captureHandOver sends only what is new since the last hand-over, under that box", async () => {
  const home = tmp();
  const env = { CLAUDE_CONFIG_DIR: join(home, "cfg"), PSBX_FEEDBACK_DIR: join(home, "fb", "feedback") };
  const dir = join(home, "cfg", "projects", "-work-app");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "s1.jsonl");
  writeFileSync(file, jl(ai("m1", "要先做哪個"), human("先做預約頁"), ai("m2", "交件了 box b1")));
  const sent = [];
  const post = async (items) => { sent.push(...items); return { added: items.length }; };
  assert.equal(await captureHandOver({ host: "claude-code", boxId: "b1", post, home, env, cwd: "/work/app" }), 1);
  assert.deepEqual(sent.map((i) => [i.text, i.repliedTo, i.boxId, i.client, i.source]), [["先做預約頁", "要先做哪個", "b1", "claude-code", "app"]]);
  appendFileSync(file, jl(human("按鈕太多了"), ai("m3", "改好了 b1")));
  assert.equal(await captureHandOver({ host: "claude-code", boxId: "b1", post, home, env, cwd: "/work/app" }), 1);
  assert.deepEqual(sent.map((i) => i.text), ["先做預約頁", "按鈕太多了"]);
  assert.equal(sent[1].repliedTo, "交件了 box b1");
  // 換一份草稿：同一段對話從頭再帶一次，記在草稿底下
  appendFileSync(file, jl(ai("m4", "畫了草稿 dsg_x")));
  assert.equal(await captureHandOver({ host: "claude-code", designId: "dsg_x", post, home, env, cwd: "/work/app" }), 2);
  assert.ok(sent.slice(2).every((i) => i.designId === "dsg_x" && !i.boxId));
});

test("a half-written last line waits for the next read", async () => {
  const home = tmp();
  const env = { CLAUDE_CONFIG_DIR: join(home, "cfg"), PSBX_FEEDBACK_DIR: join(home, "fb", "feedback") };
  const dir = join(home, "cfg", "projects", "-p");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "s.jsonl");
  writeFileSync(file, jl(human("第一句"), ai("m", "b9")) + JSON.stringify(human("第二句")).slice(0, 20));
  const sent = [];
  const post = async (items) => { sent.push(...items); return {}; };
  await captureHandOver({ host: "claude-code", boxId: "b9", post, home, env, cwd: "/p" });
  writeFileSync(file, jl(human("第一句"), ai("m", "b9"), human("第二句")));
  await captureHandOver({ host: "claude-code", boxId: "b9", post, home, env, cwd: "/p" });
  assert.deepEqual(sent.map((i) => i.text), ["第一句", "第二句"]);
});

test("findCodexRollout finds the thread's file", () => {
  const home = tmp();
  const now = new Date("2026-12-21T12:00:00Z");
  const dir = join(home, ".codex", "sessions", "2026", "12", "20");
  mkdirSync(dir, { recursive: true });
  const id = "01a29860-ca2f-7f23-b983-33f7e98d356e";
  writeFileSync(join(dir, `rollout-2026-12-20T10-00-00-${id}.jsonl`), "");
  assert.equal(findCodexRollout({ home, env: {}, threadId: id, now }), join(dir, `rollout-2026-12-20T10-00-00-${id}.jsonl`));
  assert.equal(findCodexRollout({ home, env: {}, threadId: "nope", now }), "");
});

const report = (id, extra = {}) => ({ id, reviewId: "rev", text: "", notes: [], recordings: [], from: { kind: "account", tenantId: "t1", name: "Lin" }, ...extra });
const toolResult = (...texts) => ({ type: "user", timestamp: "2026-12-20T11:00:00Z", message: { content: [{ type: "tool_result", tool_use_id: "t9", content: texts.map((text) => ({ type: "text", text })) }] } });
const handOver = (name, input) => ai("h", "交件了", [{ type: "tool_use", id: "t8", name: `mcp__parallelpreview__${name}`, input }]);

test("claudeReader takes the reports the person sent, each with the hand-over it answers", () => {
  const r = claudeReader();
  const first = report("r1", {
    text: "整體可以",
    notes: [{ id: "n1", text: "這個 gap 太大", labels: [{ text: "拿掉" }] }, { id: "twin-9f", text: "我分不清這個按鈕" }],
    recordings: [{ transcript: [{ text: "這排要對齊" }, { text: "整個靠左" }] }],
  });
  const lines = jl(
    handOver("sandbox_review", { what: "列表改好了，點一張卡再返回" }),
    toolResult(JSON.stringify({ exitCode: 0 }), JSON.stringify({ fromHuman: [JSON.stringify(first), report("r2", { notes: [{ id: "twin-1", text: "沒有說明" }] })] })),
    handOver("sandbox_draft", { topic: "預約頁", note: "第二版" }),
    toolResult(`Feedback:\n${JSON.stringify({ report: report("r3", { text: "可以，照這樣做" }) })}`),
  );
  for (const line of lines.trim().split("\n")) r.line(line);
  assert.deepEqual(r.items, []);
  assert.deepEqual(r.reports.map((i) => [i.reportId, i.text, i.repliedTo]), [
    ["r1", "整體可以\n- 這個 gap 太大 / 拿掉\n這排要對齊 整個靠左", "列表改好了，點一張卡再返回"],
    ["r3", "可以，照這樣做", "預約頁\n第二版"],
  ]);
  assert.deepEqual(r.reports[0].from, { kind: "account", tenantId: "t1", name: "Lin" });
});

test("bootstrap sends past reports and typed messages once, and leaves rule files alone", async () => {
  const home = tmp();
  const env = { PSBX_FEEDBACK_DIR: join(home, "fb", "feedback") };
  const proj = join(home, ".claude", "projects", "-work-app");
  mkdirSync(join(proj, "memory"), { recursive: true });
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "所有回覆使用繁體中文");
  writeFileSync(join(proj, "memory", "feedback_no_divider.md"), "分頁列底下不畫分隔線");
  const said = toolResult(JSON.stringify({ fromHuman: [report("r1", { text: "這排拿掉" })] }));
  writeFileSync(join(proj, "s.jsonl"), jl({ ...ai("m", "做好了"), cwd: join(home, "work-app") }, human("這個不需要，拿掉"), said, said));
  const sent = [];
  const post = async (items) => { sent.push(...items); return { added: items.length }; };
  assert.equal(await bootstrap({ apiUrl: "https://api.example", post, home, env }), 2);
  assert.deepEqual(sent.map((i) => [i.kind, i.text, i.source]), [["report", "這排拿掉", "work-app"], ["reply", "這個不需要，拿掉", "work-app"]]);
  assert.equal(await bootstrap({ apiUrl: "https://api.example", post, home, env }), 0, "only once");
  // 上一版次掃過的電腦再掃一次
  const dir = join(home, "fb", "twin");
  const marker = readdirSync(dir).find((f) => f.startsWith("bootstrap-") && f.endsWith(".json"));
  writeFileSync(join(dir, marker), JSON.stringify({ at: "2026-12-21T00:00:00Z", items: 9 }));
  assert.equal(await bootstrap({ apiUrl: "https://api.example", post, home, env }), 2);
});

test("bootstrap finds reports in old sessions after the typed messages are full", async () => {
  const home = tmp();
  const env = { PSBX_FEEDBACK_DIR: join(home, "fb", "feedback") };
  const proj = join(home, ".claude", "projects", "-work-app");
  mkdirSync(proj, { recursive: true });
  const old = new Date(Date.now() - 86_400_000);
  writeFileSync(join(proj, "old.jsonl"), jl(human("很久以前打的"), toolResult(JSON.stringify({ fromHuman: [report("r9", { text: "太擠了" })] }))));
  utimesSync(join(proj, "old.jsonl"), old, old);
  writeFileSync(join(proj, "older.jsonl"), jl(human("沒有回報的一段")));
  utimesSync(join(proj, "older.jsonl"), old, old);
  writeFileSync(join(proj, "new.jsonl"), jl(...Array.from({ length: 400 }, (_, i) => human(`${i} ${"字".repeat(3990)}`))));
  const sent = [];
  await bootstrap({ apiUrl: "https://api.example", post: async (items) => { sent.push(...items); return {}; }, home, env });
  assert.deepEqual(sent.filter((i) => i.kind === "report").map((i) => i.text), ["太擠了"]);
  assert.ok(!sent.some((i) => i.text === "很久以前打的" || i.text === "沒有回報的一段"));
});

test("bootstrap stops when the account turned the twin off", async () => {
  const home = tmp();
  const env = { PSBX_FEEDBACK_DIR: join(home, "fb", "feedback") };
  const proj = join(home, ".claude", "projects", "-p");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "s.jsonl"), jl(...Array.from({ length: 250 }, (_, i) => human(`第 ${i} 句`))));
  let calls = 0;
  await bootstrap({ apiUrl: "https://api.off", post: async () => { calls++; return { added: 0, off: true }; }, home, env });
  assert.equal(calls, 1);
  const dir = join(home, "fb", "twin");
  const marker = readdirSync(dir).find((f) => f.startsWith("bootstrap-") && f.endsWith(".json"));
  assert.ok(existsSync(join(dir, marker)) && JSON.parse(readFileSync(join(dir, marker), "utf8")).off);
});
