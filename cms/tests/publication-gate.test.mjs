import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { applyChange, loadSnapshot, snapshotFiles } from "../lib/catalog.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const verifier = join(root, "cms", "verify-publication.mjs");

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function writeSnapshot(directory, snapshot) {
  for (const [path, content] of snapshotFiles(snapshot)) {
    const destination = join(directory, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, content);
  }
}

test("producción publica avances de trimestres en preparación sin cambiar el trimestre vigente", async () => {
  const directory = await mkdtemp(join(tmpdir(), "escuela-publication-gate-"));
  try {
    const baseSnapshot = loadSnapshot(root);
    await writeSnapshot(directory, baseSnapshot);
    git(directory, "init", "--initial-branch=main");
    git(directory, "config", "user.name", "CMS test");
    git(directory, "config", "user.email", "cms-test@example.invalid");
    git(directory, "add", ".");
    git(directory, "commit", "-m", "base");
    const base = git(directory, "rev-parse", "HEAD");

    let candidateSnapshot = applyChange(baseSnapshot, "year.create", { year: 2027 });
    candidateSnapshot = applyChange(candidateSnapshot, "quarter.create", {
      year: 2027, quarterNumber: 1, startDate: "2027-01-02", title: "Trimestre parcial en preparación",
    });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jK8kAAAAASUVORK5CYII=", "base64");
    const imageAsset = { name: "portada.png", kind: "image", sizeBytes: png.length,
      sha256: "sha256:" + createHash("sha256").update(png).digest("hex") };
    candidateSnapshot = applyChange(candidateSnapshot, "quarter.update", { quarterId: "2027-q1",
      description: "Introducción parcial", coverImageAsset: imageAsset });
    const path = join(directory, "public", candidateSnapshot.quarters["2027-q1"].coverImage);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, png);
    await writeSnapshot(directory, candidateSnapshot);
    git(directory, "add", ".");
    git(directory, "commit", "-m", "cms draft");
    const candidate = git(directory, "rev-parse", "HEAD");

    const production = spawnSync(process.execPath, [verifier, base, candidate], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: "medina-raul/escuela-sabatica" },
    });
    assert.equal(production.status, 0, production.stderr);

    // A corrupt asset hash must still be rejected.
    await writeFile(path, "No es una imagen PNG");
    git(directory, "add", ".");
    git(directory, "commit", "--amend", "--no-edit");
    const invalid = spawnSync(process.execPath, [verifier, base, git(directory, "rev-parse", "HEAD")], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: "medina-raul/escuela-sabatica" },
    });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /huella distinta/);

    // Restore valid PNG and verify a draft quarter can never be set as active homepage quarter.
    await writeFile(path, png);
    const activeDraftSnapshot = structuredClone(candidateSnapshot);
    activeDraftSnapshot.registry.activeCatalog = "src/data/quarters/2027-q1.json";
    await writeSnapshot(directory, activeDraftSnapshot);
    git(directory, "add", ".");
    git(directory, "commit", "--amend", "--no-edit");
    const activeDraft = spawnSync(process.execPath, [verifier, base, git(directory, "rev-parse", "HEAD")], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: "medina-raul/escuela-sabatica" },
    });
    assert.notEqual(activeDraft.status, 0);
    assert.match(activeDraft.stderr, /trimestre activo publicado/i);

    // Promoting an incomplete draft quarter to published in production must still be rejected.
    const publishedIncompleteSnapshot = structuredClone(candidateSnapshot);
    publishedIncompleteSnapshot.registry.quarters.find(entry => entry.id === "2027-q1").status = "published";
    await writeSnapshot(directory, publishedIncompleteSnapshot);
    git(directory, "add", ".");
    git(directory, "commit", "--amend", "--no-edit");
    const publishedIncomplete = spawnSync(process.execPath, [verifier, base, git(directory, "rev-parse", "HEAD")], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: "medina-raul/escuela-sabatica" },
    });
    assert.notEqual(publishedIncomplete.status, 0);
    assert.match(publishedIncomplete.stderr, /falta contenido/i);

    // Downgrading an existing published/archived quarter to draft must be rejected.
    const downgradedSnapshot = structuredClone(candidateSnapshot);
    downgradedSnapshot.registry.quarters.find(entry => entry.id === "2026-q3").status = "draft";
    await writeSnapshot(directory, downgradedSnapshot);
    git(directory, "add", ".");
    git(directory, "commit", "--amend", "--no-edit");
    const downgraded = spawnSync(process.execPath, [verifier, base, git(directory, "rev-parse", "HEAD")], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: "medina-raul/escuela-sabatica" },
    });
    assert.notEqual(downgraded.status, 0);

    assert.equal(candidateSnapshot.registry.activeCatalog, baseSnapshot.registry.activeCatalog);
    assert.equal(candidateSnapshot.registry.quarters.find(entry => entry.id === "2027-q1").status, "draft");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
