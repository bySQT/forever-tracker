// Monthly refresh of the icon data pack in the public release repository (ADR-017).
// Runs as a GitHub Action with the Blizzard API client in the repository secrets
// BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET; same pack format as `pnpm icons:pack` (Rust).
// Writes data/icons.json and raises the icons version in data/manifest.json.
// Usage: node tools/icons-pack.mjs [data folder]   (default: ./data)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const API = "https://eu.api.blizzard.com";
// WoW Forever has its own namespace in the Game Data API (community reports, 2026-12): its
// icons come first; Classic fills what Forever's media search does not list.
// static-classic-eu (Cataclysm/Mists Classic) is left out: it added 70 000 items Forever does not
// have (2026-12-06) and only made the pack large.
const ITEM_NAMESPACES = ["static-forever-eu", "static-classic1x-eu"];
// Items seen in the game but missing from every search: asked one by one, Forever first, then
// Retail (new Forever items such as housing decor appear to share Retail's IDs).
const SINGLE_NAMESPACES = ["static-forever-eu", "static-eu"];
const PARALLEL = 8;
const CLASS_NAMESPACES = ["static-classic1x-eu", "static-classic-eu", "static-eu"];
const PAGE_SIZE = 1000;
const CLASSES = {
  WARRIOR: 1,
  PALADIN: 2,
  HUNTER: 3,
  ROGUE: 4,
  PRIEST: 5,
  SHAMAN: 7,
  MAGE: 8,
  WARLOCK: 9,
  DRUID: 11,
};
const SKILL_LINES = [171, 164, 333, 202, 165, 197, 182, 186, 393, 185, 356, 129];

/** Icon URL from a media document: the asset with key "icon". */
export function iconAsset(media) {
  const asset = (media?.assets ?? []).find((a) => a?.key === "icon");
  return typeof asset?.value === "string" ? asset.value : undefined;
}

/** "https://…/icons/56/inv_x.jpg" -> ["https://…/icons/56/", "inv_x"] */
export function splitIconUrl(url) {
  const match = /^(https:\/\/.+\/)([^/]+)\.jpg$/.exec(url);
  return match ? [match[1], match[2]] : undefined;
}

