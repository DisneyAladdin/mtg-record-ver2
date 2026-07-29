import { generateNotes } from "@/lib/box";

// Box AI を2本並列で叩くため、既定のタイムアウトだと切れることがある。
export const maxDuration = 60;
// 会議ごとに毎回生成するので結果はキャッシュさせない。
export const dynamic = "force-dynamic";

export async function POST(request) {
  try {
    const { currentMinutes, currentHelpfulInfo, newTranscript } = await request.json();
    const updated = await generateNotes(currentMinutes, currentHelpfulInfo, newTranscript);
    return Response.json(updated);
  } catch (err) {
    console.error(err);
    return Response.json({ error: err.message }, { status: 500 });
  }
}
