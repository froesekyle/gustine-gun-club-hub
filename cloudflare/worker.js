const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
  "Content-Type": "application/json; charset=utf-8"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS });
}

function cleanRecord(row) {
  const season = String(row.season || "").trim();
  const date = String(row.date || "").trim();
  const blind = String(row.blind || "").trim().toUpperCase();
  const species = String(row.species || "").trim();
  const harvest = Number(row.harvest);
  if (!/^\d{4}-\d{2}$/.test(season)) throw new Error("Invalid season");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Invalid date");
  if (!blind || blind.length > 20) throw new Error("Invalid blind");
  if (!species || species.length > 40) throw new Error("Invalid species");
  if (!Number.isInteger(harvest) || harvest < 0 || harvest > 500) throw new Error("Invalid harvest count");
  return { season, date, blind, species, harvest };
}

function cleanHunterCount(row) {
  const season = String(row.season || "").trim();
  const date = String(row.date || "").trim();
  const hunters = Number(row.hunters);
  if (!/^\d{4}-\d{2}$/.test(season)) throw new Error("Invalid hunter-count season");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Invalid hunter-count date");
  if (!Number.isInteger(hunters) || hunters < 0 || hunters > 1000) throw new Error("Invalid hunter count");
  return { season, date, hunters };
}

function cleanBlindHunterCount(row) {
  const season = String(row.season || "").trim();
  const date = String(row.date || "").trim();
  const blind = String(row.blind || "").trim().toUpperCase();
  const hunters = Number(row.hunters);
  if (!/^\d{4}-\d{2}$/.test(season)) throw new Error("Invalid blind-hunter season");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Invalid blind-hunter date");
  if (!blind || blind.length > 20) throw new Error("Invalid blind-hunter blind");
  if (!Number.isInteger(hunters) || hunters < 0 || hunters > 1000) throw new Error("Invalid per-blind hunter count");
  return { season, date, blind, hunters };
}
export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/api/harvest") {
      const season = url.searchParams.get("season");
      const result = season
        ? await env.DB.prepare("SELECT season,date,blind,species,harvest FROM harvest_records WHERE season=? ORDER BY date,blind,species").bind(season).all()
        : await env.DB.prepare("SELECT season,date,blind,species,harvest FROM harvest_records ORDER BY date,blind,species").all();
      return json({ records: result.results || [] });
    }

    if (request.method === "GET" && url.pathname === "/api/blind-hunters") {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS blind_hunter_counts (season TEXT NOT NULL, date TEXT NOT NULL, blind TEXT NOT NULL, hunters INTEGER NOT NULL CHECK (hunters >= 0), updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (season,date,blind))").run();
      const season = url.searchParams.get("season");
      const result = season
        ? await env.DB.prepare("SELECT season,date,blind,hunters FROM blind_hunter_counts WHERE season=? ORDER BY date,blind").bind(season).all()
        : await env.DB.prepare("SELECT season,date,blind,hunters FROM blind_hunter_counts ORDER BY date,blind").all();
      return json({ blind_hunters: result.results || [] });
    }
    if (request.method === "GET" && url.pathname === "/api/hunters") {
      const season = url.searchParams.get("season");
      const result = season
        ? await env.DB.prepare("SELECT season,date,hunters FROM hunter_counts WHERE season=? ORDER BY date").bind(season).all()
        : await env.DB.prepare("SELECT season,date,hunters FROM hunter_counts ORDER BY date").all();
      return json({ hunters: result.results || [] });
    }

    if (request.method === "POST" && url.pathname === "/api/harvest") {
      if (!env.ADMIN_KEY || request.headers.get("X-Admin-Key") !== env.ADMIN_KEY) {
        return json({ error: "Unauthorized" }, 401);
      }
      let body;
      try { body = await request.json(); } catch { return json({ error: "Request body must be JSON" }, 400); }
      const rawRecords = body && Array.isArray(body.records) ? body.records : [];
      const rawHunters = body && Array.isArray(body.hunters) ? body.hunters : [];
      const rawBlindHunters = body && Array.isArray(body.blind_hunters) ? body.blind_hunters : [];
      if (!body || rawRecords.length > 10000 || rawHunters.length > 1000 || rawBlindHunters.length > 10000 || (!rawRecords.length && !rawHunters.length && !rawBlindHunters.length)) {
        return json({ error: "Send records and/or hunters arrays within the allowed limits" }, 400);
      }
      let records, hunters, blindHunters;
      try {
        records = rawRecords.map(cleanRecord);
        hunters = rawHunters.map(cleanHunterCount);
        blindHunters = rawBlindHunters.map(cleanBlindHunterCount);
      } catch (error) { return json({ error: error.message }, 400); }
      const statements = records.map(r => env.DB.prepare(
        "INSERT INTO harvest_records (season,date,blind,species,harvest,updated_at) VALUES (?,?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(season,date,blind,species) DO UPDATE SET harvest=excluded.harvest,updated_at=CURRENT_TIMESTAMP"
      ).bind(r.season, r.date, r.blind, r.species, r.harvest));
      const hunterStatements = hunters.map(r => env.DB.prepare(
        "INSERT INTO hunter_counts (season,date,hunters,updated_at) VALUES (?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(season,date) DO UPDATE SET hunters=excluded.hunters,updated_at=CURRENT_TIMESTAMP"
      ).bind(r.season, r.date, r.hunters));
      if (blindHunters.length) await env.DB.prepare("CREATE TABLE IF NOT EXISTS blind_hunter_counts (season TEXT NOT NULL, date TEXT NOT NULL, blind TEXT NOT NULL, hunters INTEGER NOT NULL CHECK (hunters >= 0), updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (season,date,blind))").run();
      const blindHunterStatements = blindHunters.map(r => env.DB.prepare(
        "INSERT INTO blind_hunter_counts (season,date,blind,hunters,updated_at) VALUES (?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(season,date,blind) DO UPDATE SET hunters=excluded.hunters,updated_at=CURRENT_TIMESTAMP"
      ).bind(r.season, r.date, r.blind, r.hunters));
      const allStatements = [...statements, ...hunterStatements, ...blindHunterStatements];
      for (let i = 0; i < allStatements.length; i += 100) await env.DB.batch(allStatements.slice(i, i + 100));
      return json({ ok: true, received: records.length, hunter_days_received: hunters.length, blind_hunter_counts_received: blindHunters.length });
    }

    return json({ error: "Not found" }, 404);
  }
};
