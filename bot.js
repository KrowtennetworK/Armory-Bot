/*************************************************
 * KNetArmory Bot (AzerothCore)
 * ------------------------------------------------
 * Commands:
 *   !bots gear <BOTNAME>
 *   !bots list <CHARACTERNAME>
 *   !bots list all
 *   !bots rank <CHARACTERNAME>
 *   !bots rank all
 *   !char <NAME>
 *   !char rank all
 *   !commands
 *
 * NEW (Admin only):
 *   !logs   (Admin only in guild; DM allowed ONLY for Discord ID 412681103024062494)
 *
 * Works in:
 * - DMs always (EXCEPT !logs which is restricted)
 * - Guild only in channel: ALLOWED_CHANNEL_ID
 *************************************************/

const { Client, GatewayIntentBits, Partials, EmbedBuilder, PermissionsBitField } = require("discord.js");
const mysql = require("mysql2/promise");
const NodeCache = require("node-cache");
const https = require("https");
const fs = require("fs");
const path = require("path");

/* ================= CONFIG ================= */

// SECURITY NOTE (optional): you can set DISCORD_TOKEN as an env var instead.
// This keeps backwards compatibility with your current hardcoded token.
const DISCORD_TOKEN = process.env.DISCORD_TOKEN || "DISCORD_BOT_TOKEN";

const ALLOWED_CHANNEL_ID = "ALLOWED_DISCORD_CHANNEL_ID#";

// Who can DM the bot `!logs`
const LOGS_DM_ALLOWED_USER_ID = "DISCORD_USER_ID#";

// JSON usage log filename (created automatically if missing)
const USAGE_LOG_FILE = path.join(__dirname, "usage_log.json");

const DB_CONFIG = {
  host: "127.0.0.1",
  user: "acore",
  password: "acore",
  waitForConnections: true,
  connectionLimit: 10,
};

const WOWHEAD_ITEM_BASE = "https://www.wowhead.com/wotlk/item=";

// Character rank ignores (Ahbot)
const IGNORE_ACCOUNT_ID_FOR_RANKING = 2;
const IGNORE_GUID_FOR_RANKING = 3;

// Only count items with real iLvl
const MIN_ITEMLEVEL = 1;

// Avoid giant embeds
const LIST_ALL_BOTS_CAP = 50;


/* ================= RAID PROGRESSION (NEW) ================= */
// NOTE: These are *achievement IDs* from the WotLK achievement system.
// For AzerothCore 3.3.5a, character achievements are stored in `acore_characters`.`character_achievement`.
// IDs pre-filled here come from the WoWWiki achievement ID list (Vanilla/TBC + some Wrath). 
// If your server has custom achievements, you can replace/add IDs below.

const RAID_PROGRESSION = [
  {
    expansion: "Vanilla",
    raids: [
      { name: "Onyxia's Lair", achievementIds: [684] },
      { name: "Molten Core", achievementIds: [686] },
      { name: "Blackwing Lair", achievementIds: [685] },
      { name: "Zul'Gurub", achievementIds: [688] },
      { name: "Ruins of Ahn'Qiraj", achievementIds: [689] },
      { name: "Temple of Ahn'Qiraj", achievementIds: [687] },
    ],
  },
  {
    expansion: "The Burning Crusade",
    raids: [
      { name: "Karazhan", achievementIds: [690] },
      { name: "Zul'Aman", achievementIds: [691] },
      { name: "Gruul's Lair", achievementIds: [692] },
      { name: "Magtheridon's Lair", achievementIds: [693] },
      { name: "Serpentshrine Cavern", achievementIds: [694] },
      { name: "The Battle for Mount Hyjal", achievementIds: [695] },
      { name: "Tempest Keep", achievementIds: [696] },
      { name: "The Black Temple", achievementIds: [697] },
      { name: "Sunwell Plateau", achievementIds: [698] },
    ],
  },
  {
    expansion: "Wrath of the Lich King",
    raids: [
      // We use common “raid completed” achievements where available
      { name: "Naxxramas", achievementIds: [576, 577] }, // 10/25
      { name: "The Eye of Eternity", achievementIds: [622, 623] }, // 10/25 (Malygos)
      { name: "The Obsidian Sanctum", achievementIds: [2051, 2054] }, // 10/25 (Twilight Zone)
      { name: "Ulduar", achievementIds: [2886, 2887] }, // 10/25 (Siege of Ulduar)
      { name: "Trial of the Crusader", achievementIds: [3916, 3812] }, // 25 normal / 25 heroic
      { name: "Icecrown Citadel", achievementIds: [4532, 4608] }, // 10 / 25
      // Optional: add your server’s Ruby Sanctum / Vault completion achievement IDs here
      // { name: "The Ruby Sanctum", achievementIds: [????] },
      // { name: "Vault of Archavon", achievementIds: [????] },
    ],
  },
];

function allRaidAchievementIds() {
  const ids = new Set();
  for (const exp of RAID_PROGRESSION) {
    for (const r of exp.raids) {
      for (const id of (r.achievementIds || [])) ids.add(Number(id));
    }
  }
  return Array.from(ids).filter((n) => Number.isFinite(n) && n > 0);
}

/* ================= CACHES ================= */

const itemEntryCache = new NodeCache({ stdTTL: 3600 });
const guidToEntryCache = new NodeCache({ stdTTL: 3600 });
const iconCache = new NodeCache({ stdTTL: 86400 });

/* ================= DB POOL ================= */

const db = mysql.createPool(DB_CONFIG);

/* ================= USAGE LOGGING ================= */

// Structure:
// {
//   "meta": { "version": 1, "updatedAt": "..." },
//   "users": {
//      "123...": {
//         "total": 12,
//         "commands": { "!char": 3, "!bots gear": 6, ... },
//         "lastSeenAt": "..."
//      }
//   }
// }
let usageLog = { meta: { version: 1, updatedAt: new Date().toISOString() }, users: {} };

