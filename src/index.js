const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const LB_CACHE_MS = 30_000;
let lbMemCache = { data: null, expiresAt: 0 };

function makeId(len = 6) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return out;
}

function cleanText(input, maxLen = 24) {
  return String(input || "")
    .replace(/[<>"'&]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

async function getSparkData(db, id) {
  const spark = await db
    .prepare(
      `SELECT seq, id, handle, parent_id, root_id, path, depth, city, country, lat, lng, created_at
       FROM sparks WHERE id = ?`
    )
    .bind(id)
    .first();

  if (!spark) return null;

  // SQLite B-tree prefix range: '/' is ASCII 47, '0' is ASCII 48
  const pathStart = spark.path;
  const pathEnd = spark.path.slice(0, -1) + "0";

  const [statsRes, hopsRes, parentRes, globalRes] = await db.batch([
    db
      .prepare(
        `SELECT
           COUNT(*) AS total_reach,
           COUNT(DISTINCT city || ',' || country) AS cities_count,
           COUNT(DISTINCT country) AS countries_count,
           COALESCE(MAX(depth), ?) AS max_depth
         FROM sparks
         WHERE path > ? AND path < ?`
      )
      .bind(spark.depth, pathStart, pathEnd),
    db
      .prepare(
        `SELECT id, handle, parent_id, city, country, lat, lng, depth, created_at
         FROM sparks
         WHERE path > ? AND path < ?
         ORDER BY seq DESC
         LIMIT 60`
      )
      .bind(pathStart, pathEnd),
    spark.parent_id
      ? db
          .prepare(`SELECT id, handle, city, country FROM sparks WHERE id = ?`)
          .bind(spark.parent_id)
      : db.prepare(`SELECT NULL AS id WHERE 0`),
    db.prepare(`SELECT COALESCE(MAX(seq), 0) AS total_sparks FROM sparks`),
  ]);

  const stats = statsRes.results[0] || {
    total_reach: 0,
    cities_count: 0,
    countries_count: 0,
    max_depth: spark.depth,
  };

  const hops = hopsRes.results || [];
  const parent = parentRes.results[0] || null;
  const globalTotal = globalRes.results[0]?.total_sparks || 1;

  const cityTrail = [spark.city];
  for (let i = hops.length - 1; i >= 0; i--) {
    const c = hops[i].city;
    if (c && cityTrail[cityTrail.length - 1] !== c && !cityTrail.includes(c)) {
      cityTrail.push(c);
    }
    if (cityTrail.length >= 8) break;
  }

  return {
    spark,
    parent,
    stats: {
      totalReach: Number(stats.total_reach || 0),
      citiesCount: Math.max(1, Number(stats.cities_count || 0) + 1),
      countriesCount: Math.max(1, Number(stats.countries_count || 0) + 1),
      generations: Math.max(0, Number(stats.max_depth || spark.depth) - spark.depth),
      globalTotal: Number(globalTotal),
    },
    cityTrail,
    hops,
  };
}

async function getLeaderboardData(db) {
  const [countriesRes, chainsRes, totalsRes] = await db.batch([
    db.prepare(
      `SELECT country, COUNT(*) AS sparks_count
       FROM sparks
       WHERE country != ''
       GROUP BY country
       ORDER BY sparks_count DESC
       LIMIT 5`
    ),
    db.prepare(
      `SELECT
         r.id AS root_id,
         r.seq AS root_seq,
         r.handle AS starter_handle,
         r.city AS starter_city,
         r.country AS starter_country,
         c.total_sparks,
         c.max_depth,
         c.cities_count,
         c.last_active
       FROM (
         SELECT
           root_id,
           COUNT(*) AS total_sparks,
           MAX(depth) AS max_depth,
           COUNT(DISTINCT city) AS cities_count,
           MAX(created_at) AS last_active
         FROM sparks
         GROUP BY root_id
         ORDER BY total_sparks DESC, max_depth DESC, last_active DESC
         LIMIT 5
       ) c
       JOIN sparks r ON r.id = c.root_id
       ORDER BY c.total_sparks DESC, c.max_depth DESC, c.last_active DESC`
    ),
    db.prepare(
      `SELECT
         COUNT(*) AS total_sparks,
         COUNT(DISTINCT country) AS total_countries
       FROM sparks`
    ),
  ]);

  const totals = totalsRes.results[0] || { total_sparks: 0, total_countries: 0 };

  return {
    globalTotal: Number(totals.total_sparks || 0),
    countriesTotal: Number(totals.total_countries || 0),
    updatedAt: Math.floor(Date.now() / 1000),
    topCountries: (countriesRes.results || []).map((row) => ({
      country: row.country,
      count: Number(row.sparks_count || 0),
    })),
    topChains: (chainsRes.results || []).map((row) => ({
      rootId: row.root_id,
      rootSeq: Number(row.root_seq || 0),
      starterHandle: row.starter_handle,
      starterCity: row.starter_city,
      starterCountry: row.starter_country,
      totalSparks: Number(row.total_sparks || 1),
      maxDepth: Number(row.max_depth || 0),
      citiesCount: Number(row.cities_count || 1),
      lastActive: Number(row.last_active || 0),
    })),
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    // 1. Auto-detected viewer location + global pulse
    if (pathname === "/api/me" && request.method === "GET") {
      const cf = request.cf || {};
      const globalRow = await env.DB.prepare(
        `SELECT COALESCE(MAX(seq), 0) AS total FROM sparks`
      ).first();
      return json({
        city: cf.city || "",
        country: cf.country || "",
        totalSparks: Number(globalRow?.total || 0),
      });
    }

    // 2. Live Global Leaderboard (cached 30s in-isolate + edge cache)
    if (pathname === "/api/leaderboard" && request.method === "GET") {
      const now = Date.now();
      if (lbMemCache.data && now < lbMemCache.expiresAt) {
        return json(lbMemCache.data, 200, {
          "Cache-Control": "public, max-age=30",
        });
      }

      const cache = caches.default;
      const cacheKey = new Request(url.toString(), { method: "GET" });
      try {
        const cached = await cache.match(cacheKey);
        if (cached) return cached;
      } catch (_) {}

      const data = await getLeaderboardData(env.DB);
      lbMemCache = { data, expiresAt: now + LB_CACHE_MS };

      const response = json(data, 200, {
        "Cache-Control": "public, max-age=30",
      });

      try {
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
      } catch (_) {}

      return response;
    }

    // 3. Claim / pass a spark
    if (pathname === "/api/claim" && request.method === "POST") {
      try {
        const body = await request.json();
        const handle = cleanText(body.handle, 22);
        const parentId = cleanText(body.parentId, 12).toLowerCase();
        const customCity = cleanText(body.city, 30);

        if (!handle || handle.length < 2) {
          return json({ error: "Enter a name or handle (at least 2 characters)." }, 400);
        }

        const cf = request.cf || {};
        const city = customCity || cleanText(cf.city, 30) || "Earth";
        const country = cleanText(cf.country, 8) || "GLB";
        const lat = Number.isFinite(Number(cf.latitude)) ? Number(cf.latitude) : 0;
        const lng = Number.isFinite(Number(cf.longitude)) ? Number(cf.longitude) : 0;

        let parent = null;
        if (parentId) {
          parent = await env.DB.prepare(
            `SELECT id, root_id, path, depth FROM sparks WHERE id = ?`
          )
            .bind(parentId)
            .first();
        }

        const id = makeId(6);
        const rootId = parent ? parent.root_id : id;
        const depth = parent ? parent.depth + 1 : 0;
        const path = parent ? `${parent.path}${id}/` : `${id}/`;
        const now = Math.floor(Date.now() / 1000);

        await env.DB.prepare(
          `INSERT INTO sparks (id, handle, parent_id, root_id, path, depth, city, country, lat, lng, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(id, handle, parent ? parent.id : null, rootId, path, depth, city, country, lat, lng, now)
          .run();

        // Keep early testing instant; rely on 30s cache once traffic ramps up
        if (!lbMemCache.data || lbMemCache.data.globalTotal < 50) {
          lbMemCache.expiresAt = 0;
        }

        const data = await getSparkData(env.DB, id);
        return json(data, 201);
      } catch (err) {
        return json({ error: "Could not ignite spark. Try again." }, 500);
      }
    }

    // 4. Fetch spark stats & map points (edge-cached 10s)
    if (pathname.startsWith("/api/spark/") && request.method === "GET") {
      const id = cleanText(pathname.replace("/api/spark/", ""), 12).toLowerCase();
      if (!id) return json({ error: "Missing spark ID" }, 400);

      const cache = caches.default;
      const cacheKey = new Request(url.toString(), { method: "GET" });
      try {
        const cached = await cache.match(cacheKey);
        if (cached) return cached;
      } catch (_) {}

      const data = await getSparkData(env.DB, id);
      if (!data) return json({ error: "Spark not found" }, 404);

      const response = json(data, 200, {
        "Cache-Control": "public, max-age=10",
      });

      try {
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
      } catch (_) {}

      return response;
    }

    // 5. Dynamic share link (/s/:id) with personalized WhatsApp / X link preview
    if (pathname.startsWith("/s/")) {
      const id = cleanText(pathname.replace("/s/", "").split("/")[0], 12).toLowerCase();
      const assetRes = await env.ASSETS.fetch(new Request(new URL("/index.html", request.url)));

      if (!id) return assetRes;

      const spark = await env.DB.prepare(
        `SELECT seq, handle, city, country FROM sparks WHERE id = ?`
      )
        .bind(id)
        .first();

      if (!spark) return assetRes;

      const title = `🔥 ${spark.handle} passed you the 2027 Spark (#${spark.seq})`;
      const desc = `Live from ${spark.city}, ${spark.country}. Tap to claim your spark and see how many cities your chain hits before midnight!`;

      return new HTMLRewriter()
        .on("title", {
          element(el) {
            el.setInnerContent(title);
          },
        })
        .on('meta[property="og:title"], meta[name="twitter:title"]', {
          element(el) {
            el.setAttribute("content", title);
          },
        })
        .on('meta[property="og:description"], meta[name="twitter:description"]', {
          element(el) {
            el.setAttribute("content", desc);
          },
        })
        .transform(assetRes);
    }

    return env.ASSETS.fetch(request);
  },
};