/** The pack: items sharing the most common base are stored as short names. */
export function buildPack(version, items, classes, professions) {
  const counts = new Map();
  for (const [, url] of items) {
    const split = splitIconUrl(url);
    if (split) counts.set(split[0], (counts.get(split[0]) ?? 0) + 1);
  }
  const base = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  const itemMap = {};
  for (const [id, url] of [...items].sort((a, b) => a[0] - b[0])) {
    const split = splitIconUrl(url);
    itemMap[String(id)] = split && split[0] === base ? split[1] : url;
  }
  const sorted = (entries) =>
    Object.fromEntries([...entries].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  // Keys in the same order as the Rust tool writes them, so refreshes give small diffs.
  return {
    base,
    classes: sorted(classes),
    description:
      "Icon names of items, classes and professions from the official Blizzard Game Data API. Pictures are loaded from Blizzard's render server, not shipped.",
    items: itemMap,
    professions: sorted(professions.map(([id, url]) => [String(id), url])),
    source:
      "https://develop.battle.net/documentation/world-of-warcraft-classic/game-data-apis (namespaces static-forever-eu, static-classic1x-eu, static-eu)",
    status: "bestaetigt",
    version,
  };
}

export function today(date = new Date()) {
  return date.toISOString().slice(0, 10).replaceAll("-", ".");
}

async function token(id, secret) {
  const response = await fetch("https://oauth.battle.net/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!response.ok) throw new Error(`Blizzard login failed: HTTP ${response.status}`);
  return (await response.json()).access_token;
}

async function getJson(url, bearer) {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${bearer}` } });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Blizzard API: HTTP ${response.status} for ${url}`);
  return response.json();
}

/** The media search returns at most 1000 results per query: ask in ID ranges. */
async function searchNamespace(bearer, namespace) {
  const found = new Map();
  let start = 0;
  for (;;) {
    const url = `${API}/data/wow/search/media?namespace=${namespace}&tags=item&id=%5B${start},%5D&orderby=id&_pageSize=${PAGE_SIZE}&_page=1`;
    const doc = await getJson(url, bearer);
    const results = doc?.results ?? [];
    for (const r of results) {
      const icon = iconAsset(r?.data);
      if (Number.isInteger(r?.data?.id) && icon) found.set(r.data.id, icon);
    }
    const ids = results.map((r) => r?.data?.id).filter(Number.isInteger);
    console.log(`${namespace}: from ID ${start}: ${results.length} results`);
    if (results.length < PAGE_SIZE || ids.length === 0) break;
    start = Math.max(...ids) + 1;
  }
  return found;
}

/** Icons of all namespaces together; an earlier namespace wins (Forever before Classic). */
async function items(bearer) {
  const all = new Map();
  for (const namespace of ITEM_NAMESPACES) {
    try {
      const found = await searchNamespace(bearer, namespace);
      let added = 0;
      for (const [id, icon] of found) {
        if (!all.has(id)) {
          all.set(id, icon);
          added += 1;
        }
      }
      console.log(`${namespace}: ${found.size} icons, ${added} new`);
    } catch (err) {
      // One namespace failing (e.g. no search there) must not stop the others.
      console.log(`${namespace}: search failed – ${err.message}`);
    }
  }
  return all;
}

// Item names in the languages the app supports, from the same official API (WoW Forever's
// namespace): the game often has no name at hand for items no character has seen.
const NAME_LOCALES = { en: "en_US", de: "de_DE" };

/** { en: { id: name }, de: { id: name } } from search/item results. */
export function namesFromResults(results, into = { en: {}, de: {} }) {
  for (const r of results ?? []) {
    const id = r?.data?.id;
    const name = r?.data?.name;
    if (!Number.isInteger(id) || typeof name !== "object" || name === null) continue;
    for (const [lang, locale] of Object.entries(NAME_LOCALES)) {
      if (typeof name[locale] === "string" && name[locale] !== "") into[lang][id] = name[locale];
    }
  }
  return into;
}

async function itemNames(bearer) {
  const names = { en: {}, de: {} };
  let start = 0;
  for (;;) {
    const url = `${API}/data/wow/search/item?namespace=static-forever-eu&id=%5B${start},%5D&orderby=id&_pageSize=${PAGE_SIZE}&_page=1`;
    const doc = await getJson(url, bearer);
    const results = doc?.results ?? [];
    namesFromResults(results, names);
    const ids = results.map((r) => r?.data?.id).filter(Number.isInteger);
    console.log(`item names: from ID ${start}: ${results.length} results`);
    if (results.length < PAGE_SIZE || ids.length === 0) break;
    start = Math.max(...ids) + 1;
  }
  return names;
}

/** IDs seen in the game (data/forever-item-ids.json) that no search listed: asked one by one. */
export async function singleIcons(ids, lookup, parallel = PARALLEL) {
  const found = new Map();
  let next = 0;
  async function worker() {
    while (next < ids.length) {
      const id = ids[next++];
      const icon = await lookup(id);
      if (icon) found.set(id, icon);
    }
  }
  await Promise.all(Array.from({ length: parallel }, worker));
  return found;
}

function seenIds(dataDir) {
  const path = join(dataDir, "forever-item-ids.json");
  if (!existsSync(path)) return [];
  const ids = JSON.parse(readFileSync(path, "utf8")).ids;
  return Array.isArray(ids) ? ids.filter(Number.isInteger) : [];
}

async function firstIcon(bearer, path, namespaces) {
  for (const namespace of namespaces) {
    const icon = iconAsset(
      await getJson(`${API}/data/wow/media/${path}?namespace=${namespace}`, bearer),
    );
    if (icon) return icon;
  }
  return undefined;
}

async function main() {
  const id = process.env.BLIZZARD_CLIENT_ID;
  const secret = process.env.BLIZZARD_CLIENT_SECRET;
  if (!id || !secret) throw new Error("BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET are not set.");
  const dataDir = resolve(process.argv[2] ?? "data");
  const bearer = await token(id, secret);
  const all = await items(bearer);
  const missing = seenIds(dataDir).filter((i) => !all.has(i));
  const single = await singleIcons(missing, (i) =>
    firstIcon(bearer, `item/${i}`, SINGLE_NAMESPACES).catch(() => undefined),
  );
  for (const [i, icon] of single) all.set(i, icon);
  console.log(
    `seen in the game without a search result: ${missing.length}, found one by one: ${single.size}`,
  );
  const itemList = [...all];
  // Never replace a good pack with an empty one (e.g. a temporary API problem).
  if (itemList.length < 1000)
    throw new Error(`Only ${itemList.length} item icons – pack not written.`);
  const classes = [];
  for (const [file, classId] of Object.entries(CLASSES)) {
    const icon = await firstIcon(bearer, `playable-class/${classId}`, CLASS_NAMESPACES);
    if (icon) classes.push([file, icon]);
  }
  const professions = [];
  for (const skillLine of SKILL_LINES) {
    const icon = await firstIcon(bearer, `profession/${skillLine}`, ["static-eu"]);
    if (icon) professions.push([skillLine, icon]);
  }
  const version = today();
  const pack = buildPack(version, itemList, classes, professions);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "icons.json"), JSON.stringify(pack, null, 2) + "\n");
  const manifestPath = join(dataDir, "manifest.json");
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
  manifest.packs = { ...manifest.packs, icons: { version } };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  console.log(
    `icons ${version}: ${itemList.length} items, ${classes.length} classes, ${professions.length} professions`,
  );
  // Item names: their own pack, so a problem there never stops the icons.
  try {
    const names = await itemNames(bearer);
    const count = Object.keys(names.en).length;
    if (count < 1000) throw new Error(`only ${count} names`);
    const namesPack = {
      description:
        "Item names in English and German from the official Blizzard Game Data API (WoW Forever namespace). The app shows them only where the game itself gave no name.",
      names,
      source:
        "https://develop.battle.net/documentation/world-of-warcraft/game-data-apis (static-forever-eu, search/item)",
      status: "bestaetigt",
      version,
    };
    writeFileSync(join(dataDir, "item-names.json"), JSON.stringify(namesPack) + "\n");
    const m = JSON.parse(readFileSync(manifestPath, "utf8"));
    m.packs = { ...m.packs, itemNames: { version } };
    writeFileSync(manifestPath, JSON.stringify(m, null, 2) + "\n");
    console.log(`item names ${version}: ${count} items (de: ${Object.keys(names.de).length})`);
  } catch (err) {
    console.log(`item names not written: ${err.message}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
