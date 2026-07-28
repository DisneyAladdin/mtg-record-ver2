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

// 要約とお役立ち情報は Box AI を「別々に」呼び出して生成する。
// 同じプロンプトに同居させると、お役立ち情報側の材料(Boxファイルの内容やAIの
// 一般知識)が要約に染み出し、実際には話されていない内容が議事録に載ってしまう。
// 要約用プロンプトには発話テキスト以外の材料を一切渡さないことで、これを構造的に防ぐ。

const MINUTES_INSTRUCTIONS = `あなたは会議の議事録を構造化JSONとしてリアルタイムに更新するアシスタントです。
既存の議事録JSONと、新しく確定した発話テキストを受け取ります。
更新後の議事録JSON「のみ」を出力してください。説明文、前置き、Markdownのコードフェンスは一切含めないでください。
出力は必ず次のスキーマに従う有効なJSONのみとします。

{
  "agenda": [{"topic": string, "summary": string}],
  "decisions": [string],
  "actionItems": [{"task": string, "owner": string_or_null}]
}

最重要のルール:
- 議事録は「実際に発話された内容だけ」で構成すること。発話に出ていない情報は一切書かないこと。
- あなたの一般知識・推測・一般論・背景説明を足さないこと。あなたが知っている事実であっても、
  発話されていなければ書いてはならない。
- 各項目は、発話テキストから該当箇所を指させる内容に限ること。指させないものは書かないこと。
- 発話に出ていない日付・期限・数値・固有名詞・人名を補完しないこと。文脈から自明に思えても補わないこと。
- summary は発話内容の言い換え・圧縮に留め、補足や解説を加えないこと。

その他のルール:
- 既存の情報は保持しつつ、新しい発話から読み取れる情報のみを追加・更新すること。
- 同じ議題やアクションアイテムが再度言及された場合は重複させず、既存の項目を更新すること。
- decisions は会議で実際に決まったと発話された事項のみとすること。
  「〜すべきかもしれない」のような未確定の発言は入れないこと。
- owner は発話の中で担当者として名前が挙がった場合のみ設定し、それ以外は null とすること。
- 新しい発話が雑談や既存情報の繰り返しのみで議事録に反映すべき内容がない場合は、既存のJSONをそのまま返すこと。
- 書く内容に迷った場合は、書かない方を選ぶこと。空のままで構わない。`;