function loadUsageLogFromDisk() {
  try {
    if (!fs.existsSync(USAGE_LOG_FILE)) {
      // create fresh file
      fs.writeFileSync(USAGE_LOG_FILE, JSON.stringify(usageLog, null, 2), "utf8");
      return;
    }
    const raw = fs.readFileSync(USAGE_LOG_FILE, "utf8");
    const parsed = JSON.parse(raw);

    // basic shape validation / migration safety
    if (parsed && typeof parsed === "object") {
      if (!parsed.meta) parsed.meta = { version: 1, updatedAt: new Date().toISOString() };
      if (!parsed.users) parsed.users = {};
      usageLog = parsed;
    }
  } catch (e) {
    console.error("⚠️ Failed to load usage_log.json, starting fresh:", e);
    usageLog = { meta: { version: 1, updatedAt: new Date().toISOString() }, users: {} };
  }
}

let saveTimer = null;
function scheduleUsageLogSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    try {
      usageLog.meta.updatedAt = new Date().toISOString();
      fs.writeFileSync(USAGE_LOG_FILE, JSON.stringify(usageLog, null, 2), "utf8");
    } catch (e) {
      console.error("⚠️ Failed to save usage_log.json:", e);
    } finally {
      saveTimer = null;
    }
  }, 750); // debounce to avoid constant disk writes
}

function bumpUsage(userId, commandKey) {
  if (!userId || !commandKey) return;

  if (!usageLog.users[userId]) {
    usageLog.users[userId] = { total: 0, commands: {}, lastSeenAt: new Date().toISOString() };
  }

  const u = usageLog.users[userId];
  u.total = (Number(u.total) || 0) + 1;
  u.commands[commandKey] = (Number(u.commands[commandKey]) || 0) + 1;
  u.lastSeenAt = new Date().toISOString();

  scheduleUsageLogSave();
}

// Normalize command keys so you get clean per-command breakdowns
function getCommandKey(parts) {
  const cmd = (parts[0] || "").toLowerCase();

  if (cmd === "!commands") return "!commands";
  if (cmd === "!help") return "!help";
  if (cmd === "!logs") return "!logs";

  if (cmd === "!char") {
    const sub = (parts[1] || "").toLowerCase();
    if (sub === "rank" && (parts[2] || "").toLowerCase() === "all") return "!char rank all";
    return "!char";
  }

  if (cmd === "!bots") {
    const sub = (parts[1] || "").toLowerCase();
    if (sub === "gear") return "!bots gear";
    if (sub === "list") {
      const rest = (parts.slice(2).join(" ") || "").trim().toLowerCase();
      if (rest === "all") return "!bots list all";
      return "!bots list";
    }
    if (sub === "rank") {
      const rest = (parts.slice(2).join(" ") || "").trim().toLowerCase();
      if (rest === "all") return "!bots rank all";
      return "!bots rank";
    }
    return "!bots";
  }

  return cmd || "unknown";
}

function isGuildAdmin(m) {
  try {
    if (!m.guild) return false;
    if (!m.member) return false;
    return m.member.permissions?.has(PermissionsBitField.Flags.Administrator);
  } catch {
    return false;
  }
}

function canRunLogsCommand(m) {
  // In DMs: ONLY allowed user ID can run !logs
  if (!m.guild) {
    return m.author?.id === LOGS_DM_ALLOWED_USER_ID;
  }

  // In guild: Admin only (still respects allowed channel via allowedContext)
  return isGuildAdmin(m);
}

function buildLogsEmbeds() {
  const usersObj = usageLog.users || {};
  const rows = Object.entries(usersObj)
    .map(([userId, info]) => ({
      userId,
      total: Number(info?.total) || 0,
      commands: info?.commands || {},
    }))
    .filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total);

  if (!rows.length) {
    const empty = new EmbedBuilder()
      .setTitle("KNetArmory Usage Logs")
      .setColor(0x5865f2)
      .setDescription("No command usage has been recorded yet.")
      .setFooter({ text: "KNetArmory • Usage Logs" });
    return [empty];
  }

  // Discord embed description limit is 4096 chars. We'll chunk into multiple embeds.
  const embeds = [];
  let chunkLines = [];
  let chunkLen = 0;

  // Show top 25 users by default to keep it readable
  const maxUsers = 25;
  const shown = rows.slice(0, maxUsers);

  for (const r of shown) {
    const cmdPairs = Object.entries(r.commands)
      .map(([k, v]) => [k, Number(v) || 0])
      .filter((x) => x[1] > 0)
      .sort((a, b) => b[1] - a[1]);

    // Show top 10 commands per user
    const topCmds = cmdPairs.slice(0, 10).map(([k, v]) => `\`${k}\`=${v}`).join(" • ");

    const line = `**<@${r.userId}>** — **Total:** ${r.total}${topCmds ? `\n${topCmds}` : ""}\n`;
    if (chunkLen + line.length > 3800) {
      embeds.push(
        new EmbedBuilder()
          .setTitle("KNetArmory Usage Logs")
          .setColor(0x5865f2)
          .setDescription(chunkLines.join("\n"))
          .setFooter({ text: "KNetArmory • Usage Logs (paged)" })
      );
      chunkLines = [];
      chunkLen = 0;
    }
    chunkLines.push(line);
    chunkLen += line.length;
  }

  if (chunkLines.length) {
    embeds.push(
      new EmbedBuilder()
        .setTitle("KNetArmory Usage Logs")
        .setColor(0x5865f2)
        .setDescription(chunkLines.join("\n"))
        .setFooter({ text: "KNetArmory • Usage Logs" })
    );
  }

  // If there are more users than we showed, mention it
  if (rows.length > maxUsers) {
    embeds[embeds.length - 1].addFields([
      { name: "Note", value: `Showing top ${maxUsers} users by total commands. (${rows.length} total users recorded)` },
    ]);
  }

  return embeds;
}

async function cmdLogs(m) {
  const embeds = buildLogsEmbeds();
  // Send as a reply (works in channel and DM)
  // If multiple embeds, reply with first, then follow-ups.
  if (embeds.length === 1) return m.reply({ embeds });

  await m.reply({ embeds: [embeds[0]] });
  for (let i = 1; i < embeds.length; i++) {
    await m.channel.send({ embeds: [embeds[i]] });
  }
}

/* ================= COLORS ================= */

const QUALITY_COLORS = {
  0: 0x9d9d9d,
  1: 0xffffff,
  2: 0x1eff00,
  3: 0x0070dd,
  4: 0xa335ee,
  5: 0xff8000,
};

