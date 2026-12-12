// Consi AI search reader (Dec 3, 2026). Reads every search (not just questions) and says what the searcher is after:
// the federal rules, statutes, or local rules that govern it, plus a cleaner keyword search. The app never shows this
// model's words as an answer; it only uses the citations and keywords to find Consi's own entries, so a wrong guess
// just finds nothing. Uses Cloudflare Workers AI (binding AI); caps use the D1 binding DB; identical searches are cached.
const FAST = "@cf/meta/llama-3.1-8b-instruct-fast", BIG = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const PER_DEVICE_DAY = 400, ALL_DAY = 10000;
const SYS = `You read search queries typed into Consi, a U.S. court rules app for litigators, and say what rules govern them.
Reply with ONLY a JSON object, no prose:
{"cites":[...],"q":"...","court":"...","state":"..."}
- cites: up to 4 citations that most directly govern the query, most specific first, in exactly these forms: "FRCP 26(a)(2)(D)", "FRE 803(6)", "FRAP 4(a)(1)(A)", "28 U.S.C. § 1446(b)", "Sup. Ct. R. 13". Use state rules only if the query names a state, as "NRCP 12(a)". Empty list if unsure. Never invent a subdivision you are not sure of; cite the whole rule instead ("FRCP 26").
- q: 2 to 6 plain keywords a rule's text would use for this, fixing typos and expanding abbreviations ("msj" -> "summary judgment", "pi" -> "preliminary injunction", "rog" -> "interrogatories").
- court: a federal court the query names, as a short id like "sdny", "cdcal", "dnev", "ca9", "dmass", or "" if none.
- state: a two-letter state code if the query is about a state's own courts or rules, else "".`;
const json = (o, s = 200, cache) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": cache || "no-store" } });
function clean(o) {
  const cites = (Array.isArray(o && o.cites) ? o.cites : []).map(c => String(c).replace(/\s+/g, " ").trim().slice(0, 60)).filter(Boolean).slice(0, 4);
  return { cites, q: String((o && o.q) || "").replace(/[^\w\s'.()§-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80),
    court: String((o && o.court) || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10), state: String((o && o.state) || "").toLowerCase().replace(/[^a-z]/g, "").slice(0, 2) };
}
// Dec 11, 2026: the live reader returned nothing for every search. Accept every reply shape Workers AI uses (a string,
// an already-parsed object, or {result:{response}}), take the first complete {...}, and say why when it finds nothing.
function parse(r) {
  if (r && typeof r === "object" && !Array.isArray(r) && (r.cites || r.q)) return r;
  const t = String(r == null ? "" : (typeof r === "object" ? JSON.stringify(r) : r));
  const a = t.indexOf("{"); if (a < 0) return null;
  for (let b = t.lastIndexOf("}"); b > a; b = t.lastIndexOf("}", b - 1)) { try { return JSON.parse(t.slice(a, b + 1)); } catch (e) { } }
  return null;
}
export async function onRequestGet({ request, env }) {
  try {
    if (!env.AI) return json({ off: 1 });
    const u = new URL(request.url), q = String(u.searchParams.get("q") || "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 200);
    const ctx = String(u.searchParams.get("c") || "").replace(/[^\w .,'-]/g, "").slice(0, 60);
    if (q.length < 3) return json({ cites: [], q: "" });
    if (env.DB) {
      const day = new Date().toISOString().slice(0, 10), id = String(u.searchParams.get("d") || "").replace(/[^a-z0-9]/gi, "").slice(0, 32) || "anon";
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS qreads (id TEXT, day TEXT, n INTEGER, PRIMARY KEY (id, day))").run();
      const all = await env.DB.prepare("SELECT COALESCE(SUM(n),0) t FROM qreads WHERE day = ?").bind(day).first();
      if ((all && all.t) >= ALL_DAY) return json({ off: 1 });
      const me = await env.DB.prepare("SELECT n FROM qreads WHERE id = ? AND day = ?").bind(id, day).first();
      if (me && me.n >= (id === "anon" ? 2000 : PER_DEVICE_DAY)) return json({ off: 1 });
      await env.DB.prepare("INSERT INTO qreads (id, day, n) VALUES (?, ?, 1) ON CONFLICT(id, day) DO UPDATE SET n = n + 1").bind(id, day).run();
      if (Math.random() < 0.02) await env.DB.prepare("DELETE FROM qreads WHERE day < ?").bind(new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10)).run();
    }
    const msg = [{ role: "system", content: SYS }, { role: "user", content: (ctx ? "Searched inside: " + ctx + "\n" : "") + "Query: " + q }];
    let o = null, why = "";
    for (const model of [FAST, BIG]) {
      try { const out = await env.AI.run(model, { messages: msg, max_tokens: 320, temperature: 0 }); const r = out && (out.response != null ? out.response : (out.result && out.result.response != null ? out.result.response : out)); o = parse(r); if (o) break; why = "unreadable reply: " + String(typeof r === "object" ? JSON.stringify(r) : r).slice(0, 120); } catch (e) { why = "model error: " + String((e && e.message) || e).slice(0, 120); }
    }
    if (!o) return json({ cites: [], q: "", why });
    return json(clean(o));
  } catch (e) { return json({ off: 1 }); }
}
export async function onRequestPost() { return new Response(null, { status: 405 }); }
