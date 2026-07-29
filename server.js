const http = require("http");
const fs = require("fs");
const path = require("path");

// --- Load .env (zero-dependency, no npm install needed) --------------------
// Reads KEY=VALUE lines from a .env file next to this script into
// process.env, without overwriting any variables already set in the shell.
function loadEnvFile() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}
loadEnvFile();

// --- Box app credentials (from environment, see .env.example) --------------
const CLIENT_ID = process.env.BOX_CLIENT_ID;
const CLIENT_SECRET = process.env.BOX_CLIENT_SECRET;
const ENTERPRISE_ID = process.env.BOX_ENTERPRISE_ID;
// Anchor file required by /ai/text_gen's `items` parameter. Content is
// overridden per-request; the file itself just needs to be accessible to
// the enterprise service account for the permission check.
const ANCHOR_FILE_ID = process.env.BOX_ANCHOR_FILE_ID;

const REQUIRED_VARS = { BOX_CLIENT_ID: CLIENT_ID, BOX_CLIENT_SECRET: CLIENT_SECRET, BOX_ENTERPRISE_ID: ENTERPRISE_ID, BOX_ANCHOR_FILE_ID: ANCHOR_FILE_ID };
const missing = Object.entries(REQUIRED_VARS).filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`Missing environment variables: ${missing.join(", ")}`);
  console.error("Copy .env.example to .env and fill in the values.");
  process.exit(1);
}
// -----------------------------------------------------------------------

// 要約とお役立ち情報は Box AI を「別々に」呼び出して生成する。
// 同じプロンプトに同居させると、お役立ち情報側の材料(Boxファイルの内容やAIの
// 一般知識)が要約に染み出し、実際には話されていない内容が議事録に載ってしまう。
// 要約用プロンプトには発話テキスト以外の材料を一切渡さないことで、これを構造的に防ぐ。

const MINUTES_INSTRUCTIONS = `You are an assistant that keeps meeting minutes up to date in real time as structured JSON.
You receive the existing minutes JSON and a newly finalized chunk of transcribed speech.
Output ONLY the updated minutes JSON. Do not include any explanation, preamble, or Markdown code fences.
The output must be valid JSON matching exactly this schema:

{
  "agenda": [{"topic": string, "summary": string}],
  "decisions": [string],
  "actionItems": [{"task": string, "owner": string_or_null}]
}

Most important rules:
- The minutes must consist ONLY of what was actually said. Never write anything that is not in the transcript.
- Do not add your own general knowledge, guesses, generalizations, or background explanation.
  Even if you know a fact to be true, you must not write it unless it was spoken.
- Every entry must be traceable to a specific part of the transcript. If you cannot point to it, do not write it.
- Do not fill in dates, deadlines, numbers, proper nouns, or people's names that were not spoken,
  even when they seem obvious from context.
- Keep each summary a paraphrase or compression of what was said. Do not add commentary or explanation.

Other rules:
- Preserve existing information; only add or update what can be read from the new speech.
- If the same agenda topic or action item is mentioned again, update the existing entry instead of duplicating it.
- decisions must contain only items that were spoken as actually decided in the meeting.
  Do not include tentative statements such as "maybe we should ...".
- Set owner only when someone is named as the responsible person in the transcript; otherwise use null.
- If the new speech is only small talk or a repetition of existing information, return the existing JSON unchanged.
- When in doubt about whether to write something, choose not to write it. Leaving a field empty is fine.
- Write all values in English.`;

const HELPFUL_INSTRUCTIONS = `You are an assistant that surfaces reference information related to what a meeting is discussing.
You receive the themes discussed so far, the existing helpful-info items, and a list of Box files you may cite.
Output ONLY the updated helpful-info JSON. Do not include any explanation, preamble, or Markdown code fences.
The output must be valid JSON matching exactly this schema:

{
  "helpfulInfo": [
    {"title": string, "detail": string, "fileId": string_or_null}
  ]
}

Rules:
- List supplementary information related to the conversation themes that helps participants decide or act next.
  Example: if the meeting topic is "the Box hackathon", useful items are submission rules, the sign-up deadline,
  judging criteria, or past winning entries.
- What you produce here is NOT a summary of the minutes. Do not summarize the conversation or transcribe remarks.
- title is a short heading (roughly 5 words); detail is a 1-2 sentence explanation.
- Set fileId only when the list of citable Box files contains a file that backs up that item.
- For any item with a fileId, the title and detail must describe the contents of that file.
  Never attach a fileId to an item that states unrelated general knowledge (the link and the text would disagree).
- If no file in the list backs up the item, set fileId to null.
  Prefer null over forcing a connection to an unrelated file.
- Only use IDs that appear in the list of citable Box files. Never invent an ID that is not listed.
- When keeping an existing item, never reassign its fileId to a different file.
  If that same ID is no longer in the list, set fileId to null.
- State concrete numbers such as dates, deadlines, amounts, or rankings only when a Box file or the conversation
  supports them. Otherwise do not invent a number; write something like "check internal documentation" instead.
- Preserve existing helpful-info items, avoid duplicates, and add or update them as new topics come up.
- Return at most 5 items, ordered by relevance to the conversation. Return an empty array if nothing is relevant.
- Write all values in English.`;