const CLASS_COLORS = {
  Hunter: 0x228b22,
  Mage: 0x87ceeb,
  Warlock: 0x800080,
  Warrior: 0x8b4513,
  "Death Knight": 0xb22222,
  "Dark Ranger": 0x006400,
  Priest: 0xffffff,
  Paladin: 0xff69b4,
  Shaman: 0x0000ff,
  Rogue: 0xffd700,
  Druid: 0xff7d0a,
  Unknown: 0x5865f2,
};

const CLASS_NAME = {
  1: "Warrior",
  2: "Paladin",
  3: "Hunter",
  4: "Rogue",
  5: "Priest",
  6: "Death Knight",
  7: "Shaman",
  8: "Mage",
  9: "Warlock",
  11: "Druid",
};

const RACE_NAME = {
  1: "Human",
  2: "Orc",
  3: "Dwarf",
  4: "Night Elf",
  5: "Undead",
  6: "Tauren",
  7: "Gnome",
  8: "Troll",
  10: "Blood Elf",
  11: "Draenei",
};

/* ================= STATS ================= */

const STAT_ABBR = {
  3: "Agi",
  4: "Str",
  5: "Int",
  6: "Spi",
  7: "Sta",
  12: "Def",
  13: "Dodge",
  14: "Parry",
  15: "Block",
  16: "Hit",
  17: "Crit",
  31: "Resil",
  32: "Haste",
  36: "Exp",
  37: "AP",
  38: "RAP",
  43: "SP",
  45: "MP5",
  49: "ArP",
};

/* ================= PLAYER EQUIP SLOTS ================= */

const EQUIP_SLOT_MAP = new Map([
  [0, "Head"],
  [1, "Neck"],
  [2, "Shoulder"],
  [3, "Shirt"],
  [4, "Chest"],
  [5, "Waist"],
  [6, "Legs"],
  [7, "Feet"],
  [8, "Wrist"],
  [9, "Hands"],
  [10, "Ring 1"],
  [11, "Ring 2"],
  [12, "Trinket 1"],
  [13, "Trinket 2"],
  [14, "Back"],
  [15, "Main Hand"],
  [16, "Off Hand"],
  [17, "Ranged"],
  [18, "Tabard"],
]);

/* ================= NPCBOT EQUIP COLUMNS ================= */

let NPCBOT_EQUIP_COL_NAMES = [];
let NPCBOT_EQUIP_COLUMNS_ORDERED = [];

const NPCBOT_COL_LABEL = {
  equipHead: "Head",
  equipNeck: "Neck",
  equipShoulders: "Shoulder",
  equipBody: "Shirt",
  equipChest: "Chest",
  equipWaist: "Waist",
  equipLegs: "Legs",
  equipFeet: "Feet",
  equipWrist: "Wrist",
  equipHands: "Hands",
  equipBack: "Back",
  equipFinger1: "Ring 1",
  equipFinger2: "Ring 2",
  equipTrinket1: "Trinket 1",
  equipTrinket2: "Trinket 2",
  equipMhEx: "Main Hand",
  equipOhEx: "Off Hand",
  equipRhEx: "Ranged",
};

const NPCBOT_ORDER = [
  "equipHead",
  "equipNeck",
  "equipShoulders",
  "equipBody",
  "equipChest",
  "equipBack",
  "equipWrist",
  "equipHands",
  "equipWaist",
  "equipLegs",
  "equipFeet",
  "equipFinger1",
  "equipFinger2",
  "equipTrinket1",
  "equipTrinket2",
  "equipMhEx",
  "equipOhEx",
  "equipRhEx",
];

async function loadNpcBotEquipColumns() {
  const [rows] = await db.query(`SHOW COLUMNS FROM acore_characters.characters_npcbot LIKE 'equip%';`);
  const cols = rows.map((r) => r.Field).filter(Boolean);
  NPCBOT_EQUIP_COL_NAMES = cols;

  const orderIndex = new Map(NPCBOT_ORDER.map((c, i) => [c.toLowerCase(), i]));
  const sorted = [...cols].sort((a, b) => {
    const ai = orderIndex.has(a.toLowerCase()) ? orderIndex.get(a.toLowerCase()) : 999;
    const bi = orderIndex.has(b.toLowerCase()) ? orderIndex.get(b.toLowerCase()) : 999;
    return ai - bi;
  });

  NPCBOT_EQUIP_COLUMNS_ORDERED = sorted.map((col) => ({
    col,
    label: NPCBOT_COL_LABEL[col] || col,
  }));

  console.log(`✅ NPCBot equip columns loaded: ${NPCBOT_EQUIP_COL_NAMES.join(", ")}`);
}

function npcBotEquipUnionSql() {
  return NPCBOT_EQUIP_COL_NAMES
    .map((c) => `SELECT owner, entry, ${c} AS guid FROM acore_characters.characters_npcbot`)
    .join("\nUNION ALL\n");
}

/* ================= HELPERS ================= */

function wowheadItemUrl(entry) {
  return `${WOWHEAD_ITEM_BASE}${entry}`;
}
function zamimgIconUrl(iconName) {
  return `https://wow.zamimg.com/images/wow/icons/large/${iconName}.jpg`;
}
function tokenize(content) {
  return content.trim().split(/\s+/g).filter(Boolean);
}
function formatIlvl(x) {
  const n = Number(x);
  if (!Number.isFinite(n) || n <= 0) return "N/A";
  return n.toFixed(1);
}
function medalPrefix(rank) {
  if (rank === 1) return "🥇 ";
  if (rank === 2) return "🥈 ";
  if (rank === 3) return "🥉 ";
  return "";
}
function classFromSubname(subname) {
  if (!subname) return "Unknown";
  return String(subname).replace(/\s*Bot\s*$/i, "").trim() || "Unknown";
}
function formatStatsCompact(item) {
  const parts = [];
  for (let i = 1; i <= 10; i++) {
    const t = item[`stat_type${i}`];
    const v = item[`stat_value${i}`];
    if (t && v && STAT_ABBR[t]) parts.push(`${v >= 0 ? "+" : ""}${v} ${STAT_ABBR[t]}`);
  }
  return parts.slice(0, 4).join(", ");
}
function formatMoney(copper) {
  const c = Number(copper) || 0;
  const gold = Math.floor(c / 10000);
  const silver = Math.floor((c % 10000) / 100);
  const cop = c % 100;
  const parts = [];
  if (gold) parts.push(`${gold}g`);
  if (gold || silver) parts.push(`${silver}s`);
  parts.push(`${cop}c`);
  return parts.join(" ");
}
function formatPlayed(seconds) {
  const s = Number(seconds) || 0;
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}
function rankLine(rank, kind) {
  if (!rank || !Number.isFinite(rank)) return "Server Rank: N/A";
  if (kind === "bot" && rank > 50) return "Server Rank: 50+";
  if (rank === 1) return kind === "char" ? "🥇 Server MVP (Rank#1)" : "🥇 Server MVP";
  if (rank === 2) return "🥈 Server Rank #2";
  if (rank === 3) return "🥉 Server Rank #3";
  return `Server Rank #${rank}`;
}

