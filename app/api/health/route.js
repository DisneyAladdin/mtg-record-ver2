import { getBoxToken, explainBoxError } from "@/lib/box";

// 元のローカルサーバーが起動時に走らせていたセルフチェックの置き換え。
// サーバーレスには「起動時」が無いので、デプロイ後に /api/health を開いて
// 「トークン・サービスアカウント・アンカーファイル」の3点を確認する。
// (メタデータAPIしか使わないのでAIクォータは消費しない)
export const dynamic = "force-dynamic";

export async function GET() {
  const checks = [];
  let ok = true;

  try {
    const token = await getBoxToken();
    checks.push({ name: "Box token", ok: true });

    const meRes = await fetch("https://api.box.com/2.0/users/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const me = await meRes.json();
    let serviceAccountLogin = null;
    if (meRes.ok) {
      serviceAccountLogin = me.login;
      checks.push({ name: "Service account", ok: true, detail: `${me.name} <${me.login}>` });
    } else {
      ok = false;
      checks.push({
        name: "Service account",
        ok: false,
        detail: explainBoxError(me) || JSON.stringify(me),
      });
    }

    const fileRes = await fetch(`https://api.box.com/2.0/files/${process.env.BOX_ANCHOR_FILE_ID}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const file = await fileRes.json();
    if (fileRes.ok) {
      checks.push({ name: "Anchor file", ok: true, detail: file.name });
    } else {
      ok = false;
      checks.push({
        name: "Anchor file",
        ok: false,
        detail:
          "Cannot access the anchor file. Minutes generation will fail until this is fixed.\n" +
          (explainBoxError(file, serviceAccountLogin) || JSON.stringify(file)),
      });
    }
  } catch (err) {
    ok = false;
    checks.push({ name: "Startup check", ok: false, detail: err.message });
  }

  return Response.json({ ok, checks }, { status: ok ? 200 : 500 });
}