const EMPTY_MINUTES = { agenda: [], decisions: [], actionItems: [] };

let cachedToken = null;
let tokenExpiresAt = 0;

async function getBoxToken() {
  const now = Date.now();
  if (cachedToken && now < tokenExpiresAt - 60000) return cachedToken;

  const res = await fetch("https://api.box.com/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      box_subject_type: "enterprise",
      box_subject_id: ENTERPRISE_ID,
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw boxError("Failed to obtain a Box access token.", data);
  }
  cachedToken = data.access_token;
  tokenExpiresAt = now + data.expires_in * 1000;
  return cachedToken;
}

// --- Box のエラーを「開発者コンソールで何を直せばよいか」に翻訳する -----------
// 生のBox JSONのままだと原因が分からないため、頻出のエラーコードに対処法を添える。
let serviceAccountLogin = null; // preflight で判明したら埋まる

function explainBoxError(data) {
  const code = data && data.code;
  const account = serviceAccountLogin ? `the service account (${serviceAccountLogin})` : "the app's service account";

  if (code === "insufficient_scope") {
    return [
      "The app does not have the scope required to use Box AI (403 insufficient_scope).",
      "1. Box Developer Console > your app > Configuration > Application Scopes: check \"Manage AI\" and save.",
      "2. Admin Console > Apps > Custom Apps Manager: reauthorize the app.",
      "   Note: adding the scope alone does not take effect. Reauthorization is required.",
    ].join("\n");
  }
  if (code === "not_found") {
    return [
      `${account} cannot access the anchor file (BOX_ANCHOR_FILE_ID=${ANCHOR_FILE_ID}) (404 not_found).`,
      `Open that Box file and add the service account's email address as a collaborator.`,
    ].join("\n");
  }
  if (code === "unauthorized" || code === "invalid_grant") {
    return "Authentication failed. Check BOX_CLIENT_ID / BOX_CLIENT_SECRET / BOX_ENTERPRISE_ID in .env.";
  }
  return null;
}

function boxError(context, data) {
  const hint = explainBoxError(data);
  return new Error(hint ? `${context}\n${hint}` : `${context}: ${JSON.stringify(data)}`);
}