/* ================= WOWHEAD ICON (XML) ================= */

function httpsGetText(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve(data));
      })
      .on("error", reject);
  });
}

async function getWowheadIconName(itemEntry) {
  if (!itemEntry) return null;
  if (iconCache.has(itemEntry)) return iconCache.get(itemEntry);

  try {
    const xml = await httpsGetText(`${WOWHEAD_ITEM_BASE}${itemEntry}&xml`);
    const m = xml.match(/<icon>([^<]+)<\/icon>/i);
    const iconName = m?.[1]?.trim();
    if (iconName) {
      iconCache.set(itemEntry, iconName);
      return iconName;
    }
  } catch {}
  return null;
}

/* ================= DB HELPERS ================= */

async function getCharacterByName(charName) {
  const [rows] = await db.query(
    `SELECT guid, name, account, race, class, gender, level, totaltime, money, online
     FROM acore_characters.characters
     WHERE LOWER(name) = LOWER(?) LIMIT 1`,
    [charName]
  );
  return rows[0] || null;
}

async function getGuildNameByCharGuid(charGuid) {
  try {
    const [rows] = await db.query(
      `SELECT g.name AS guild_name
       FROM acore_characters.guild_member gm
       JOIN acore_characters.guild g ON g.guildid=gm.guildid
       WHERE gm.guid=? LIMIT 1`,
      [charGuid]
    );
    return rows[0]?.guild_name || null;
  } catch {
    return null;
  }
}

async function getBotsForOwnerGuid(ownerGuid) {
  const [rows] = await db.query(
    `SELECT ct.name AS bot_name, ct.subname AS bot_subname
     FROM acore_characters.characters_npcbot n
     JOIN acore_world.creature_template ct ON ct.entry=n.entry
     WHERE n.owner=? ORDER BY ct.name LIMIT 50`,
    [ownerGuid]
  );
  return rows;
}

async function getAllBots(limit = LIST_ALL_BOTS_CAP) {
  const [rows] = await db.query(
    `SELECT ct.name AS bot_name, ct.subname AS bot_subname, n.owner AS owner_guid, c.name AS owner_name
     FROM acore_characters.characters_npcbot n
     JOIN acore_world.creature_template ct ON ct.entry=n.entry
     LEFT JOIN acore_characters.characters c ON c.guid=n.owner
     WHERE n.owner <> 0
     ORDER BY ct.name ASC
     LIMIT ?`,
    [limit]
  );
  return rows;
}

async function getNpcBotsByName(botName) {
  const [rows] = await db.query(
    `SELECT n.*, ct.name AS bot_name
     FROM acore_characters.characters_npcbot n
     JOIN acore_world.creature_template ct ON ct.entry=n.entry
     WHERE LOWER(ct.name) = LOWER(?) LIMIT 10`,
    [botName]
  );
  return rows;
}

async function getItemEntryFromGuid(itemGuid) {
  if (!itemGuid) return null;
  if (guidToEntryCache.has(itemGuid)) return guidToEntryCache.get(itemGuid);

  const [rows] = await db.query(`SELECT itemEntry FROM acore_characters.item_instance WHERE guid=? LIMIT 1`, [itemGuid]);
  const entry = rows[0]?.itemEntry || null;
  if (entry) guidToEntryCache.set(itemGuid, entry);
  return entry;
}

async function getItemTemplate(itemEntry) {
  if (!itemEntry) return null;
  if (itemEntryCache.has(itemEntry)) return itemEntryCache.get(itemEntry);

  const [rows] = await db.query(
    `SELECT entry,name,Quality,ItemLevel,
     stat_type1,stat_value1, stat_type2,stat_value2, stat_type3,stat_value3, stat_type4,stat_value4,
     stat_type5,stat_value5, stat_type6,stat_value6, stat_type7,stat_value7, stat_type8,stat_value8,
     stat_type9,stat_value9, stat_type10,stat_value10
     FROM acore_world.item_template WHERE entry=? LIMIT 1`,
    [itemEntry]
  );

  const row = rows[0] || null;
  if (row) itemEntryCache.set(itemEntry, row);
  return row;
}

async function getCharacterEquippedItemGuids(charGuid) {
  const [rows] = await db.query(
    `SELECT slot, item
     FROM acore_characters.character_inventory
     WHERE guid=? AND bag=0 AND slot BETWEEN 0 AND 18
     ORDER BY slot ASC`,
    [charGuid]
  );

  const out = [];
  for (const r of rows) {
    const slotLabel = EQUIP_SLOT_MAP.get(Number(r.slot));
    const itemGuid = Number(r.item) || 0;
    if (!slotLabel || !itemGuid) continue;
    out.push({ slotLabel, itemGuid });
  }
  return out;
}

/* ================= iLVL / RANKING ================= */

async function getCharAvgIlvl(charGuid) {
  const [rows] = await db.query(
    `SELECT AVG(it.ItemLevel) AS avgIlvl
     FROM acore_characters.character_inventory ci
     JOIN acore_characters.item_instance ii ON ii.guid=ci.item
     JOIN acore_world.item_template it ON it.entry=ii.itemEntry
     WHERE ci.guid=? AND ci.bag=0 AND ci.slot BETWEEN 0 AND 18
       AND it.ItemLevel >= ?`,
    [charGuid, MIN_ITEMLEVEL]
  );
  return Number(rows[0]?.avgIlvl) || null;
}

