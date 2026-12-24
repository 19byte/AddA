require("dotenv").config();
const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const GEOAPIFY_API_KEY = process.env.GEOAPIFY_API_KEY;

app.use(express.static(path.join(__dirname, "public")));

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    hasApiKey: Boolean(GEOAPIFY_API_KEY && GEOAPIFY_API_KEY !== "your_key_here"),
  });
});

app.get("/api/geocode", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) {
    return res.status(400).json({ error: "Location query 'q' is required." });
  }
  if (!GEOAPIFY_API_KEY) {
    return res.status(500).json({ error: "GEOAPIFY_API_KEY is missing in .env." });
  }

  try {
    const url =
      `https://api.geoapify.com/v1/geocode/search?text=${encodeURIComponent(q)}` +
      `&limit=1&apiKey=${encodeURIComponent(GEOAPIFY_API_KEY)}`;

    const response = await fetch(url);
    const data = await response.json();
    if (!response.ok) {
      console.error("Geoapify geocode error:", response.status, data);
      return res.status(response.status).json({ error: data.message || "Geocoding failed." });
    }

    const feature = data.features?.[0];
    const coords = feature?.geometry?.coordinates;
    if (!coords || coords.length < 2) {
      return res.status(404).json({ error: "Location not found." });
    }

    res.json({
      label: feature.properties?.formatted || q,
      lng: coords[0],
      lat: coords[1],
    });
  } catch {
    res.status(500).json({ error: "Failed to reach Geoapify geocoding." });
  }
});



function computeMatchedCategories({ name, categories, cuisines }) {
  const searchBlob = [name, ...categories, ...cuisines].join(" ").toLowerCase();
  const vegSafeBlob = searchBlob.replace(/\bnon[\s-]*veg\b/g, " ");
  const matched = [];

  if (PREF_KEYWORDS.coffee.some((kw) => searchBlob.includes(kw))) {
    matched.push("coffee");
  }
  if (PREF_KEYWORDS.bakery.some((kw) => searchBlob.includes(kw))) {
    matched.push("bakery");
  }
  if (PREF_KEYWORDS.veg.some((kw) => vegSafeBlob.includes(kw))) {
    matched.push("veg");
  }
  if (PREF_KEYWORDS["non-veg"].some((kw) => searchBlob.includes(kw))) {
    matched.push("non-veg");
  }

  return matched;
}

function compareByDistance(a, b) {
  const distA = typeof a.distanceMeters === "number" && Number.isFinite(a.distanceMeters)
    ? a.distanceMeters
    : Number.POSITIVE_INFINITY;
  const distB = typeof b.distanceMeters === "number" && Number.isFinite(b.distanceMeters)
    ? b.distanceMeters
    : Number.POSITIVE_INFINITY;
  return distA - distB;
}

app.get("/api/cafes", async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  const rawRadius = Number(req.query.radius);
  let parsedKm = Number.isFinite(rawRadius) && rawRadius > 0 ? rawRadius : 2;
  if (parsedKm >= 50) {
    parsedKm = parsedKm / 1000;
  }
  const radiusKm = parsedKm <= 1 ? 1 : parsedKm <= 2 ? 2 : 5;
  const radiusMeters = Math.round(radiusKm * 1000);
  const limit = radiusKm === 1 ? 20 : radiusKm === 2 ? 50 : 100;

  const rawPref = typeof req.query.pref === "string" ? req.query.pref.trim().toLowerCase() : "all";
  const pref = rawPref;

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return res.status(400).json({ error: "Valid lat and lng are required." });
  }
  if (!GEOAPIFY_API_KEY) {
    return res.status(500).json({ error: "GEOAPIFY_API_KEY is missing in .env." });
  }

  try {
    console.log("[/api/cafes]", { lat, lng, radiusKm, radiusMeters, limit, pref });

    const url =
      `https://api.geoapify.com/v2/places?categories=catering.cafe` +
      `&filter=circle:${lng},${lat},${radiusMeters}` +
      `&bias=proximity:${lng},${lat}` +
      `&limit=${limit}&apiKey=${encodeURIComponent(GEOAPIFY_API_KEY)}`;

    const response = await fetch(url);
    const data = await response.json();
    if (!response.ok) {
      console.error("Geoapify places error:", response.status, data);
      return res.status(response.status).json({ error: data.message || "Places request failed." });
    }

    const cafes = (data.features || []).map((f, idx) => {
      const p = f.properties || {};
      const coords = f.geometry?.coordinates || [];
      const name = p.name || "Unnamed Cafe";
      const categories = Array.isArray(p.categories) ? p.categories : [];
      const cuisines = [p.catering?.cuisine, p.cuisine, p.datasource?.raw?.cuisine]
        .filter((v) => typeof v === "string" && v.trim() !== "")
        .flatMap((v) => v.split(";").map((s) => s.trim()))
        .filter(Boolean);
      const matchedCategories = computeMatchedCategories({ name, categories, cuisines });
      const isMatch = pref !== "all" && matchedCategories.includes(pref);

      return {
        id: p.place_id || `cafe-${idx}`,
        name,
        address: p.formatted || p.address_line2 || "Address unavailable",
        distanceMeters: p.distance ?? null,
        lat: coords[1] ?? null,
        lng: coords[0] ?? null,
        categories,
        cuisines,
        matchedCategories,
        isMatch,
      };
    });

    // Priority sort: matching cafes first (by distance asc), then remaining (by distance asc)
    if (pref !== "all") {
      cafes.sort((a, b) => {
        if (a.isMatch !== b.isMatch) return a.isMatch ? -1 : 1;
        return compareByDistance(a, b);
      });
    } else {
      cafes.sort(compareByDistance);
    }

    const matchCount = pref !== "all" ? cafes.filter((c) => c.isMatch).length : 0;

    res.json({
      radiusKm,
      radiusMeters,
      limit,
      pref,
      matchCount,
      count: cafes.length,
      cafes,
    });
  } catch (err) {
    console.error("Server / Geoapify fetch crash:", err);
    res.status(500).json({ error: "Failed to fetch cafes from Geoapify." });
  }
});

app.listen(PORT, () => {
  console.log(`Adda server running on http://localhost:${PORT}`);
});