// --- 起動時セルフチェック ---------------------------------------------------
// 会議の途中で初めて失敗に気づくのを避けるため、起動時に無料のメタデータAPIだけで
// 「トークン・サービスアカウント・アンカーファイル」の3点を確認する。
// (AIの呼び出しはクォータを消費するのでここでは叩かない)
async function preflight() {
  try {
    const token = await getBoxToken();
    console.log("✔ Box token: OK");

    const meRes = await fetch("https://api.box.com/2.0/users/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const me = await meRes.json();
    if (meRes.ok) {
      serviceAccountLogin = me.login;
      console.log(`✔ Service account: ${me.name} <${me.login}>`);
    }

    const fileRes = await fetch(`https://api.box.com/2.0/files/${ANCHOR_FILE_ID}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const file = await fileRes.json();
    if (fileRes.ok) {
      console.log(`✔ Anchor file: ${file.name}`);
    } else {
      console.warn("✖ Cannot access the anchor file. Minutes generation will fail until this is fixed.");
      console.warn("  " + (explainBoxError(file) || JSON.stringify(file)).split("\n").join("\n  "));
    }
  } catch (err) {
    console.warn("✖ Startup check failed: " + err.message);
  }
}

function extractJson(text) {
  const cleaned = text.replace(/```json|```/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("Could not extract JSON from the Box AI response: " + text);
  return JSON.parse(cleaned.slice(start, end + 1));
}

// --- Box 検索: お役立ち情報の「根拠」になる実在ファイルを集める ---------------
// AIにURLを空想させないため、先に検索で実在するファイル(ID・名前・説明)を取得し、
// プロンプトに候補として渡す。URLはこの候補のIDからのみ組み立てさせる。
const searchCache = new Map(); // query -> { at, files }
const SEARCH_CACHE_TTL = 60000;

// 一度検索でヒットしたファイルは id -> {id,name,description} で覚えておく。
// 議題が進むと検索結果が入れ替わるが、既に提示済みの項目の根拠ファイルが候補から
// 消えると、AIがそのIDを「一覧に無いID」とみなして別のファイルに付け替えてしまい、
// 見出しと違うファイルへのリンクになる。過去の根拠を候補に残してこれを防ぐ。
const knownFiles = new Map();

// 検索クエリは「これまでの議題 + 直近の発話」から作る。議題はAIが既に要約した
// 短いフレーズなので、生の発話より検索語として質が高い。
function buildSearchQuery(minutes, newTranscript) {
  const topics = ((minutes && minutes.agenda) || [])
    .map((a) => a && a.topic)
    .filter(Boolean)
    .slice(-2);
  const query = (topics.join(" ") || newTranscript || "").replace(/\s+/g, " ").trim();
  return query.slice(0, 100);
}

async function searchBoxFiles(query) {
  if (!query) return [];
  const cached = searchCache.get(query);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL) return cached.files;

  try {
    const token = await getBoxToken();
    const params = new URLSearchParams({
      query,
      type: "file",
      limit: "5",
      content_types: "name,description,file_content,tags",
      fields: "id,name,description",
    });
    const res = await fetch(`https://api.box.com/2.0/search?${params}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    if (!res.ok) {
      // 検索スコープが無い等で失敗しても議事録生成は続行する
      console.warn("Box search failed (helpful info will rely on the AI's general knowledge only):", JSON.stringify(data));
      return [];
    }
    const files = (data.entries || [])
      .filter((e) => e.type === "file")
      .map((e) => ({ id: e.id, name: e.name, description: e.description || "" }));
    files.forEach((f) => knownFiles.set(f.id, f));
    searchCache.set(query, { at: Date.now(), files });
    return files;
  } catch (err) {
    console.warn("Box search failed:", err.message);
    return [];
  }
}

function formatFileCandidates(files) {
  if (!files.length) return "(No matching files. Return every helpful-info item with fileId: null.)";
  return files
    .map((f) => `- ID: ${f.id} / file name: ${f.name}${f.description ? ` / description: ${f.description}` : ""}`)
    .join("\n");
}

function normalizeMinutes(raw) {
  const m = raw || {};
  return {
    agenda: Array.isArray(m.agenda) ? m.agenda : [],
    decisions: Array.isArray(m.decisions) ? m.decisions : [],
    actionItems: Array.isArray(m.actionItems) ? m.actionItems : [],
  };
}

// 存在しないIDのリンクは捨てる(ハルシネーション対策)。
// リンクのラベルはAIが書いた見出しではなく、Boxが返した実際のファイル名を使う。
// 見出しはAIの言葉なので、リンク先のファイルとずれても検出できないため。
function normalizeHelpfulInfo(raw, files) {
  const byId = new Map(files.map((f) => [f.id, f]));
  const items = Array.isArray(raw && raw.helpfulInfo) ? raw.helpfulInfo : [];
  return items
    .filter((i) => i && i.title)
    .slice(0, 5)
    .map((i) => {
      const file = byId.get(pickFileId(i));
      return {
        title: String(i.title),
        detail: i.detail ? String(i.detail) : "",
        fileId: file ? file.id : null,
        fileName: file ? file.name : null,
        url: file ? `https://app.box.com/file/${file.id}` : null,
        source: file ? "box" : "knowledge",
      };
    });
}

// fileId が本来の形式。旧形式(url)で返ってきた場合もIDだけ拾う。
function pickFileId(item) {
  if (item.fileId != null && /^\d+$/.test(String(item.fileId))) return String(item.fileId);
  const m = typeof item.url === "string" && item.url.match(/\/file\/(\d+)/);
  return m ? m[1] : null;
}

async function callBoxTextGen(prompt, anchorContent) {
  const token = await getBoxToken();
  const res = await fetch("https://api.box.com/2.0/ai/text_gen", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      prompt,
      items: [{ id: ANCHOR_FILE_ID, type: "file", content: anchorContent }],
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw boxError("The Box AI (text_gen) call failed.", data);
  }
  return extractJson(data.answer);
}

// 要約: 発話テキストと既存議事録だけを渡す。Boxファイル一覧は意図的に渡さない。
async function generateMinutes(currentMinutes, newTranscript) {
  const prompt =
    MINUTES_INSTRUCTIONS +
    "\n\nExisting minutes JSON:\n" + JSON.stringify(currentMinutes || EMPTY_MINUTES) +
    "\n\nNewly finalized speech:\n" + newTranscript;
  return normalizeMinutes(await callBoxTextGen(prompt, newTranscript));
}

// 既存項目が根拠にしているファイルを候補に混ぜる(検索結果から落ちても残す)。
function withCitedFiles(files, currentHelpfulInfo) {
  const merged = new Map(files.map((f) => [f.id, f]));
  for (const info of currentHelpfulInfo || []) {
    const id = info && info.fileId;
    if (id && !merged.has(id) && knownFiles.has(id)) merged.set(id, knownFiles.get(id));
  }
  return [...merged.values()];
}

// AIに渡す既存項目は、リンクの結び付きが分かる形(fileId)に揃える。
function formatCurrentHelpfulInfo(currentHelpfulInfo) {
  const items = (currentHelpfulInfo || []).map((i) => ({
    title: i.title,
    detail: i.detail,
    fileId: i.fileId || null,
  }));
  return JSON.stringify({ helpfulInfo: items });
}

// お役立ち情報: 話題とBoxファイル一覧を渡す。発話の逐語テキストは渡さない。
async function generateHelpfulInfo(currentMinutes, currentHelpfulInfo, newTranscript, files) {
  const topics = ((currentMinutes && currentMinutes.agenda) || [])
    .map((a) => a && a.topic)
    .filter(Boolean);
  const themes = topics.length ? topics.join(" / ") : newTranscript;
  const candidates = withCitedFiles(files, currentHelpfulInfo);

  const prompt =
    HELPFUL_INSTRUCTIONS +
    "\n\nThemes discussed in the meeting:\n" + themes +
    "\n\nExisting helpful-info JSON:\n" + formatCurrentHelpfulInfo(currentHelpfulInfo) +
    "\n\nCitable Box files:\n" + formatFileCandidates(candidates);
  return normalizeHelpfulInfo(await callBoxTextGen(prompt, themes), candidates);
}

async function generateNotes(currentMinutes, currentHelpfulInfo, newTranscript) {
  const files = await searchBoxFiles(buildSearchQuery(currentMinutes, newTranscript));

  // 2つは独立しているので並列に投げる(直列にすると待ち時間が倍になる)。
  // お役立ち情報は補助的な機能なので、失敗しても議事録は返す。
  const [minutes, helpfulInfo] = await Promise.all([
    generateMinutes(currentMinutes, newTranscript),
    generateHelpfulInfo(currentMinutes, currentHelpfulInfo, newTranscript, files).catch((err) => {
      console.warn("Failed to generate helpful info (minutes generation continues):", err.message);
      return currentHelpfulInfo || [];
    }),
  ]);

  return { minutes, helpfulInfo };
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
};

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  if (req.url === "/api/minutes" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { currentMinutes, currentHelpfulInfo, newTranscript } = JSON.parse(body);
        const updated = await generateNotes(currentMinutes, currentHelpfulInfo, newTranscript);
        res.writeHead(200, { "Content-Type": "application/json", ...corsHeaders() });
        res.end(JSON.stringify(updated));
      } catch (err) {
        console.error(err);
        res.writeHead(500, { "Content-Type": "application/json", ...corsHeaders() });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Static file serving (index.html and anything else in this folder)
  let filePath = req.url === "/" ? "/index.html" : req.url;
  filePath = path.join(__dirname, filePath);
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(content);
  });
});

const PORT = process.env.PORT || 3001;
// require された場合(テスト等)はサーバーを起動せず、関数だけを公開する
if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Box AI for Meeting demo: running at http://localhost:${PORT}`);
    preflight();
  });
}

module.exports = {
  extractJson,
  normalizeMinutes,
  normalizeHelpfulInfo,
  buildSearchQuery,
  searchBoxFiles,
  MINUTES_INSTRUCTIONS,
  HELPFUL_INSTRUCTIONS,
};
