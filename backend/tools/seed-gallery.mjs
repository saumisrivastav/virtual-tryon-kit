// Seed content for the loading-screen gallery.
//
// Generates try-on images with the SAME prompt and the SAME model config the
// production function uses, so the strip a shopper sees while waiting is an
// honest sample of what they are about to get rather than nicer marketing art.
//
// It calls Gemini directly instead of going through the deployed function on
// purpose: the function rate-limits to a few per hour per IP, correct for
// shoppers and useless for seeding twenty images.
//
//   GEMINI_API_KEY=... node tools/seed-gallery.mjs [outDir]
//
// Both the "customer" and the garment come from the store's own catalogue, so
// no real customer photo is ever involved. See seed-pairs.example.json.
import { GoogleGenAI } from "@google/genai";
import sharp from "sharp";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { getFrontViewPrompt } from "../lib/prompts.js";

const KEY = process.env.GEMINI_API_KEY;
if (!KEY) { console.error("Set GEMINI_API_KEY"); process.exit(1); }
const OUT = process.argv[2] || "/tmp/vto-gallery";
const MODEL = "gemini-3.1-flash-image";
// tools/seed-pairs.json: [{ "person": url, "garment": url, "title": "..." }].
// Take the person from a DIFFERENT product than the garment, so every pair is a
// real swap. See seed-pairs.example.json.
const PAIRS_FILE = process.env.SEED_PAIRS || new URL("./seed-pairs.json", import.meta.url);
const PAIRS = JSON.parse(await readFile(PAIRS_FILE, "utf8"));

const ai = new GoogleGenAI({ apiKey: KEY });

async function grab(url, asPerson) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch ${url}: ${res.status}`);
  const raw = Buffer.from(await res.arrayBuffer());
  // The person image is downscaled the way the browser downscales an upload,
  // so the model is given the same quality of input it gets in production.
  if (asPerson) {
    return { buffer: await sharp(raw).resize({ height: 1024, withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer(), mimeType: "image/jpeg" };
  }
  return { buffer: raw, mimeType: "image/png" };
}

await mkdir(OUT, { recursive: true });
const manifest = [];
let ok = 0, failed = 0;

for (const [i, { person: personUrl, garment: garmentUrl, title }] of PAIRS.entries()) {
  const n = String(i + 1).padStart(2, "0");
  try {
    const [person, garment] = await Promise.all([grab(personUrl, true), grab(garmentUrl, false)]);
    const t0 = Date.now();
    const response = await ai.models.generateContent({
      model: MODEL,
      contents: [{
        role: "user",
        parts: [
          { text: getFrontViewPrompt(title, null) },
          { inlineData: { mimeType: person.mimeType, data: person.buffer.toString("base64") } },
          { inlineData: { mimeType: garment.mimeType, data: garment.buffer.toString("base64") } },
        ],
      }],
      config: {
        responseModalities: ["TEXT", "IMAGE"],
        imageConfig: { aspectRatio: "3:4", imageSize: "1K" },
        thinkingConfig: { thinkingLevel: "MINIMAL", includeThoughts: false },
      },
    });
    const part = (response?.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data && !p.thought);
    if (!part) throw new Error("no image (" + (response?.candidates?.[0]?.finishReason || "?") + ")");

    const png = Buffer.from(part.inlineData.data, "base64");
    // Two sizes: a small one for the strip, so twenty thumbnails do not cost
    // the shopper megabytes while they are already waiting on a render.
    const full  = await sharp(png).webp({ quality: 88 }).toBuffer();
    const thumb = await sharp(png).resize({ width: 320 }).webp({ quality: 78 }).toBuffer();
    await writeFile(`${OUT}/vto-gallery-${n}.webp`, full);
    await writeFile(`${OUT}/vto-gallery-${n}-thumb.webp`, thumb);
    manifest.push({ n, title, kb: Math.round(full.length / 1024), thumbKb: Math.round(thumb.length / 1024) });
    console.log(`  ${n} ${title.padEnd(16)} ${((Date.now() - t0) / 1000).toFixed(1)}s  ${Math.round(full.length/1024)}KB / ${Math.round(thumb.length/1024)}KB thumb`);
    ok++;
  } catch (err) {
    console.log(`  ${n} ${title.padEnd(16)} FAILED: ${err.message}`);
    failed++;
  }
}

await writeFile(`${OUT}/manifest.json`, JSON.stringify(manifest, null, 2));
console.log(`\n${ok} generated, ${failed} failed -> ${OUT}`);
