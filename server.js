require("dotenv").config();
const express = require("express");
const fs = require("fs").promises;
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const GEOAPIFY_API_KEY = process.env.GEOAPIFY_API_KEY;
const REVIEWS_FILE = path.join(__dirname, "reviews.json");
const ALLOWED_TAGS = new Map([
  ["veg", "Veg"],
  ["non-veg", "Non-Veg"],
  ["cake", "Cake"],
]);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// Sequential queue so concurrent community POSTs never clobber reviews.json
let reviewsWriteQueue = Promise.resolve();

function isValidPlaceId(id) {
  return typeof id === "string" && id.trim().length > 0 && !RESERVED_KEYS.has(id.trim());
}

async function readReviewsStore() {
  try {
    const raw = await fs.readFile(REVIEWS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw err;
  }
}

function writeReviewsStore(store) {
  const payload = JSON.stringify(store, null, 2);
  reviewsWriteQueue = reviewsWriteQueue.then(() =>
    fs.writeFile(REVIEWS_FILE, payload, "utf8")
  );
  return reviewsWriteQueue;
}

function formatCommunityResponse(entry) {
  const dishes = Array.isArray(entry?.dishes) ? entry.dishes : [];
  const reviews = Array.isArray(entry?.reviews) ? entry.reviews : [];
  const rated = reviews.filter((r) => typeof r.rating === "number" && Number.isFinite(r.rating));
  const avgRating = rated.length
    ? Number((rated.reduce((sum, r) => sum + r.rating, 0) / rated.length).toFixed(1))
    : null;

  return {
    dishes,
    reviews,
    avgRating,
    reviewCount: reviews.length,
  };
}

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
      return res.status(response.status).json({ error: data.message || "Geocode failed." });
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

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return res.status(400).json({ error: "Valid lat and lng are required." });
  }
  if (!GEOAPIFY_API_KEY) {
    return res.status(500).json({ error: "GEOAPIFY_API_KEY is missing in .env." });
  }

  try {
    console.log("[/api/cafes]", { lat, lng, radiusKm, radiusMeters, limit });

    const url =
      `https://api.geoapify.com/v2/places?categories=catering.cafe` +
      `&filter=circle:${lng},${lat},${radiusMeters}` +
      `&bias=proximity:${lng},${lat}` +
      `&limit=${limit}&apiKey=${encodeURIComponent(GEOAPIFY_API_KEY)}`;

    const response = await fetch(url);
    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ error: data.message || "Places request failed." });
    }

    const cafes = (data.features || []).map((f, idx) => {
      const p = f.properties || {};
      const coords = f.geometry?.coordinates || [];
      return {
        id: p.place_id || `cafe-${idx}`,
        name: p.name || "Unnamed Cafe",
        address: p.formatted || p.address_line2 || "Address unavailable",
        distanceMeters: p.distance ?? null,
        lat: coords[1] ?? null,
        lng: coords[0] ?? null,
        categories: p.categories || [],
      };
    });

    res.json({
      radiusKm,
      radiusMeters,
      limit,
      count: cafes.length,
      cafes,
    });
  } catch {
    res.status(500).json({ error: "Failed to fetch cafes from Geoapify." });
  }
});