async function getCharRankByAvg(targetAvg) {
  if (!targetAvg) return null;
  const [rows] = await db.query(
    `SELECT 1 + COUNT(*) AS rnk
     FROM (
       SELECT c.guid, AVG(it.ItemLevel) AS avgIlvl
       FROM acore_characters.characters c
       JOIN acore_characters.character_inventory ci
         ON ci.guid=c.guid AND ci.bag=0 AND ci.slot BETWEEN 0 AND 18
       JOIN acore_characters.item_instance ii ON ii.guid=ci.item
       JOIN acore_world.item_template it ON it.entry=ii.itemEntry
       WHERE c.account <> ? AND c.guid <> ?
         AND it.ItemLevel >= ?
       GROUP BY c.guid
     ) x
     WHERE x.avgIlvl > ?`,
    [IGNORE_ACCOUNT_ID_FOR_RANKING, IGNORE_GUID_FOR_RANKING, MIN_ITEMLEVEL, targetAvg]
  );
  return Number(rows[0]?.rnk) || null;
}

async function getNpcBotRankByAvg(targetAvg) {
  if (!targetAvg) return null;
  const unionSql = npcBotEquipUnionSql();
  const [rows] = await db.query(
    `SELECT 1 + COUNT(*) AS rnk
     FROM (
       SELECT e.owner, e.entry, AVG(it.ItemLevel) AS avgIlvl
       FROM (
         ${unionSql}
       ) e
       JOIN acore_characters.item_instance ii ON ii.guid=e.guid
       JOIN acore_world.item_template it ON it.entry=ii.itemEntry
       WHERE e.guid <> 0
         AND e.owner <> 0
         AND it.ItemLevel >= ?
       GROUP BY e.owner, e.entry
     ) x
     WHERE x.avgIlvl > ?`,
    [MIN_ITEMLEVEL, targetAvg]
  );
  return Number(rows[0]?.rnk) || null;
}

/* ================= LEADERBOARDS ================= */

async function getTopCharactersByAvgIlvl(limit = 10) {
  const [rows] = await db.query(
    `SELECT c.name, c.class, AVG(it.ItemLevel) AS avgIlvl
     FROM acore_characters.characters c
     JOIN acore_characters.character_inventory ci
       ON ci.guid=c.guid AND ci.bag=0 AND ci.slot BETWEEN 0 AND 18
     JOIN acore_characters.item_instance ii ON ii.guid=ci.item
     JOIN acore_world.item_template it ON it.entry=ii.itemEntry
     WHERE c.account <> ? AND c.guid <> ?
       AND it.ItemLevel >= ?
     GROUP BY c.guid, c.name, c.class
     ORDER BY avgIlvl DESC
     LIMIT ?`,
    [IGNORE_ACCOUNT_ID_FOR_RANKING, IGNORE_GUID_FOR_RANKING, MIN_ITEMLEVEL, limit]
  );
  return rows;
}

async function getTopNpcBotsByAvgIlvl(limit = 10) {
  const unionSql = npcBotEquipUnionSql();
  const [rows] = await db.query(
    `SELECT
       ct.name AS bot_name,
       ct.subname AS bot_subname,
       x.owner AS owner_guid,
       c.name AS owner_name,
       x.avgIlvl
     FROM (
       SELECT e.owner, e.entry, AVG(it.ItemLevel) AS avgIlvl
       FROM (
         ${unionSql}
       ) e
       JOIN acore_characters.item_instance ii ON ii.guid=e.guid
       JOIN acore_world.item_template it ON it.entry=ii.itemEntry
       WHERE e.guid <> 0
         AND e.owner <> 0
         AND it.ItemLevel >= ?
       GROUP BY e.owner, e.entry
     ) x
     JOIN acore_world.creature_template ct ON ct.entry=x.entry
     LEFT JOIN acore_characters.characters c ON c.guid=x.owner
     ORDER BY x.avgIlvl DESC
     LIMIT ?`,
    [MIN_ITEMLEVEL, limit]
  );
  return rows;
}

async function getNpcBotsForOwnerRank(ownerGuid, limit = 10) {
  const unionSql = npcBotEquipUnionSql();
  const [rows] = await db.query(
    `SELECT
       ct.name AS bot_name,
       ct.subname AS bot_subname,
       x.owner AS owner_guid,
       c.name AS owner_name,
       x.avgIlvl
     FROM (
       SELECT e.owner, e.entry, AVG(it.ItemLevel) AS avgIlvl
       FROM (
         ${unionSql}
       ) e
       JOIN acore_characters.item_instance ii ON ii.guid=e.guid
       JOIN acore_world.item_template it ON it.entry=ii.itemEntry
       WHERE e.guid <> 0
         AND e.owner = ?
         AND it.ItemLevel >= ?
       GROUP BY e.owner, e.entry
     ) x
     JOIN acore_world.creature_template ct ON ct.entry=x.entry
     LEFT JOIN acore_characters.characters c ON c.guid=x.owner
     ORDER BY x.avgIlvl DESC
     LIMIT ?`,
    [ownerGuid, MIN_ITEMLEVEL, limit]
  );
  return rows;
}

/* ================= DISCORD CLIENT ================= */

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

client.once("ready", async () => {
  console.log(`✅ Logged in as ${client.user.tag}`);

  // Load usage log first so it's ready immediately
  loadUsageLogFromDisk();
  console.log(`✅ Usage log loaded: ${USAGE_LOG_FILE}`);

  await loadNpcBotEquipColumns();
});

/* ================= CONTEXT FILTER ================= */

function allowedContext(message) {
  if (!message.guild) return true; // DMs always allowed (we restrict !logs separately)
  return message.channelId === ALLOWED_CHANNEL_ID;
}

/* ================= EMBEDS ================= */