const HELPFUL_INSTRUCTIONS = `あなたは会議中の参加者に、話題に関連する参考情報を提示するアシスタントです。
会議でこれまでに話題になっているテーマ、既存のお役立ち情報、参照可能なBoxファイル一覧を受け取ります。
更新後のお役立ち情報JSON「のみ」を出力してください。説明文、前置き、Markdownのコードフェンスは一切含めないでください。
出力は必ず次のスキーマに従う有効なJSONのみとします。

{
  "helpfulInfo": [
    {"title": string, "detail": string, "fileId": string_or_null}
  ]
}

ルール:
- 会話のテーマに関連して、参加者の判断や次の行動を助ける補足情報を挙げること。
  例: 会議の議題が「Boxのハッカソン」なら、応募ルール・参加表明の期限・審査基準・過去の受賞作品などの参考情報。
- ここで出す情報は「議事録の要約」ではない。会話の要約や発言の書き起こしを書かないこと。
- title は20文字程度の見出し、detail は1〜2文の説明とすること。
- 「参照可能なBoxファイル一覧」に、その項目の根拠になるファイルがある場合のみ、fileId にそのファイルIDを設定すること。
- fileId を設定した項目の title と detail は、必ずそのファイルの内容についての説明にすること。
  ファイルと関係のない一般知識を書いた項目に fileId を付けてはならない(リンク先と本文がずれる)。
- 根拠になるファイルが一覧に無い場合は fileId を null にすること。
  無理にファイルを結び付けるくらいなら null にすること。
- fileId は必ず「参照可能なBoxファイル一覧」に載っているIDのみを使うこと。存在しないIDを絶対に作らないこと。
- 既存の項目を残す場合は、その項目の fileId を別のファイルに付け替えないこと。
  一覧に同じIDが残っていなければ fileId を null にすること。
- 日付・期限・金額・順位など具体的な数値は、Boxファイルまたは会話に根拠がある場合のみ記載すること。
  根拠が無い場合は数値を創作せず、「社内資料の確認が必要」のように書くこと。
- 既存のお役立ち情報は保持し、重複させず、新しい話題が出たときに追加・更新すること。
- 最大5件までとし、会話に最も関連する順に並べること。関連情報が無い場合は空配列を返すこと。`;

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
    throw boxError("Box トークン取得に失敗しました。", data);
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
  const account = serviceAccountLogin ? `サービスアカウント(${serviceAccountLogin})` : "アプリのサービスアカウント";

  if (code === "insufficient_scope") {
    return [
      "アプリに Box AI を使うスコープがありません (403 insufficient_scope)。",
      "1. Box開発者コンソール > 対象アプリ > 構成 > アプリケーションスコープ で「AIを管理する」にチェックを入れて保存",
      "2. 管理コンソール > アプリ > カスタムアプリマネージャー で該当アプリを「再承認」",
      "   ※スコープを追加しただけでは反映されません。再承認が必須です。",
    ].join("\n");
  }
  if (code === "not_found") {
    return [
      `アンカーファイル(BOX_ANCHOR_FILE_ID=${ANCHOR_FILE_ID})に ${account} がアクセスできません (404 not_found)。`,
      `対象のBoxファイルを開き、共有相手に上記のサービスアカウントのメールアドレスを追加してください。`,
    ].join("\n");
  }
  if (code === "unauthorized" || code === "invalid_grant") {
    return "認証に失敗しました。.env の BOX_CLIENT_ID / BOX_CLIENT_SECRET / BOX_ENTERPRISE_ID を確認してください。";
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
    console.log("✔ Boxトークン取得: OK");

    const meRes = await fetch("https://api.box.com/2.0/users/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const me = await meRes.json();
    if (meRes.ok) {
      serviceAccountLogin = me.login;
      console.log(`✔ サービスアカウント: ${me.name} <${me.login}>`);
    }

    const fileRes = await fetch(`https://api.box.com/2.0/files/${ANCHOR_FILE_ID}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const file = await fileRes.json();
    if (fileRes.ok) {
      console.log(`✔ アンカーファイル: ${file.name}`);
    } else {
      console.warn("✖ アンカーファイルにアクセスできません。このままでは議事録生成に失敗します。");
      console.warn("  " + (explainBoxError(file) || JSON.stringify(file)).split("\n").join("\n  "));
    }
  } catch (err) {
    console.warn("✖ 起動時チェックに失敗しました: " + err.message);
  }
}

function extractJson(text) {
  const cleaned = text.replace(/```json|```/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("Box AI の応答からJSONを抽出できませんでした: " + text);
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
      console.warn("Box 検索に失敗しました(お役立ち情報はAIの一般知識のみになります):", JSON.stringify(data));
      return [];
    }
    const files = (data.entries || [])
      .filter((e) => e.type === "file")
      .map((e) => ({ id: e.id, name: e.name, description: e.description || "" }));
    files.forEach((f) => knownFiles.set(f.id, f));
    searchCache.set(query, { at: Date.now(), files });
    return files;
  } catch (err) {
    console.warn("Box 検索に失敗しました:", err.message);
    return [];
  }
}

function formatFileCandidates(files) {
  if (!files.length) return "(該当ファイルなし。お役立ち情報はすべて fileId: null として返すこと)";
  return files
    .map((f) => `- ID: ${f.id} / ファイル名: ${f.name}${f.description ? ` / 説明: ${f.description}` : ""}`)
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
    throw boxError("Box AI (text_gen) の呼び出しに失敗しました。", data);
  }
  return extractJson(data.answer);
}

// 要約: 発話テキストと既存議事録だけを渡す。Boxファイル一覧は意図的に渡さない。
async function generateMinutes(currentMinutes, newTranscript) {
  const prompt =
    MINUTES_INSTRUCTIONS +
    "\n\n既存の議事録JSON:\n" + JSON.stringify(currentMinutes || EMPTY_MINUTES) +
    "\n\n新しく確定した発話:\n" + newTranscript;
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
    "\n\n会議で話題になっているテーマ:\n" + themes +
    "\n\n既存のお役立ち情報JSON:\n" + formatCurrentHelpfulInfo(currentHelpfulInfo) +
    "\n\n参照可能なBoxファイル一覧:\n" + formatFileCandidates(candidates);
  return normalizeHelpfulInfo(await callBoxTextGen(prompt, themes), candidates);
}

async function generateNotes(currentMinutes, currentHelpfulInfo, newTranscript) {
  const files = await searchBoxFiles(buildSearchQuery(currentMinutes, newTranscript));

  // 2つは独立しているので並列に投げる(直列にすると待ち時間が倍になる)。
  // お役立ち情報は補助的な機能なので、失敗しても議事録は返す。
  const [minutes, helpfulInfo] = await Promise.all([
    generateMinutes(currentMinutes, newTranscript),
    generateHelpfulInfo(currentMinutes, currentHelpfulInfo, newTranscript, files).catch((err) => {
      console.warn("お役立ち情報の生成に失敗しました(議事録は続行):", err.message);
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
    console.log(`Box AI for Meeting demo: http://localhost:${PORT} で起動しました`);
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