// Live cafe metadata from Geoapify Place Details API
app.get("/api/cafe-details", async (req, res) => {
  const id = (req.query.id || "").trim();
  if (!isValidPlaceId(id)) {
    return res.status(400).json({ error: "A valid place 'id' query parameter is required." });
  }
  if (!GEOAPIFY_API_KEY) {
    return res.status(500).json({ error: "GEOAPIFY_API_KEY is missing in .env." });
  }

  try {
    const url =
      `https://api.geoapify.com/v2/place-details?id=${encodeURIComponent(id)}` +
      `&apiKey=${encodeURIComponent(GEOAPIFY_API_KEY)}`;

    const response = await fetch(url);
    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({
        error: data.message || "Place details request failed.",
      });
    }

    const feature = data.features?.[0];
    if (!feature) {
      return res.status(404).json({ error: "Cafe details not found." });
    }

    const p = feature.properties || {};
    const raw = p.datasource?.raw || {};
    const coords = feature.geometry?.coordinates || [];

    const rawCuisine = p.catering?.cuisine || raw.cuisine || null;
    const cuisine = typeof rawCuisine === "string"
      ? rawCuisine.split(";").map((s) => s.trim().replace(/_/g, " ")).filter(Boolean).join(", ")
      : null;

    res.json({
      id: p.place_id || id,
      name: p.name || raw.name || null,
      address: p.formatted || p.address_line2 || null,
      openingHours: p.opening_hours || raw.opening_hours || null,
      cuisine: cuisine || null,
      website: p.website || p.contact?.website || raw.website || null,
      phone: p.contact?.phone || raw.phone || raw["contact:phone"] || null,
      lat: typeof coords[1] === "number" ? coords[1] : (typeof p.lat === "number" ? p.lat : null),
      lng: typeof coords[0] === "number" ? coords[0] : (typeof p.lon === "number" ? p.lon : null),
    });
  } catch {
    res.status(500).json({ error: "Failed to fetch cafe details from Geoapify." });
  }
});

// Lazy community dishes & reviews (backed by local reviews.json)
app.get("/api/cafes/:id/community", async (req, res) => {
  const id = (req.params.id || "").trim();
  if (!isValidPlaceId(id)) {
    return res.status(400).json({ error: "A valid cafe id is required." });
  }

  try {
    const store = await readReviewsStore();
    const entry = Object.prototype.hasOwnProperty.call(store, id) ? store[id] : null;
    res.json(formatCommunityResponse(entry));
  } catch {
    res.status(500).json({ error: "Failed to read community data." });
  }
});

app.post("/api/cafes/:id/community", async (req, res) => {
  const id = (req.params.id || "").trim();
  if (!isValidPlaceId(id)) {
    return res.status(400).json({ error: "A valid cafe id is required." });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const hasRating = body.rating !== undefined && body.rating !== null && body.rating !== "";
  let rating = null;

  if (hasRating) {
    const parsedRating = Number(body.rating);
    if (!Number.isFinite(parsedRating) || parsedRating < 1 || parsedRating > 5) {
      return res.status(400).json({ error: "Rating must be a number between 1 and 5." });
    }
    rating = Math.round(parsedRating);
  }

  const reviewText = typeof body.reviewText === "string" ? body.reviewText.trim().slice(0, 600) : "";
  const dishName = typeof body.dishName === "string" ? body.dishName.trim().slice(0, 120) : "";

  let tag = null;
  if (typeof body.tag === "string" && body.tag.trim() !== "") {
    const normalizedTag = ALLOWED_TAGS.get(body.tag.trim().toLowerCase());
    if (!normalizedTag) {
      return res.status(400).json({ error: "Tag must be one of: Veg, Non-Veg, Cake." });
    }
    tag = normalizedTag;
  }

  if (rating === null && !reviewText && !dishName) {
    return res.status(400).json({
      error: "Provide at least a rating (1–5), a review, or a recommended dish.",
    });
  }

  try {
    const store = await readReviewsStore();
    const existing = Object.prototype.hasOwnProperty.call(store, id)
      ? store[id]
      : { dishes: [], reviews: [] };

    const entry = {
      dishes: Array.isArray(existing.dishes) ? existing.dishes : [],
      reviews: Array.isArray(existing.reviews) ? existing.reviews : [],
    };
    const now = new Date().toISOString();

    if (dishName) {
      entry.dishes.unshift({
        name: dishName,
        tag,
        createdAt: now,
      });
    }

    if (rating !== null || reviewText) {
      entry.reviews.unshift({
        rating,
        text: reviewText || null,
        dishName: dishName || null,
        tag,
        createdAt: now,
      });
    }

    store[id] = entry;
    await writeReviewsStore(store);

    res.status(201).json(formatCommunityResponse(entry));
  } catch {
    res.status(500).json({ error: "Failed to save community contribution." });
  }
});

app.listen(PORT, () => {
  console.log(`Adda server running on http://localhost:${PORT}`);
});