function buildCommandsEmbed() {
  return new EmbedBuilder()
    .setTitle("KNetArmory Commands")
    .setColor(0x5865f2)
    .setDescription(
      [
        "**NPCBots**",
        "`!bots gear <BOTNAME>` — Show a specific NPCBot's equipped items.",
        "`!bots list <CHARACTERNAME>` — List NPCBots assigned to a specific character.",
        "`!bots list all` — List all Hired NPCBots on the server.",
        "`!bots rank <CHARACTERNAME>` — Rank only that character’s NPCBots by iLvl.",
        "`!bots rank all` — Global NPCBot leaderboard by iLvl.",
        "",
        "**Characters**",
        "`!char <NAME>` — Player's armory (gear + stats).",
        "`!char rank all` — Global player leaderboard by iLvl.",
        "",
        "**Raid Progression**",
        "`!raid prog <PLAYERNAME>` — Raid progression for a character (Vanilla/TBC/WotLK).",
        "`!raid prog <GUILDNAME>` — Raid progression for a guild (any member completion).",
        "",
        "**Help**",
        "`!commands` — Show list of commands for this bot.",
        "",
        "**Admin**",
        "`!logs` — Command usage logs (Admin only).",
        "",
        "_Works in DM, or in the allowed server channel._",
      ].join("\n")
    )
    .setFooter({ text: "KNetArmory • Live Server Data" });
}

/* ================= COMMAND IMPLEMENTATIONS ================= */


async function cmdRaidProg(m, targetName) {
  if (!targetName) return m.reply("Usage: `!raid prog <PLAYERNAME|GUILDNAME>`");

  // Decide whether target is a character or a guild:
  // 1) If a character with that exact name exists -> treat as character.
  // 2) Else if a guild with that exact name exists -> treat as guild.
  // (This avoids needing separate commands.)
  const charGuid = await getCharacterGuidByNameExact(targetName);
  let mode = null;
  let displayName = targetName;

  if (Number.isFinite(charGuid)) {
    mode = "character";
  } else {
    const guildId = await getGuildIdByNameExact(targetName);
    if (guildId) mode = "guild";
  }

  if (!mode) {
    return m.reply("❌ I couldn't find a character or guild with that exact name. (Names are case-sensitive on many cores.)");
  }

  const allIds = allRaidAchievementIds();
  if (!allIds.length) return m.reply("Raid progression IDs are not configured.");

  let achieved = new Set();

  if (mode === "character") {
    achieved = await getAchievementsForCharacter(charGuid, allIds);
    const charName = await getCharacterNameByGuid(charGuid);
    if (charName) displayName = charName;
  } else {
    const guildId = await getGuildIdByNameExact(targetName);
    achieved = await getAchievementsForGuild(guildId, allIds);
    const guildName = await getGuildNameById(guildId);
    if (guildName) displayName = guildName;
  }

  const embed = new EmbedBuilder()
    .setTitle(`Raid Progression — ${displayName}`)
    .setColor(0x5865f2)
    .setFooter({ text: "KNetArmory • Raid Progression" });

  for (const exp of RAID_PROGRESSION) {
    const lines = [];
    for (const raid of exp.raids) {
      const ids = (raid.achievementIds || []).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0);
      const complete = ids.length > 0 && ids.some((id) => achieved.has(id));
      lines.push(`${complete ? "✅" : "❌"} ${raid.name} — **${complete ? "Complete" : "Incomplete"}**`);
    }

    embed.addFields({
      name: exp.expansion,
      value: lines.length ? lines.join("\n") : "_No raids configured_",
      inline: false,
    });
  }

  return m.reply({ embeds: [embed] });
}

async function getCharacterGuidByNameExact(name) {
  const n = (name || "").trim();
  if (!n) return null;

  const [rows] = await db.query(
  "SELECT guid FROM acore_characters.characters WHERE name COLLATE utf8mb4_general_ci = ? COLLATE utf8mb4_general_ci LIMIT 1",
  [n]
);
  return rows?.[0]?.guid ? Number(rows[0].guid) : null;
}

async function getCharacterNameByGuid(guid) {
  const g = Number(guid) || 0;
  if (!g) return null;
  const [rows] = await db.query(
    "SELECT name FROM acore_characters.characters WHERE guid = ? LIMIT 1",
    [g]
  );
  return rows?.[0]?.name || null;
}

async function getGuildIdByNameExact(name) {
  const n = (name || "").trim();
  if (!n) return null;
  const [rows] = await db.query(
    "SELECT guildid FROM acore_characters.guild WHERE name = ? LIMIT 1",
    [n]
  );
  return rows?.[0]?.guildid ? Number(rows[0].guildid) : null;
}

async function getGuildNameById(guildId) {
  const id = Number(guildId) || 0;
  if (!id) return null;
  const [rows] = await db.query(
    "SELECT name FROM acore_characters.guild WHERE guildid = ? LIMIT 1",
    [id]
  );
  return rows?.[0]?.name || null;
}

async function getAchievementsForCharacter(guid, achievementIds) {
  const g = Number(guid) || 0;
  if (!g) return new Set();

  const ids = (achievementIds || []).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) return new Set();

  const [rows] = await db.query(
    `SELECT achievement FROM acore_characters.character_achievement WHERE guid = ? AND achievement IN (${ids.map(() => "?").join(",")})`,
    [g, ...ids]
  );

  const set = new Set();
  for (const r of rows || []) set.add(Number(r.achievement));
  return set;
}

async function getAchievementsForGuild(guildId, achievementIds) {
  const gid = Number(guildId) || 0;
  if (!gid) return new Set();

  const ids = (achievementIds || []).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) return new Set();

  // Any member having the achievement counts as "guild has completed" for progression purposes.
  const [rows] = await db.query(
    `SELECT DISTINCT ca.achievement
       FROM acore_characters.guild_member gm
       JOIN acore_characters.character_achievement ca ON ca.guid = gm.guid
      WHERE gm.guildid = ?
        AND ca.achievement IN (${ids.map(() => "?").join(",")})`,
    [gid, ...ids]
  );

  const set = new Set();
  for (const r of rows || []) set.add(Number(r.achievement));
  return set;
}

