require("dotenv").config();
const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, "public")));

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    hasApiKey: Boolean(process.env.GOOGLE_PLACES_API_KEY),
  });
});

app.get("/api/cafes", async (req, res) => {
  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!apiKey || apiKey === "your_key_here") {
    return res.status(500).json({ error: "GOOGLE_PLACES_API_KEY is not configured." });
  }

  // Default test coordinates (Kolkata area); we'll wire browser geolocation/area input next
  const lat = Number(req.query.lat) || 22.5726;
  const lng = Number(req.query.lng) || 88.3639;
  const radius = Number(req.query.radius) || 1000;

  try {
    const response = await fetch("https://places.googleapis.com/v1/places:searchNearby", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        // Minimal Pro mask: keeps SKU low while giving us place IDs + names
        "X-Goog-FieldMask": "places.id,places.displayName",
      },
      body: JSON.stringify({
        includedTypes: ["cafe"],
        maxResultCount: 20,
        locationRestriction: {
          circle: {
            center: { latitude: lat, longitude: lng },
            radius,
          },
        },
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ error: data.error?.message || "Places API error" });
    }

    const cafes = (data.places || []).map((place) => ({
      id: place.id,
      name: place.displayName?.text || "Unnamed cafe",
    }));

    res.json({ cafes });
  } catch (err) {
    res.status(500).json({ error: "Failed to reach Google Places API." });
  }
});

app.listen(PORT, () => {
  console.log(`Adda running at http://localhost:${PORT}`);
});