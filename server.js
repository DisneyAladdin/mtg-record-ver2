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
  console.error(`環境変数が不足しています: ${missing.join(", ")}`);
  console.error(".env.example を .env にコピーして値を埋めてください。");
  process.exit(1);
}
// -----------------------------------------------------------------------

const SYSTEM_INSTRUCTIONS = `あなたは会議の議事録を構造化JSONとしてリアルタイムに更新するアシスタントです。
既存の議事録JSONと新しく確定した発話テキストを受け取り、更新後の議事録JSON「のみ」を出力してください。
説明文、前置き、Markdownのコードフェンスは一切含めないでください。出力は必ず次のスキーマに従う有効なJSONのみとします。

{
  "agenda": [{"topic": string, "summary": string}],
  "decisions": [string],
  "actionItems": [{"task": string, "owner": string_or_null}]
}

ルール:
- 既存の情報は保持しつつ、新しい発話から読み取れる情報のみを追加・更新すること。
- 同じ議題やアクションアイテムが再度言及された場合は重複させず、既存の項目を更新すること。
- owner が発話から特定できない場合は null とすること。
- 新しい発話が雑談や既存情報の繰り返しのみで議事録に反映すべき内容がない場合は、既存のJSONをそのまま返すこと。`;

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
    throw new Error("Box トークン取得に失敗しました: " + JSON.stringify(data));
  }
  cachedToken = data.access_token;
  tokenExpiresAt = now + data.expires_in * 1000;
  return cachedToken;
}

function extractJson(text) {
  const cleaned = text.replace(/```json|```/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("Box AI の応答からJSONを抽出できませんでした: " + text);
  return JSON.parse(cleaned.slice(start, end + 1));
}

async function generateMinutes(currentMinutes, newTranscript) {
  const token = await getBoxToken();
  const prompt =
    SYSTEM_INSTRUCTIONS +
    "\n\n既存の議事録JSON:\n" + JSON.stringify(currentMinutes) +
    "\n\n新しく確定した発話:\n" + newTranscript;

  const res = await fetch("https://api.box.com/2.0/ai/text_gen", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      prompt,
      items: [{ id: ANCHOR_FILE_ID, type: "file", content: newTranscript }],
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error("Box AI text_gen エラー: " + JSON.stringify(data));
  }
  return extractJson(data.answer);
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };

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
        const { currentMinutes, newTranscript } = JSON.parse(body);
        const updated = await generateMinutes(currentMinutes, newTranscript);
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

const PORT = 3001;
server.listen(PORT, () => {
  console.log(`Box AI for Meeting demo: http://localhost:${PORT} で起動しました`);
});