async function cmdBotsGear(m, botName) {
  if (!botName) return m.reply("Usage: `!bots gear BOTNAME`");

  const bots = await getNpcBotsByName(botName);
  if (!bots.length) return m.reply("NPCBot not found.");

  const npc = bots[0];

  let bestColor = 0x5865f2;
  let ilvlSum = 0;
  let ilvlCount = 0;

  const gearLines = [];

  // thumbnail preference: MH -> Ranged -> OH -> fallback
  let thumbMh = null;
  let thumbRh = null;
  let thumbOh = null;
  let thumbFallback = null;

  for (const { col, label } of NPCBOT_EQUIP_COLUMNS_ORDERED) {
    const itemGuid = Number(npc[col]) || 0;
    if (!itemGuid) continue;

    const itemEntry = await getItemEntryFromGuid(itemGuid);
    const item = await getItemTemplate(itemEntry);
    if (!item) continue;

    const stats = formatStatsCompact(item);
    gearLines.push(`**${label}:** [${item.name}](${wowheadItemUrl(item.entry)})${stats ? ` \`${stats}\`` : ""}`);

    const ilvl = Number(item.ItemLevel) || 0;
    if (ilvl >= MIN_ITEMLEVEL) {
      ilvlSum += ilvl;
      ilvlCount++;
    }

    bestColor = QUALITY_COLORS[item.Quality] ?? bestColor;

    const icon = await getWowheadIconName(item.entry);
    if (icon && !thumbFallback) thumbFallback = icon;

    const c = col.toLowerCase();
    if (icon && c === "equipmhex" && !thumbMh) thumbMh = icon;
    if (icon && c === "equiprhex" && !thumbRh) thumbRh = icon;
    if (icon && c === "equipohex" && !thumbOh) thumbOh = icon;
  }

  if (!gearLines.length) return m.reply("That NPCBot has no equipped items saved in the database.");

  const avgIlvl = ilvlCount ? ilvlSum / ilvlCount : null;
  const rank = avgIlvl ? await getNpcBotRankByAvg(avgIlvl) : null;

  const title = `${npc.bot_name}  (Avg iLvl ${formatIlvl(avgIlvl)})`;
  const description = `${rankLine(rank, "bot")}\n\n${gearLines.join("\n")}`;

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(description)
    .setColor(bestColor)
    .setFooter({ text: "NPCBot Armory • Live Server Data" });

  const finalThumb = thumbMh || thumbRh || thumbOh || thumbFallback;
  if (finalThumb) embed.setThumbnail(zamimgIconUrl(finalThumb));

  return m.reply({ embeds: [embed] });
}

async function cmdBotsList(m, arg) {
  if (!arg) return m.reply("Usage: `!bots list CHARACTERNAME` or `!bots list all`");

  if (arg.toLowerCase() === "all") {
    const bots = await getAllBots(LIST_ALL_BOTS_CAP);
    if (!bots.length) return m.reply("No NPCBots found.");

    const lines = bots.map((b) => {
      const cls = classFromSubname(b.bot_subname);
      const owner = b.owner_name ? b.owner_name : `GUID ${b.owner_guid}`;
      return `**${b.bot_name}** — _${cls}_ — Owner: **${owner}**`;
    });

    const embed = new EmbedBuilder()
      .setTitle(`NPCBots — Server List (Top ${LIST_ALL_BOTS_CAP})`)
      .setDescription(lines.join("\n"))
      .setColor(0x5865f2)
      .setFooter({ text: "NPCBot List • Live Server Data" });

    return m.reply({ embeds: [embed] });
  }

  const chr = await getCharacterByName(arg);
  if (!chr) return m.reply("Character not found.");

  const bots = await getBotsForOwnerGuid(chr.guid);
  if (!bots.length) return m.reply("No NPCBots assigned.");

  const lines = bots.map((b) => {
    const cls = classFromSubname(b.bot_subname);
    return `**${b.bot_name}** — _${cls}_`;
  });

  const firstClass = classFromSubname(bots[0].bot_subname);
  const embedColor = CLASS_COLORS[firstClass] ?? CLASS_COLORS.Unknown;

  const embed = new EmbedBuilder()
    .setTitle(`NPCBots for ${chr.name}`)
    .setDescription(lines.join("\n"))
    .setColor(embedColor)
    .setFooter({ text: "NPCBot Armory • Live Server Data" });

  return m.reply({ embeds: [embed] });
}

async function cmdBotsRank(m, arg) {
  if (!arg) return m.reply("Usage: `!bots rank all` or `!bots rank CHARACTERNAME`");

  // Global leaderboard
  if (arg.toLowerCase() === "all") {
    const top = await getTopNpcBotsByAvgIlvl(10);
    if (!top.length) return m.reply("No NPCBots found for ranking.");

    const lines = top.map((r, idx) => {
      const rank = idx + 1;
      const prefix = `${medalPrefix(rank)}#${rank}`;
      const owner = r.owner_name ? r.owner_name : `GUID ${r.owner_guid}`;
      return `${prefix} **${r.bot_name}** — iLvl ${formatIlvl(r.avgIlvl)} — Owner: **${owner}**`;
    });

    const embed = new EmbedBuilder()
      .setTitle("Top NPCBots — iLvl")
      .setDescription(lines.join("\n"))
      .setColor(0x5865f2)
      .setFooter({ text: "NPCBot Rankings • Live Server Data" });

    return m.reply({ embeds: [embed] });
  }

  // Per-character leaderboard
  const chr = await getCharacterByName(arg);
  if (!chr) return m.reply("Character not found.");

  const top = await getNpcBotsForOwnerRank(chr.guid, 10);
  if (!top.length) return m.reply("That character has no NPCBots with valid iLvl.");

  const lines = top.map((r, idx) => {
    const rank = idx + 1;
    const prefix = `${medalPrefix(rank)}#${rank}`;
    const owner = r.owner_name ? r.owner_name : chr.name;
    return `${prefix} **${r.bot_name}** — iLvl ${formatIlvl(r.avgIlvl)} — Owner: **${owner}**`;
  });

  const embed = new EmbedBuilder()
    .setTitle(`Top NPCBots for ${chr.name} — iLvl`)
    .setDescription(lines.join("\n"))
    .setColor(0x5865f2)
    .setFooter({ text: "NPCBot Rankings • Live Server Data" });

  return m.reply({ embeds: [embed] });
}

