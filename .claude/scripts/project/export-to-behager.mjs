#!/usr/bin/env node
/**
 * export-to-behager.mjs
 *
 * Upload a completed image-blaster world's 3D assets to a Behager listing.
 *
 * Usage:
 *   node .claude/scripts/project/export-to-behager.mjs \
 *     --world <world-slug> \
 *     --listing-id <behager-listing-uuid> \
 *     --behager-url <https://your-behager-app.com> \
 *     --behager-api-key <admin-api-key>
 *
 * Required env (in addition to .env):
 *   BEHAGER_URL        Base URL of the Behager app  (or --behager-url)
 *   BEHAGER_API_KEY    Admin API key / cookie        (or --behager-api-key)
 *
 * The script:
 *   1. Reads worlds/<slug>/output/world/ for the generated assets
 *   2. POSTs to /api/admin/listings/<id>/3d to create a pending record
 *   3. PATCHes to /api/admin/listings/<id>/3d with the actual files
 *      (splat .spz, collider .glb, panorama .png, thumbnail .webp)
 *   4. Reads world semantics (scale, offset, flipY) from image.json
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { loadDotEnv, parseArgs, pathExists, readJson } from "../asset-pipeline/fal-queue.mjs";

const CONTENT_TYPES = {
  ".spz": "model/spz",
  ".glb": "model/gltf-binary",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

function contentTypeFor(filename) {
  const ext = path.extname(filename).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

/**
 * Find the most recent indexed file matching a suffix inside a directory.
 * e.g. findLatestFile(dir, "full_res.spz") matches "0-world-full_res.spz"
 */
async function findLatestFile(dir, suffixPattern) {
  const { readdir } = await import("node:fs/promises");
  if (!(await pathExists(dir))) return null;

  const entries = await readdir(dir);
  const matches = entries
    .filter((e) => e.includes(suffixPattern))
    .sort()
    .reverse();

  return matches.length > 0 ? path.join(dir, matches[0]) : null;
}

async function buildFormData(files) {
  // Build a multipart/form-data payload using Node's undici FormData (Node 18+)
  const formData = new FormData();

  for (const [field, filePath] of Object.entries(files)) {
    if (!filePath) continue;
    const buf = await readFile(filePath);
    const ct = contentTypeFor(filePath);
    formData.append(field, new Blob([buf], { type: ct }), path.basename(filePath));
    console.log(`  ${field}: ${path.basename(filePath)} (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);
  }

  return formData;
}

async function main() {
  await loadDotEnv();

  const args = parseArgs();
  const worldSlug = args.world;
  const listingId = args["listing-id"];
  const behagerUrl = (args["behager-url"] ?? process.env.BEHAGER_URL ?? "").replace(/\/$/, "");
  const apiKey = args["behager-api-key"] ?? process.env.BEHAGER_API_KEY ?? "";

  if (!worldSlug) {
    console.error("Error: --world <slug> is required");
    process.exit(1);
  }
  if (!listingId) {
    console.error("Error: --listing-id <uuid> is required");
    process.exit(1);
  }
  if (!behagerUrl) {
    console.error("Error: --behager-url or BEHAGER_URL env is required");
    process.exit(1);
  }
  if (!apiKey) {
    console.error("Error: --behager-api-key or BEHAGER_API_KEY env is required");
    process.exit(1);
  }

  const worldDir = path.join("worlds", worldSlug);
  const outputWorldDir = path.join(worldDir, "output", "world");
  const imageJsonPath = path.join(worldDir, "image.json");

  if (!(await pathExists(worldDir))) {
    console.error(`Error: worlds/${worldSlug} does not exist`);
    process.exit(1);
  }

  // Read semantics from image.json if present
  let semantics = {};
  if (await pathExists(imageJsonPath)) {
    const imageJson = await readJson(imageJsonPath);
    const s = imageJson?.world?.assets?.splats?.semantics_metadata;
    if (s) semantics = s;
  }

  const metricScaleFactor = semantics.metric_scale_factor ?? 1;
  const groundPlaneOffset = semantics.ground_plane_offset ?? 0;
  const flipY = semantics.flip_y !== false;

  console.log(`\nExporting world "${worldSlug}" → listing ${listingId}`);
  console.log(`  Target: ${behagerUrl}`);
  console.log(`  Scale factor: ${metricScaleFactor}  Ground offset: ${groundPlaneOffset}  FlipY: ${flipY}`);

  // Discover asset files
  const splatPath = await findLatestFile(outputWorldDir, "full_res.spz")
    ?? await findLatestFile(outputWorldDir, ".spz");
  const colliderPath = await findLatestFile(outputWorldDir, ".glb");
  const panoPath = await findLatestFile(outputWorldDir, "-pano.png")
    ?? await findLatestFile(outputWorldDir, ".png");
  const thumbnailPath = await findLatestFile(outputWorldDir, "-thumbnail.webp")
    ?? await findLatestFile(outputWorldDir, ".webp");

  if (!splatPath && !colliderPath) {
    console.error(`Error: No generated assets found in ${outputWorldDir}`);
    console.error("Run image-blast-world first to generate the 3D environment.");
    process.exit(1);
  }

  const headers = {
    "Content-Type": "application/json",
    Cookie: `better-auth.session_token=${apiKey}`,
  };

  // Step 1: register a pending record
  console.log("\n1. Registering 3D asset record…");
  const registerRes = await fetch(`${behagerUrl}/api/admin/listings/${listingId}/3d`, {
    method: "POST",
    headers,
    body: JSON.stringify({ worldSlug, metricScaleFactor, groundPlaneOffset, flipY }),
  });

  if (!registerRes.ok) {
    const text = await registerRes.text();
    console.error(`Error registering record (${registerRes.status}): ${text}`);
    process.exit(1);
  }
  console.log("  ✓ Record created");

  // Step 2: upload asset files
  console.log("\n2. Uploading asset files…");
  const files = {
    splat: splatPath,
    collider: colliderPath,
    pano: panoPath,
    thumbnail: thumbnailPath,
  };

  const body = await buildFormData(files);
  const uploadRes = await fetch(`${behagerUrl}/api/admin/listings/${listingId}/3d`, {
    method: "PATCH",
    headers: {
      Cookie: `better-auth.session_token=${apiKey}`,
      // Do NOT set Content-Type; fetch sets it with the correct boundary
    },
    body,
  });

  if (!uploadRes.ok) {
    const text = await uploadRes.text();
    console.error(`Error uploading assets (${uploadRes.status}): ${text}`);
    process.exit(1);
  }

  const result = await uploadRes.json();
  console.log("  ✓ Upload complete");
  console.log("\n3D assets registered successfully:");
  console.log(JSON.stringify(result.assets3d, null, 2));
  console.log(`\nView at: ${behagerUrl}/admin/listings/${listingId}/preview`);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