async function cmdCharArmory(m, nameArg) {
  if (!nameArg) return m.reply("Usage: `!char NAME`");

  const chr = await getCharacterByName(nameArg);
  if (!chr) return m.reply("Character not found.");

  const className = CLASS_NAME[Number(chr.class)] || "Unknown";
  const raceName = RACE_NAME[Number(chr.race)] || "Unknown";
  const status = Number(chr.online) === 1 ? "Online" : "Offline";
  const played = formatPlayed(chr.totaltime);
  const gold = formatMoney(chr.money);

  const guildName = await getGuildNameByCharGuid(chr.guid);
  const guildLine = guildName ? guildName : "No Guild";

  const avgIlvl = await getCharAvgIlvl(chr.guid);
  const rank = avgIlvl ? await getCharRankByAvg(avgIlvl) : null;

  const equipped = await getCharacterEquippedItemGuids(chr.guid);

  let bestQualityColor = CLASS_COLORS[className] ?? CLASS_COLORS.Unknown;
  let thumbIcon = null;

  const gearLines = [];
  for (const eq of equipped) {
    const itemEntry = await getItemEntryFromGuid(eq.itemGuid);
    const item = await getItemTemplate(itemEntry);
    if (!item) continue;

    const stats = formatStatsCompact(item);
    gearLines.push(`**${eq.slotLabel}:** [${item.name}](${wowheadItemUrl(item.entry)})${stats ? ` \`${stats}\`` : ""}`);

    bestQualityColor = QUALITY_COLORS[item.Quality] ?? bestQualityColor;
    if (!thumbIcon) thumbIcon = await getWowheadIconName(item.entry);
  }

  const title = `${chr.name}  (Avg iLvl ${formatIlvl(avgIlvl)})`;

  const statsBlock =
    `**Level:** ${chr.level}\n` +
    `**Race / Class:** ${raceName} ${className}\n` +
    `**Guild:** ${guildLine}\n` +
    `**Status:** ${status}\n` +
    `**Gold:** ${gold}\n` +
    `**Played:** ${played}`;

  const description =
    `${rankLine(rank, "char")}\n\n` + `${statsBlock}\n\n` + `${gearLines.length ? gearLines.join("\n") : "_No equipped items found._"}`;

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(description)
    .setColor(bestQualityColor)
    .setFooter({ text: "Player Armory • Live Server Data" });

  if (thumbIcon) embed.setThumbnail(zamimgIconUrl(thumbIcon));
  return m.reply({ embeds: [embed] });
}

async function cmdCharRankAll(m) {
  const top = await getTopCharactersByAvgIlvl(10);
  if (!top.length) return m.reply("No characters found for ranking.");

  const lines = top.map((r, idx) => {
    const rank = idx + 1;
    const prefix = `${medalPrefix(rank)}#${rank}`;
    const clsName = CLASS_NAME[Number(r.class)] || "Unknown";
    return `${prefix} **${r.name}** — iLvl ${formatIlvl(r.avgIlvl)} — _${clsName}_`;
  });

  const embed = new EmbedBuilder()
    .setTitle("Top Characters — iLvl")
    .setDescription(lines.join("\n"))
    .setColor(0x5865f2)
    .setFooter({ text: "Player Rankings • Live Server Data" });

  return m.reply({ embeds: [embed] });
}

/* ================= MESSAGE ROUTER ================= */

client.on("messageCreate", async (m) => {
  try {
    if (m.author.bot) return;

    const raw = (m.content || "").trim();
    if (!raw.startsWith("!")) return;

    // Parse first so we can apply per-command special rules (like !logs in DMs)
    const parts = tokenize(raw);
    const cmd = (parts[0] || "").toLowerCase();

    // Restrict context (same behavior as your current bot)
    // DMs always allowed, guild only allowed channel (we restrict !logs separately)
    if (!allowedContext(m)) return;

    // NEW: !logs command (Admin only, DM exception for one ID)
    if (cmd === "!logs") {
      if (!canRunLogsCommand(m)) {
        return m.reply("❌ `!logs` is restricted (Server Admin only).");
      }
      bumpUsage(m.author.id, "!logs");
      return await cmdLogs(m);
    }

    // From here down, keep your existing behavior
    const commandKey = getCommandKey(parts);
    bumpUsage(m.author.id, commandKey);

    // !commands
    if (cmd === "!commands") {
      return m.reply({ embeds: [buildCommandsEmbed()] });
    }



// !raid ...
if (cmd === "!raid") {
  const sub = (parts[1] || "").toLowerCase();
  if (sub === "prog") {
    const targetName = parts.slice(2).join(" ").trim();
    return await cmdRaidProg(m, targetName);
  }
  return m.reply("Usage: `!raid prog <PLAYERNAME|GUILDNAME>`");
}
    // !char ...
    if (cmd === "!char") {
      const sub = (parts[1] || "").toLowerCase();
      if (sub === "rank" && (parts[2] || "").toLowerCase() === "all") {
        return await cmdCharRankAll(m);
      }
      const nameArg = parts.slice(1).join(" ");
      return await cmdCharArmory(m, nameArg);
    }

    // !bots ...
    if (cmd === "!bots") {
      const sub = (parts[1] || "").toLowerCase();

      if (sub === "gear") {
        const botName = parts.slice(2).join(" ");
        return await cmdBotsGear(m, botName);
      }

      if (sub === "list") {
        const arg = parts.slice(2).join(" ");
        return await cmdBotsList(m, arg);
      }

      if (sub === "rank") {
        const arg = parts.slice(2).join(" ");
        return await cmdBotsRank(m, arg);
      }

      // helpful usage if wrong
      return m.reply("Usage: `!bots gear <BOTNAME>` | `!bots list <CHARACTERNAME|all>` | `!bots rank <CHARACTERNAME|all>`");
    }

    // Unknown command: ignore or show help
    if (cmd === "!help") {
      return m.reply({ embeds: [buildCommandsEmbed()] });
    }
  } catch (err) {
    console.error("Command error:", err);
    try {
      await m.reply("Error running that command. Check bot logs for details.");
    } catch {}
  }
});

/* ================= STARTUP ================= */

client.once("ready", () => {
  console.log("✅ Bot ready.");
});

client.login(DISCORD_TOKEN).catch((e) => {
  console.error("Login failed:", e);
});


