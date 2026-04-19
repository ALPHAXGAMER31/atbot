import {
    EmbedBuilder,
    ButtonBuilder,
    ButtonStyle,
    ActionRowBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    StringSelectMenuBuilder,
    PermissionFlagsBits,
    AuditLogEvent,
    Events,
} from 'discord.js';
import Database from 'better-sqlite3';
import { join, dirname } from 'path';
import { fileURLToPath }  from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ════════════════════════════════════════════════
//  ⚙️ ثوابت
// ════════════════════════════════════════════════
const DB_PATH = join(__dirname, '..', 'security.db');

const DEFAULT_LIMITS = {
    channel_create: 3,
    channel_delete: 3,
    role_create:    3,
    role_delete:    3,
    ban:            3,
    kick:           5,
    webhook_create: 2,
    role_edit:      5,
    channel_edit:   5,
    bot_add:        1,
    role_remove:    5,
    vanity_change:  1,
};

const PUNISHMENTS       = ['ban', 'kick', 'mute', 'quarantine', 'strip_roles'];
const BEAST_DIVISOR     = 2;
const RAID_THRESHOLD    = 10;
const RAID_WINDOW       = 60;       // ثانية
const MENTION_LIMIT     = 5;
const NUKE_WINDOW       = 600;      // ثانية
const BEAST_DURATION_H  = 1;
const VERIFY_EXPIRE_MIN = 5;
const AUDIT_MAX_AGE_S   = 5;
const SETTINGS_TTL      = 30;       // ثانية

const COLORS = {
    info:    0x3498db,
    success: 0x2ecc71,
    error:   0xe74c3c,
    warning: 0xf39c12,
};

// ════════════════════════════════════════════════
//  🗄️ قاعدة البيانات — better-sqlite3 (أسرع)
// ════════════════════════════════════════════════
let db;

function initDB() {
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('cache_size = 10000');
    db.pragma('temp_store = MEMORY');

    db.exec(`
        CREATE TABLE IF NOT EXISTS settings (
            guild_id              TEXT PRIMARY KEY,
            anti_nuke             INTEGER DEFAULT 1,
            beast_mode            INTEGER DEFAULT 0,
            beast_mode_until      TEXT,
            anti_raid             INTEGER DEFAULT 1,
            verification          INTEGER DEFAULT 0,
            verification_type     TEXT DEFAULT 'button',
            verify_channel        TEXT,
            verified_role         TEXT,
            unverified_role       TEXT,
            log_channel           TEXT,
            anti_mass_mention     INTEGER DEFAULT 1,
            vanity_protect        INTEGER DEFAULT 0,
            name_protect          INTEGER DEFAULT 0,
            icon_protect          INTEGER DEFAULT 0,
            role_name_protect     INTEGER DEFAULT 0,
            original_vanity       TEXT,
            original_name         TEXT,
            original_icon         TEXT,
            role_names_backup     TEXT,
            custom_limits         TEXT,
            verify_message_id     TEXT,
            nuke_punishments      TEXT DEFAULT '{}',
            raid_punishment       TEXT DEFAULT 'kick',
            raid_lock_channels    INTEGER DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS whitelist (
            guild_id TEXT,
            user_id  TEXT,
            UNIQUE(guild_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS logs (
            id        INTEGER PRIMARY KEY AUTOINCREMENT,
            guild_id  TEXT,
            action    TEXT,
            user_id   TEXT,
            target_id TEXT,
            details   TEXT,
            timestamp TEXT
        );
        CREATE TABLE IF NOT EXISTS verifications (
            guild_id TEXT,
            user_id  TEXT,
            code     TEXT,
            expires  TEXT,
            UNIQUE(guild_id, user_id)
        );
    `);
    return db;
}

// ════════════════════════════════════════════════
//  🛠️ دوال DB المساعدة
// ════════════════════════════════════════════════
function getSettingsFromDB(guildId) {
    let row = db.prepare('SELECT * FROM settings WHERE guild_id=?').get(guildId);
    if (!row) {
        db.prepare('INSERT INTO settings (guild_id) VALUES (?)').run(guildId);
        row = db.prepare('SELECT * FROM settings WHERE guild_id=?').get(guildId);
    }
    return row;
}

function updateSetting(guildId, key, value) {
    db.prepare(`UPDATE settings SET ${key}=? WHERE guild_id=?`).run(value, guildId);
}

function getLimits(s) {
    if (s.custom_limits) {
        try {
            return { ...DEFAULT_LIMITS, ...JSON.parse(s.custom_limits) };
        } catch { }
    }
    return { ...DEFAULT_LIMITS };
}

function getPunishments(s) {
    if (s.nuke_punishments) {
        try { return JSON.parse(s.nuke_punishments); } catch { }
    }
    return {};
}

function isWhitelisted(guildId, userId) {
    return !!db.prepare('SELECT 1 FROM whitelist WHERE guild_id=? AND user_id=?')
               .get(guildId, userId);
}

// ════════════════════════════════════════════════
//  🔒 Settings Cache
// ════════════════════════════════════════════════
const settingsCache = new Map(); // guildId → {data, timestamp}

function getSettings(guildId) {
    const cached = settingsCache.get(guildId);
    if (cached && (Date.now() - cached.timestamp) / 1000 < SETTINGS_TTL) {
        return cached.data;
    }
    const data = getSettingsFromDB(guildId);
    settingsCache.set(guildId, { data, timestamp: Date.now() });
    return data;
}

function invalidateCache(guildId) {
    settingsCache.delete(guildId);
}

// ════════════════════════════════════════════════
//  🔐 فحص الصلاحية
// ════════════════════════════════════════════════
function isAuthorized(member, ownerIds = []) {
    return member.id === member.guild.ownerId || ownerIds.includes(member.id);
}

// ════════════════════════════════════════════════
//  ⚖️ تطبيق العقوبات
// ════════════════════════════════════════════════
async function applyPunishment(guild, member, punishment, reason) {
    try {
        if (punishment === 'ban') {
            await guild.members.ban(member.id, { reason, deleteMessageSeconds: 0 });
        } else if (punishment === 'kick') {
            await member.kick(reason);
        } else if (punishment === 'mute') {
            const until = new Date(Date.now() + 24 * 60 * 60 * 1000);
            await member.timeout(until, reason);
        } else if (punishment === 'quarantine') {
            const toRemove = member.roles.cache.filter(r => r.id !== guild.id && !r.managed);
            if (toRemove.size) await member.roles.remove(toRemove, reason);
            for (const ch of guild.channels.cache.values()) {
                try {
                    await ch.permissionOverwrites.create(member, {
                        ViewChannel: false,
                        SendMessages: false,
                    }, { reason });
                } catch { }
            }
        } else if (punishment === 'strip_roles') {
            const toRemove = member.roles.cache.filter(r => r.id !== guild.id && !r.managed);
            if (toRemove.size) await member.roles.remove(toRemove, reason);
        }
    } catch {
        try { await member.kick(reason); } catch { }
    }
}

// ════════════════════════════════════════════════
//  📋 Audit Log Helper
// ════════════════════════════════════════════════
async function getAuditUser(guild, action) {
    try {
        const logs = await guild.fetchAuditLogs({ limit: 1, type: action });
        const entry = logs.entries.first();
        if (!entry) return null;
        const age = (Date.now() - entry.createdTimestamp) / 1000;
        if (age <= AUDIT_MAX_AGE_S) return entry.executor;
    } catch { }
    return null;
}

// ════════════════════════════════════════════════
//  📊 Dashboard Embed
// ════════════════════════════════════════════════
function buildDashboardEmbed(s) {
    const limits = getLimits(s);
    const punish = getPunishments(s);

    const nukeLines = Object.entries(limits)
        .slice(0, 5)
        .map(([a, v]) => `\`${a}\`: ${v} → **${punish[a] ?? 'ban'}**`);

    const nukeVal = s.anti_nuke
        ? `✅ مفعّل\n${nukeLines.join('\n')}`
        : '❌ معطّل';

    let beastVal = '⚪ معطّل';
    if (s.beast_mode && s.beast_mode_until) {
        const remaining = Math.floor((new Date(s.beast_mode_until) - Date.now()) / 60000);
        beastVal = `🟢 مفعّل (${remaining} دقيقة متبقية)`;
    }

    const raidLock = s.raid_lock_channels ? '🔒 قفل' : '🔓 بدون قفل';
    const raidVal  = s.anti_raid
        ? `✅ مفعّل | عقوبة: **${s.raid_punishment ?? 'kick'}** | ${raidLock}`
        : '❌ معطّل';

    const vVal = s.verification
        ? `✅ ${s.verification_type}` + (s.verify_channel ? ` | <#${s.verify_channel}>` : '')
        : '❌ معطّل';

    return new EmbedBuilder()
        .setTitle('🛡️ AT Security Dashboard')
        .setColor(COLORS.info)
        .setTimestamp()
        .setAuthor({ name: 'نظام الحماية المركزي' })
        .addFields(
            { name: '🔥 Anti-Nuke',    value: nukeVal,                                                  inline: false },
            { name: '🐉 Beast Mode',   value: beastVal,                                                 inline: true  },
            { name: '🚨 Anti-Raid',    value: raidVal,                                                  inline: true  },
            { name: '✅ Verification', value: vVal,                                                     inline: true  },
            { name: '📊 Logs',         value: s.log_channel ? `<#${s.log_channel}>` : '⚠️ غير مفعل',  inline: true  },
            { name: '💬 Anti-Mention', value: s.anti_mass_mention ? '✅ مفعّل' : '❌ معطّل',           inline: true  },
            {
                name:  '🔗 Protections',
                value: [
                    `🔗 Vanity URL: ${s.vanity_protect    ? '✅' : '❌'}`,
                    `📛 اسم السيرفر: ${s.name_protect     ? '✅' : '❌'}`,
                    `🖼️ الأيقونة: ${s.icon_protect        ? '✅' : '❌'}`,
                    `🏷️ أسماء الرتب: ${s.role_name_protect ? '✅' : '❌'}`,
                ].join('\n'),
                inline: true,
            },
        )
        .setFooter({ text: 'جميع الميزات مجانية! • للأونرز فقط' });
}

// ════════════════════════════════════════════════
//  📝 Log Action
// ════════════════════════════════════════════════
async function logAction(client, guildId, action, userId, targetId = null, details = null) {
    db.prepare(`INSERT INTO logs (guild_id,action,user_id,target_id,details,timestamp)
                VALUES (?,?,?,?,?,?)`)
      .run(guildId, action, userId, targetId, JSON.stringify(details), new Date().toISOString());

    const s  = getSettings(guildId);
    if (!s.log_channel) return;
    try {
        const guild = client.guilds.cache.get(guildId);
        const ch    = guild?.channels.cache.get(s.log_channel);
        if (!ch) return;
        const embed = new EmbedBuilder()
            .setTitle(`📝 ${action}`)
            .setColor(COLORS.info)
            .setTimestamp()
            .addFields({ name: 'المستخدم', value: `<@${userId}>`, inline: true });
        if (targetId) embed.addFields({ name: 'الهدف', value: `<@${targetId}>`, inline: true });
        if (details)  embed.addFields({ name: 'التفاصيل', value: JSON.stringify(details).slice(0, 500), inline: false });
        await ch.send({ embeds: [embed] });
    } catch { }
}

async function sendAlert(client, guild, message) {
    const s  = getSettings(guild.id);
    if (!s.log_channel) return;
    try {
        const ch = guild.channels.cache.get(s.log_channel);
        if (!ch) return;
        const embed = new EmbedBuilder()
            .setTitle('🚨 تنبيه أمني')
            .setDescription(message)
            .setColor(COLORS.error)
            .setTimestamp();
        await ch.send({ embeds: [embed] });
    } catch { }
}

// ════════════════════════════════════════════════
//  🔥 Anti-Nuke Core
// ════════════════════════════════════════════════
// tracker: guildId → userId → {timestamp, action_counts}
const nukeTracker = new Map();

async function checkNuke(client, guild, user, actionType, ownerIds) {
    if (!guild || !user) return;
    if (user.id === guild.ownerId || user.id === client.user.id) return;
    if (ownerIds.includes(user.id)) return;
    if (isWhitelisted(guild.id, user.id)) return;

    const s = getSettings(guild.id);
    if (!s.anti_nuke) return;

    let limits = getLimits(s);

    // Beast Mode → حدود مقسومة على 2
    if (s.beast_mode && s.beast_mode_until) {
        if (new Date() < new Date(s.beast_mode_until)) {
            limits = Object.fromEntries(
                Object.entries(limits).map(([k, v]) => [k, Math.max(1, Math.floor(v / BEAST_DIVISOR))])
            );
        }
    }

    const limit = limits[actionType] ?? 999;
    const now   = Date.now() / 1000;

    if (!nukeTracker.has(guild.id)) nukeTracker.set(guild.id, new Map());
    const guildTracker = nukeTracker.get(guild.id);
    if (!guildTracker.has(user.id)) guildTracker.set(user.id, { timestamp: now });
    const ud = guildTracker.get(user.id);

    if (now - (ud.timestamp ?? 0) > NUKE_WINDOW) {
        guildTracker.set(user.id, { timestamp: now });
    }

    ud.timestamp       = now;
    ud[actionType]     = (ud[actionType] ?? 0) + 1;
    const count        = ud[actionType];

    if (count >= limit) {
        const punishments = getPunishments(s);
        const punishment  = punishments[actionType] ?? 'ban';
        const member      = guild.members.cache.get(user.id);
        if (member) {
            await applyPunishment(guild, member, punishment,
                `🔥 AT Anti-Nuke: ${actionType} (${count}/${limit})`);
        }
        await logAction(client, guild.id, 'nuke_action', client.user.id, user.id,
            { action: actionType, count, limit, punishment });
        await sendAlert(client, guild,
            `🔥 **Anti-Nuke تدخّل!**\n` +
            `المستخدم: <@${user.id}> (\`${user.id}\`)\n` +
            `الإجراء: **${actionType}** (${count}/${limit})\n` +
            `العقوبة: **${punishment}**`);
        guildTracker.delete(user.id);
    }
}

// ════════════════════════════════════════════════
//  🚨 Anti-Raid Tracker
// ════════════════════════════════════════════════
const raidJoins = new Map(); // guildId → [{timestamp, userId}]

// ════════════════════════════════════════════════
//  ✅ Verification Helpers
// ════════════════════════════════════════════════
async function isolateMember(member, s) {
    if (!s.unverified_role) return;
    const role = member.guild.roles.cache.get(s.unverified_role);
    if (role && !member.roles.cache.has(role.id)) {
        try { await member.roles.add(role, 'AT Security - انتظار التحقق'); } catch { }
    }
}

async function verifyMember(member, s) {
    const guild = member.guild;
    if (s.unverified_role) {
        const r = guild.roles.cache.get(s.unverified_role);
        if (r && member.roles.cache.has(r.id)) {
            try { await member.roles.remove(r, 'AT Security - تم التحقق'); } catch { }
        }
    }
    if (s.verified_role) {
        const r = guild.roles.cache.get(s.verified_role);
        if (r && !member.roles.cache.has(r.id)) {
            try { await member.roles.add(r, 'AT Security - تم التحقق'); } catch { }
        }
    }
}

async function setupVerification(guild, client) {
    let unverified = guild.roles.cache.find(r => r.name === 'Unverified');
    if (!unverified) {
        unverified = await guild.roles.create({ name: 'Unverified', color: '#2f3136', reason: 'AT Security' });
    }
    let verified = guild.roles.cache.find(r => r.name === 'Verified');
    if (!verified) {
        verified = await guild.roles.create({ name: 'Verified', color: '#2ecc71', reason: 'AT Security' });
    }

    for (const ch of guild.channels.cache.values()) {
        if (ch.name !== 'verify') {
            try {
                await ch.permissionOverwrites.create(unverified, { ViewChannel: false });
            } catch { }
        }
    }

    let verifyCh = guild.channels.cache.find(c => c.name === 'verify' && c.isTextBased());
    if (!verifyCh) {
        verifyCh = await guild.channels.create({
            name: 'verify',
            permissionOverwrites: [
                { id: guild.id,         deny:  [PermissionFlagsBits.ViewChannel] },
                { id: unverified.id,    allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] },
                { id: verified.id,      deny:  [PermissionFlagsBits.ViewChannel] },
                { id: client.user.id,   allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageMessages] },
            ],
            reason: 'AT Security',
        });
    }

    updateSetting(guild.id, 'verify_channel',  verifyCh.id);
    updateSetting(guild.id, 'verified_role',   verified.id);
    updateSetting(guild.id, 'unverified_role', unverified.id);
    invalidateCache(guild.id);
    return { verifyCh, verified, unverified };
}

// ════════════════════════════════════════════════
//  🎨 Dashboard Components
// ════════════════════════════════════════════════
function buildDashboardComponents() {
    const row0 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('sec_nuke')    .setLabel('🔥 Anti-Nuke')    .setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId('sec_beast')   .setLabel('🐉 Beast Mode')   .setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('sec_raid')    .setLabel('🚨 Anti-Raid')    .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('sec_verify')  .setLabel('✅ Verification') .setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('sec_scan')    .setLabel('🔍 Scan')         .setStyle(ButtonStyle.Success),
    );
    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('sec_whitelist').setLabel('📋 Whitelist')   .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('sec_logs')    .setLabel('📊 Set Logs')     .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('sec_mention') .setLabel('💬 Anti-Mention') .setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId('sec_protect') .setLabel('🔗 Protections')  .setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('sec_refresh') .setLabel('🔄 Refresh')      .setStyle(ButtonStyle.Secondary),
    );
    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('sec_limits')  .setLabel('⚙️ Set Limits')  .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('sec_punish')  .setLabel('⚖️ Punishments') .setStyle(ButtonStyle.Secondary),
    );
    return [row0, row1, row2];
}

// ════════════════════════════════════════════════
//  📝 Modals Builders
// ════════════════════════════════════════════════
function buildLogsModal() {
    return new ModalBuilder()
        .setCustomId('sec_modal_logs')
        .setTitle('📊 تعيين قناة السجلات')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('channel_id')
                    .setLabel('ID قناة السجلات')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('مثال: 1234567890123456789')
                    .setRequired(true)
                    .setMaxLength(20)
            )
        );
}

function buildWhitelistModal() {
    return new ModalBuilder()
        .setCustomId('sec_modal_whitelist')
        .setTitle('📋 إدارة القائمة البيضاء')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('action')
                    .setLabel('الإجراء (add/remove/list)')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('add')
                    .setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('target')
                    .setLabel('معرف العضو (ID)')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('123456789')
                    .setRequired(false)
            )
        );
}

function buildLimitsModal() {
    return new ModalBuilder()
        .setCustomId('sec_modal_limits')
        .setTitle('⚙️ ضبط حدود Anti-Nuke')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('channel_create').setLabel('حد إنشاء القنوات').setStyle(TextInputStyle.Short).setPlaceholder('3').setRequired(false).setMaxLength(3)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('channel_delete').setLabel('حد حذف القنوات').setStyle(TextInputStyle.Short).setPlaceholder('3').setRequired(false).setMaxLength(3)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('role_create').setLabel('حد إنشاء الرتب').setStyle(TextInputStyle.Short).setPlaceholder('3').setRequired(false).setMaxLength(3)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('ban').setLabel('حد الباننات').setStyle(TextInputStyle.Short).setPlaceholder('3').setRequired(false).setMaxLength(3)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('kick').setLabel('حد الكيكات').setStyle(TextInputStyle.Short).setPlaceholder('5').setRequired(false).setMaxLength(3)
            ),
        );
}

function buildPunishModal() {
    return new ModalBuilder()
        .setCustomId('sec_modal_punish')
        .setTitle('⚖️ ضبط عقوبات Anti-Nuke')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('ban').setLabel('عقوبة Ban الجماعي').setStyle(TextInputStyle.Short).setPlaceholder('ban/kick/mute/quarantine/strip_roles').setRequired(false)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('kick').setLabel('عقوبة Kick الجماعي').setStyle(TextInputStyle.Short).setPlaceholder('ban/kick/mute/quarantine/strip_roles').setRequired(false)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('channel_delete').setLabel('عقوبة حذف القنوات').setStyle(TextInputStyle.Short).setPlaceholder('ban/kick/mute/quarantine/strip_roles').setRequired(false)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('role_delete').setLabel('عقوبة حذف الرتب').setStyle(TextInputStyle.Short).setPlaceholder('ban/kick/mute/quarantine/strip_roles').setRequired(false)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('webhook_create').setLabel('عقوبة إنشاء Webhooks').setStyle(TextInputStyle.Short).setPlaceholder('ban/kick/mute/quarantine/strip_roles').setRequired(false)
            ),
        );
}

// ════════════════════════════════════════════════
//  🔍 Scan
// ════════════════════════════════════════════════
async function runScan(client, interaction) {
    const guild  = interaction.guild;
    const issues = [];

    if (guild.roles.everyone.permissions.has(PermissionFlagsBits.Administrator))
        issues.push('⚠️ @everyone يملك **Administrator**');
    if (guild.roles.everyone.permissions.has(PermissionFlagsBits.ManageChannels))
        issues.push('⚠️ @everyone يملك **إدارة القنوات**');
    if (guild.roles.everyone.permissions.has(PermissionFlagsBits.ManageRoles))
        issues.push('⚠️ @everyone يملك **إدارة الرتب**');
    if (guild.roles.everyone.permissions.has(PermissionFlagsBits.BanMembers))
        issues.push('⚠️ @everyone يملك **حظر الأعضاء**');

    const dangerBots = guild.members.cache.filter(
        m => m.user.bot && m.permissions.has(PermissionFlagsBits.Administrator)
    );
    if (dangerBots.size) {
        const names = dangerBots.map(b => b.user.username).slice(0, 3).join(', ');
        issues.push(`🤖 **${dangerBots.size}** بوت يملك Admin: ${names}`);
    }

    try {
        const webhooks = await guild.fetchWebhooks();
        if (webhooks.size > 10) issues.push(`🔗 عدد كبير من Webhooks: **${webhooks.size}**`);
    } catch { }

    const dangerRoles = guild.roles.cache
        .filter(r => r.permissions.has(PermissionFlagsBits.Administrator) && !r.managed && r.id !== guild.id)
        .map(r => r.name);
    if (dangerRoles.length)
        issues.push(`👑 رتب لديها Admin: **${dangerRoles.slice(0, 5).join(', ')}**`);

    const s      = getSettings(guild.id);
    const vanity = guild.vanityURLCode;
    if (vanity && !s.vanity_protect)
        issues.push(`🔗 Vanity URL غير محمية: \`discord.gg/${vanity}\``);

    const embed = new EmbedBuilder()
        .setTitle('🔍 تقرير الفحص الأمني')
        .setColor(issues.length ? COLORS.error : COLORS.success)
        .setTimestamp()
        .setDescription(issues.length
            ? `⚠️ **مشاكل مكتشفة:**\n${issues.join('\n')}`
            : '✅ **السيرفر آمن!**')
        .addFields({
            name:  '📊 إحصائيات',
            value: `👥 أعضاء: **${guild.memberCount}**\n🏷️ رتب: **${guild.roles.cache.size}**\n📢 قنوات: **${guild.channels.cache.size}**\n🤖 بوتات: **${guild.members.cache.filter(m => m.user.bot).size}**`,
        })
        .setFooter({ text: `فحص بواسطة ${interaction.user.username}` });

    await interaction.followUp({ embeds: [embed], ephemeral: true });
    await logAction(client, guild.id, 'scan', interaction.user.id, null, { issues: issues.length });
}

// ════════════════════════════════════════════════
//  🚀 Setup — الدالة الرئيسية
// ════════════════════════════════════════════════
export async function setup(client) {
    // تهيئة DB
    initDB();

    const ownerIds = [...(client.ownerIds ?? [])];

    // ══════════════════════════════
    //  🎯 Component Interaction Handler
    // ══════════════════════════════
    client.on('componentInteraction', async (interaction) => {
        if (!interaction.guild) return;
        const guildId = interaction.guild.id;

        // ── Buttons ──
        if (interaction.isButton()) {
            const id = interaction.customId;

            // ── Verify Button (persistent) ──
            if (id === 'at_security_verify_btn') {
                const s = getSettings(guildId);
                if (!s.verification || s.verification_type !== 'button') {
                    return interaction.reply({ content: '❌ نظام التحقق غير مفعل.', ephemeral: true });
                }
                const vid = s.verified_role;
                const uid = s.unverified_role;
                if (vid && interaction.member.roles.cache.has(vid)) {
                    return interaction.reply({ content: '✅ أنت موثق بالفعل!', ephemeral: true });
                }
                if (uid && !interaction.member.roles.cache.has(uid)) {
                    return interaction.reply({ content: '✅ أنت موثق بالفعل!', ephemeral: true });
                }
                await verifyMember(interaction.member, s);
                await logAction(client, guildId, 'verified_button', interaction.user.id);
                return interaction.reply({ content: '✅ تم التحقق! يمكنك الوصول للسيرفر الآن.', ephemeral: true });
            }

            // ── Dashboard Buttons ──
            if (!isAuthorized(interaction.member, ownerIds)) {
                return interaction.reply({ content: '❌ ليس لديك صلاحية!', ephemeral: true });
            }

            if (id === 'sec_refresh') {
                invalidateCache(guildId);
                const s = getSettings(guildId);
                return interaction.update({ embeds: [buildDashboardEmbed(s)], components: buildDashboardComponents() });
            }

            if (id === 'sec_beast') {
                const s = getSettings(guildId);
                if (s.beast_mode) {
                    updateSetting(guildId, 'beast_mode', 0);
                    invalidateCache(guildId);
                    const s2 = getSettings(guildId);
                    await interaction.update({ embeds: [buildDashboardEmbed(s2)], components: buildDashboardComponents() });
                    return interaction.followUp({ content: '⚪ تم **تعطيل** Beast Mode', ephemeral: true });
                } else {
                    const until = new Date(Date.now() + BEAST_DURATION_H * 3600000).toISOString();
                    updateSetting(guildId, 'beast_mode',       1);
                    updateSetting(guildId, 'beast_mode_until', until);
                    invalidateCache(guildId);
                    const s2 = getSettings(guildId);
                    await interaction.update({ embeds: [buildDashboardEmbed(s2)], components: buildDashboardComponents() });
                    return interaction.followUp({ content: `🐉 تم **تفعيل** Beast Mode لمدة ${BEAST_DURATION_H} ساعة!`, ephemeral: true });
                }
            }

            if (id === 'sec_mention') {
                const s = getSettings(guildId);
                updateSetting(guildId, 'anti_mass_mention', s.anti_mass_mention ? 0 : 1);
                invalidateCache(guildId);
                const s2 = getSettings(guildId);
                return interaction.update({ embeds: [buildDashboardEmbed(s2)], components: buildDashboardComponents() });
            }

            if (id === 'sec_scan') {
                await interaction.deferReply({ ephemeral: true });
                return runScan(client, interaction);
            }

            if (id === 'sec_logs')      return interaction.showModal(buildLogsModal());
            if (id === 'sec_whitelist') return interaction.showModal(buildWhitelistModal());
            if (id === 'sec_limits')    return interaction.showModal(buildLimitsModal());
            if (id === 'sec_punish')    return interaction.showModal(buildPunishModal());

            if (id === 'sec_nuke') {
                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('sec_nuke_toggle').setLabel('✅ تفعيل/تعطيل').setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('sec_limits')     .setLabel('⚙️ الحدود')     .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder().setCustomId('sec_punish')     .setLabel('⚖️ العقوبات')   .setStyle(ButtonStyle.Danger),
                );
                return interaction.reply({ content: '⚙️ إعدادات Anti-Nuke:', components: [row], ephemeral: true });
            }

            if (id === 'sec_nuke_toggle') {
                const s = getSettings(guildId);
                updateSetting(guildId, 'anti_nuke', s.anti_nuke ? 0 : 1);
                invalidateCache(guildId);
                const s2 = getSettings(guildId);
                return interaction.reply({
                    content: s2.anti_nuke ? '✅ تم تفعيل Anti-Nuke' : '❌ تم تعطيل Anti-Nuke',
                    ephemeral: true
                });
            }

            if (id === 'sec_raid') {
                const row0 = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('sec_raid_toggle')    .setLabel('✅ تفعيل/تعطيل')    .setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('sec_raid_ban')       .setLabel('🔨 Ban')             .setStyle(ButtonStyle.Danger),
                    new ButtonBuilder().setCustomId('sec_raid_kick')      .setLabel('👢 Kick')            .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder().setCustomId('sec_raid_mute')      .setLabel('🔇 Mute')            .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder().setCustomId('sec_raid_lock')      .setLabel('🔒 قفل القنوات')     .setStyle(ButtonStyle.Primary),
                );
                return interaction.reply({ content: '⚙️ إعدادات Anti-Raid:', components: [row0], ephemeral: true });
            }

            if (id === 'sec_raid_toggle') {
                const s = getSettings(guildId);
                updateSetting(guildId, 'anti_raid', s.anti_raid ? 0 : 1);
                invalidateCache(guildId);
                return interaction.reply({ content: getSettings(guildId).anti_raid ? '✅ Anti-Raid' : '❌ Anti-Raid', ephemeral: true });
            }
            if (id === 'sec_raid_ban')  { updateSetting(guildId, 'raid_punishment', 'ban');  invalidateCache(guildId); return interaction.reply({ content: '✅ عقوبة الريد: **ban**',  ephemeral: true }); }
            if (id === 'sec_raid_kick') { updateSetting(guildId, 'raid_punishment', 'kick'); invalidateCache(guildId); return interaction.reply({ content: '✅ عقوبة الريد: **kick**', ephemeral: true }); }
            if (id === 'sec_raid_mute') { updateSetting(guildId, 'raid_punishment', 'mute'); invalidateCache(guildId); return interaction.reply({ content: '✅ عقوبة الريد: **mute**', ephemeral: true }); }
            if (id === 'sec_raid_lock') {
                const s = getSettings(guildId);
                updateSetting(guildId, 'raid_lock_channels', s.raid_lock_channels ? 0 : 1);
                invalidateCache(guildId);
                return interaction.reply({ content: `قفل القنوات: ${getSettings(guildId).raid_lock_channels ? '🔒 مفعّل' : '🔓 معطّل'}`, ephemeral: true });
            }

            if (id === 'sec_verify') {
                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('sec_verify_button')  .setLabel('🖱️ Button')  .setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('sec_verify_captcha') .setLabel('🔡 Captcha') .setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('sec_verify_reaction').setLabel('😀 Reaction').setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('sec_verify_off')     .setLabel('❌ تعطيل')   .setStyle(ButtonStyle.Danger),
                );
                return interaction.reply({ content: 'اختر نوع التحقق:', components: [row], ephemeral: true });
            }

            if (['sec_verify_button', 'sec_verify_captcha', 'sec_verify_reaction'].includes(id)) {
                await interaction.deferReply({ ephemeral: true });
                const vType  = id.replace('sec_verify_', '');
                const result = await setupVerification(interaction.guild, client);
                updateSetting(guildId, 'verification',      1);
                updateSetting(guildId, 'verification_type', vType);
                invalidateCache(guildId);
                const s = getSettings(guildId);

                await result.verifyCh.bulkDelete(10).catch(() => {});

                if (vType === 'button') {
                    const embed = new EmbedBuilder()
                        .setTitle('🔐 التحقق من الهوية')
                        .setDescription('مرحباً! 👋\nاضغط الزر للتحقق والدخول للسيرفر ✨')
                        .setColor(COLORS.info);
                    const verifyRow = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId('at_security_verify_btn').setLabel('✅ اضغط للتحقق').setStyle(ButtonStyle.Success)
                    );
                    await result.verifyCh.send({ embeds: [embed], components: [verifyRow] });
                } else if (vType === 'captcha') {
                    const embed = new EmbedBuilder()
                        .setTitle('🔐 التحقق - Captcha')
                        .setDescription(`مرحباً! 👋\n\n**كيف يعمل:**\n1️⃣ انضم للسيرفر\n2️⃣ ستظهر رسالة بكودك هنا\n3️⃣ أرسل الكود خلال **${VERIFY_EXPIRE_MIN} دقائق** ✅`)
                        .setColor(COLORS.info);
                    await result.verifyCh.send({ embeds: [embed] });
                } else if (vType === 'reaction') {
                    const embed = new EmbedBuilder()
                        .setTitle('🔐 التحقق من الهوية')
                        .setDescription('مرحباً! 👋\nتفاعل بـ ✅ للتحقق والدخول للسيرفر ⚡')
                        .setColor(COLORS.info);
                    const msg = await result.verifyCh.send({ embeds: [embed] });
                    await msg.react('✅');
                    updateSetting(guildId, 'verify_message_id', msg.id);
                    invalidateCache(guildId);
                }

                return interaction.followUp({
                    content: `✅ تم تفعيل **${vType}**\n📢 ${result.verifyCh}\n🔒 ${result.unverified}\n✅ ${result.verified}`,
                    ephemeral: true,
                });
            }

            if (id === 'sec_verify_off') {
                updateSetting(guildId, 'verification', 0);
                invalidateCache(guildId);
                return interaction.reply({ content: '❌ تم تعطيل التحقق.', ephemeral: true });
            }

            if (id === 'sec_protect') {
                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('sec_p_vanity').setLabel('🔗 Vanity URL')       .setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('sec_p_name')  .setLabel('📛 اسم السيرفر')      .setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('sec_p_icon')  .setLabel('🖼️ الأيقونة')         .setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('sec_p_role')  .setLabel('🏷️ أسماء الرتب')     .setStyle(ButtonStyle.Primary),
                );
                const row2 = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('sec_p_all_on') .setLabel('✅ تفعيل الكل') .setStyle(ButtonStyle.Success),
                    new ButtonBuilder().setCustomId('sec_p_all_off').setLabel('❌ تعطيل الكل').setStyle(ButtonStyle.Danger),
                );
                return interaction.reply({ content: 'اختر الحماية:', components: [row, row2], ephemeral: true });
            }

            if (['sec_p_vanity', 'sec_p_name', 'sec_p_icon', 'sec_p_role'].includes(id)) {
                const keyMap = {
                    sec_p_vanity: 'vanity_protect',
                    sec_p_name:   'name_protect',
                    sec_p_icon:   'icon_protect',
                    sec_p_role:   'role_name_protect',
                };
                const key  = keyMap[id];
                const s    = getSettings(guildId);
                const newV = s[key] ? 0 : 1;
                updateSetting(guildId, key, newV);
                if (newV) {
                    if (key === 'name_protect')        updateSetting(guildId, 'original_name', interaction.guild.name);
                    if (key === 'role_name_protect') {
                        const rnames = {};
                        interaction.guild.roles.cache.forEach((r) => { if (!r.managed) rnames[r.id] = r.name; });
                        updateSetting(guildId, 'role_names_backup', JSON.stringify(rnames));
                    }
                    if (key === 'vanity_protect' && interaction.guild.vanityURLCode)
                        updateSetting(guildId, 'original_vanity', interaction.guild.vanityURLCode);
                }
                invalidateCache(guildId);
                return interaction.reply({ content: `حماية: ${newV ? '✅ مفعّلة' : '❌ معطّلة'}`, ephemeral: true });
            }

            if (id === 'sec_p_all_on') {
                const guild = interaction.guild;
                for (const key of ['vanity_protect', 'name_protect', 'icon_protect', 'role_name_protect'])
                    updateSetting(guildId, key, 1);
                updateSetting(guildId, 'original_name', guild.name);
                const rnames = {};
                guild.roles.cache.forEach(r => { if (!r.managed) rnames[r.id] = r.name; });
                updateSetting(guildId, 'role_names_backup', JSON.stringify(rnames));
                if (guild.vanityURLCode) updateSetting(guildId, 'original_vanity', guild.vanityURLCode);
                invalidateCache(guildId);
                return interaction.reply({ content: '✅ تم تفعيل **جميع الحمايات**!', ephemeral: true });
            }

            if (id === 'sec_p_all_off') {
                for (const key of ['vanity_protect', 'name_protect', 'icon_protect', 'role_name_protect'])
                    updateSetting(guildId, key, 0);
                invalidateCache(guildId);
                return interaction.reply({ content: '❌ تم تعطيل **جميع الحمايات**', ephemeral: true });
            }
        }

        // ── Modals ──
        if (interaction.isModalSubmit()) {
            const id = interaction.customId;

            if (id === 'sec_modal_logs') {
                await interaction.deferReply({ ephemeral: true });
                const chId = interaction.fields.getTextInputValue('channel_id').trim();
                const ch   = interaction.guild.channels.cache.get(chId);
                if (!ch) return interaction.followUp({ content: '❌ القناة غير موجودة!', ephemeral: true });
                updateSetting(guildId, 'log_channel', chId);
                invalidateCache(guildId);
                return interaction.followUp({ content: `✅ تم تعيين قناة السجلات: ${ch}`, ephemeral: true });
            }

            if (id === 'sec_modal_whitelist') {
                await interaction.deferReply({ ephemeral: true });
                const action = interaction.fields.getTextInputValue('action').trim().toLowerCase();
                const target = interaction.fields.getTextInputValue('target').trim();

                if (action === 'list') {
                    const rows = db.prepare('SELECT user_id FROM whitelist WHERE guild_id=?').all(guildId);
                    if (!rows.length) return interaction.followUp({ content: '📋 القائمة البيضاء فارغة.', ephemeral: true });
                    const ids = rows.map(r => `<@${r.user_id}>`);
                    return interaction.followUp({ content: `📋 القائمة البيضاء (${ids.length}):\n${ids.slice(0, 15).join('\n')}`, ephemeral: true });
                }
                if (!target) return interaction.followUp({ content: '❌ أدخل معرف العضو!', ephemeral: true });
                if (action === 'add') {
                    db.prepare('INSERT OR IGNORE INTO whitelist VALUES (?,?)').run(guildId, target);
                    return interaction.followUp({ content: `✅ تمت إضافة <@${target}>`, ephemeral: true });
                }
                if (action === 'remove') {
                    db.prepare('DELETE FROM whitelist WHERE guild_id=? AND user_id=?').run(guildId, target);
                    return interaction.followUp({ content: `🗑️ تمت إزالة <@${target}>`, ephemeral: true });
                }
                return interaction.followUp({ content: '❌ استخدم: add أو remove أو list', ephemeral: true });
            }

            if (id === 'sec_modal_limits') {
                await interaction.deferReply({ ephemeral: true });
                const s   = getSettings(guildId);
                let current;
                try { current = JSON.parse(s.custom_limits ?? '{}'); } catch { current = {}; }
                const fields = ['channel_create', 'channel_delete', 'role_create', 'ban', 'kick'];
                for (const key of fields) {
                    const val = interaction.fields.getTextInputValue(key).trim();
                    if (val) {
                        const n = parseInt(val);
                        if (isNaN(n) || n < 1) return interaction.followUp({ content: `❌ قيمة غير صالحة: ${key}`, ephemeral: true });
                        current[key] = n;
                    }
                }
                updateSetting(guildId, 'custom_limits', JSON.stringify(current));
                invalidateCache(guildId);
                const merged = { ...DEFAULT_LIMITS, ...current };
                const lines  = Object.entries(merged).map(([k, v]) => `\`${k}\`: **${v}**`);
                return interaction.followUp({ embeds: [new EmbedBuilder().setTitle('✅ تم تحديث الحدود').setDescription(lines.join('\n')).setColor(COLORS.success)], ephemeral: true });
            }

            if (id === 'sec_modal_punish') {
                await interaction.deferReply({ ephemeral: true });
                const s = getSettings(guildId);
                let current;
                try { current = JSON.parse(s.nuke_punishments ?? '{}'); } catch { current = {}; }
                const fields = ['ban', 'kick', 'channel_delete', 'role_delete', 'webhook_create'];
                const errors = [];
                for (const key of fields) {
                    const val = interaction.fields.getTextInputValue(key).trim().toLowerCase();
                    if (val) {
                        if (!PUNISHMENTS.includes(val)) { errors.push(`❌ \`${key}\`: \`${val}\` غير صالحة`); continue; }
                        current[key] = val;
                    }
                }
                if (errors.length) return interaction.followUp({ content: errors.join('\n'), ephemeral: true });
                updateSetting(guildId, 'nuke_punishments', JSON.stringify(current));
                invalidateCache(guildId);
                const lines = Object.entries(current).map(([k, v]) => `\`${k}\`: **${v}**`);
                return interaction.followUp({ embeds: [new EmbedBuilder().setTitle('✅ تم تحديث العقوبات').setDescription(lines.join('\n') || 'لا تغييرات').setColor(COLORS.success)], ephemeral: true });
            }
        }
    });

    // ══════════════════════════════
    //  📋 Slash Command: /security
    // ══════════════════════════════
    client.slashCommands.set('security', {
        data: {
            name:        'security',
            description: '🛡️ فتح لوحة تحكم AT Security',
            toJSON() { return this; },
        },
        execute: async (interaction, client) => {
            if (!isAuthorized(interaction.member, ownerIds)) {
                return interaction.reply({ content: '❌ هذا الأمر **للأونر فقط**!', ephemeral: true });
            }
            const s = getSettings(interaction.guild.id);
            await interaction.reply({
                embeds:     [buildDashboardEmbed(s)],
                components: buildDashboardComponents(),
                ephemeral:  true,
            });
        }
    });

    // ══════════════════════════════
    //  🎯 Event Listeners
    // ══════════════════════════════

    // ── Member Join ──
    client.on(Events.GuildMemberAdd, async (member) => {
        const guildId = member.guild.id;
        const s       = getSettings(guildId);

        // Anti-Raid
        if (s.anti_raid) {
            if (!raidJoins.has(guildId)) raidJoins.set(guildId, []);
            raidJoins.get(guildId).push({ timestamp: Date.now() / 1000, userId: member.id });
        }

        // Verification
        if (!s.verification) return;
        await isolateMember(member, s);

        if (s.verification_type === 'captcha') {
            const code    = Array.from({ length: 6 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ123456789'[Math.floor(Math.random() * 34)]).join('');
            const expires = new Date(Date.now() + VERIFY_EXPIRE_MIN * 60000).toISOString();
            db.prepare('INSERT OR REPLACE INTO verifications VALUES (?,?,?,?)').run(guildId, member.id, code, expires);
            const chId = s.verify_channel;
            const ch   = chId ? member.guild.channels.cache.get(chId) : member.guild.channels.cache.find(c => c.name === 'verify');
            if (ch) {
                const embed = new EmbedBuilder()
                    .setTitle('🔐 كود التحقق الخاص بك')
                    .setDescription(`${member} مرحباً! 👋\n\nكودك:\n\`\`\`\n${code}\n\`\`\`\n⏰ لديك **${VERIFY_EXPIRE_MIN} دقائق**\n❌ لا تشارك الكود مع أحد!`)
                    .setColor(COLORS.info);
                await ch.send({ embeds: [embed] }).then(m => setTimeout(() => m.delete().catch(() => {}), VERIFY_EXPIRE_MIN * 60000));
            }
        }
    });

    // ── Message (Captcha + Anti-Mention) ──
    client.on(Events.MessageCreate, async (message) => {
        if (!message.guild || message.author.bot) return;
        const guildId = message.guild.id;
        const s       = getSettings(guildId);

        // Anti-Mass Mention
        if (s.anti_mass_mention) {
            const total = new Set([...message.mentions.users.values(), ...message.mentions.roles.values()]).size;
            if (total > MENTION_LIMIT) {
                try {
                    await message.delete();
                    const m = await message.channel.send(`${message.author} ⚠️ لا يُسمح بالذكر الجماعي!`);
                    setTimeout(() => m.delete().catch(() => {}), 5000);
                    await logAction(client, guildId, 'mass_mention', message.author.id, null, { count: total });
                } catch { }
                return;
            }
        }

        // Captcha
        if (!s.verification || s.verification_type !== 'captcha') return;
        if (!s.verify_channel || message.channel.id !== s.verify_channel) return;

        const row = db.prepare('SELECT code, expires FROM verifications WHERE guild_id=? AND user_id=?').get(guildId, message.author.id);
        if (!row) return;

        try { await message.delete(); } catch { }

        const expireDate = new Date(row.expires);
        if (new Date() > expireDate) {
            db.prepare('DELETE FROM verifications WHERE guild_id=? AND user_id=?').run(guildId, message.author.id);
            const m = await message.channel.send(`${message.author} ❌ انتهت صلاحية الكود!`);
            setTimeout(() => m.delete().catch(() => {}), 10000);
            try { await message.member.kick('AT Security - انتهى وقت التحقق'); } catch { }
            return;
        }

        if (message.content.trim().toUpperCase() === row.code.trim().toUpperCase()) {
            db.prepare('DELETE FROM verifications WHERE guild_id=? AND user_id=?').run(guildId, message.author.id);
            await verifyMember(message.member, s);
            await logAction(client, guildId, 'verified_captcha', message.author.id);
            const embed = new EmbedBuilder().setTitle('✅ تم التحقق بنجاح!').setDescription(`${message.author} مرحباً بك! 🎉`).setColor(COLORS.success);
            const m = await message.channel.send({ embeds: [embed] });
            setTimeout(() => m.delete().catch(() => {}), 10000);
        } else {
            const m = await message.channel.send(`${message.author} ❌ الكود خاطئ، حاول مجدداً.`);
            setTimeout(() => m.delete().catch(() => {}), 7000);
        }
    });

    // ── Reaction Verify ──
    client.on(Events.MessageReactionAdd, async (reaction, user) => {
        if (user.bot) return;
        if (!reaction.message.guild) return;
        const guild   = reaction.message.guild;
        const guildId = guild.id;
        const s       = getSettings(guildId);
        if (!s.verification || s.verification_type !== 'reaction') return;
        if (reaction.message.channel.id !== s.verify_channel) return;
        if (reaction.emoji.name !== '✅') return;
        if (s.verify_message_id && reaction.message.id !== s.verify_message_id) return;

        const member = guild.members.cache.get(user.id);
        if (!member) return;
        if (s.unverified_role && !member.roles.cache.has(s.unverified_role)) return;

        await verifyMember(member, s);
        await logAction(client, guildId, 'verified_reaction', user.id);
        try { await reaction.users.remove(user.id); } catch { }
        try { await user.send(`✅ تم التحقق في **${guild.name}**! 🎉`); } catch { }
    });

    // ── Anti-Nuke Listeners ──
    client.on(Events.ChannelCreate, async (channel) => {
        if (!channel.guild) return;
        const user = await getAuditUser(channel.guild, AuditLogEvent.ChannelCreate);
        if (user) await checkNuke(client, channel.guild, user, 'channel_create', ownerIds);
    });

    client.on(Events.ChannelDelete, async (channel) => {
        if (!channel.guild) return;
        const user = await getAuditUser(channel.guild, AuditLogEvent.ChannelDelete);
        if (user) await checkNuke(client, channel.guild, user, 'channel_delete', ownerIds);
    });

    client.on(Events.ChannelUpdate, async (before, after) => {
        if (!after.guild) return;
        const user = await getAuditUser(after.guild, AuditLogEvent.ChannelUpdate);
        if (user) await checkNuke(client, after.guild, user, 'channel_edit', ownerIds);
    });

    client.on(Events.GuildRoleCreate, async (role) => {
        const user = await getAuditUser(role.guild, AuditLogEvent.RoleCreate);
        if (user) await checkNuke(client, role.guild, user, 'role_create', ownerIds);
    });

    client.on(Events.GuildRoleDelete, async (role) => {
        const user = await getAuditUser(role.guild, AuditLogEvent.RoleDelete);
        if (user) await checkNuke(client, role.guild, user, 'role_delete', ownerIds);
    });

    client.on(Events.GuildRoleUpdate, async (before, after) => {
        const s = getSettings(after.guild.id);
        // حماية أسماء الرتب
        if (s.role_name_protect && before.name !== after.name) {
            try {
                const backup   = JSON.parse(s.role_names_backup ?? '{}');
                const original = backup[after.id];
                if (original && original !== after.name) {
                    await after.setName(original, 'AT Security - حماية اسم الرتبة');
                    await sendAlert(client, after.guild,
                        `🏷️ **تم التراجع عن تغيير اسم الرتبة!**\nمن: \`${before.name}\` → إلى: \`${after.name}\`\nتم استعادة: \`${original}\``);
                }
            } catch { }
        }
        const user = await getAuditUser(after.guild, AuditLogEvent.RoleUpdate);
        if (user) await checkNuke(client, after.guild, user, 'role_edit', ownerIds);
    });

    client.on(Events.GuildBanAdd, async (ban) => {
        const user = await getAuditUser(ban.guild, AuditLogEvent.MemberBanAdd);
        if (user && user.id !== client.user.id) await checkNuke(client, ban.guild, user, 'ban', ownerIds);
    });

    client.on(Events.GuildMemberRemove, async (member) => {
        const user = await getAuditUser(member.guild, AuditLogEvent.MemberKick);
        if (user && user.id !== client.user.id) await checkNuke(client, member.guild, user, 'kick', ownerIds);
    });

    client.on(Events.WebhooksUpdate, async (channel) => {
        if (!channel.guild) return;
        const user = await getAuditUser(channel.guild, AuditLogEvent.WebhookCreate);
        if (user) await checkNuke(client, channel.guild, user, 'webhook_create', ownerIds);
    });

    client.on(Events.GuildMemberUpdate, async (before, after) => {
        const removedRoles = before.roles.cache.filter(r => !after.roles.cache.has(r.id));
        if (removedRoles.size) {
            const user = await getAuditUser(after.guild, AuditLogEvent.MemberRoleUpdate);
            if (user) await checkNuke(client, after.guild, user, 'role_remove', ownerIds);
        }
    });

    client.on(Events.GuildUpdate, async (before, after) => {
        const s = getSettings(after.id);

        // حماية اسم السيرفر
        if (s.name_protect && before.name !== after.name) {
            const original = s.original_name;
            if (original && original !== after.name) {
                try {
                    await after.setName(original, 'AT Security - حماية اسم السيرفر');
                    await sendAlert(client, after, `📛 **تم التراجع عن تغيير اسم السيرفر!**\nمحاولة: \`${before.name}\` → \`${after.name}\`\nتم استعادة: \`${original}\``);
                } catch { }
            }
        }

        // حماية Vanity URL
        if (s.vanity_protect) {
            const beforeVanity = before.vanityURLCode;
            const afterVanity  = after.vanityURLCode;
            if (beforeVanity !== afterVanity) {
                const original = s.original_vanity;
                if (original && afterVanity !== original) {
                    try {
                        await after.setVanityCode(original, 'AT Security - حماية Vanity URL');
                        await sendAlert(client, after,
                            `🔗 **تم التراجع عن تغيير Vanity URL!**\nالمحاولة: \`discord.gg/${afterVanity}\`\nتم استعادة: \`discord.gg/${original}\``);
                    } catch {
                        await sendAlert(client, after, `⚠️ **تغيير Vanity URL لكن البوت لا يستطيع استعادتها!**`);
                    }
                }
            }
        }
    });

    // ══════════════════════════════
    //  ⏱️ Background Tasks
    // ══════════════════════════════

    // Task 1: cleanup + raid check (كل 15 ثانية)
    setInterval(async () => {
        const now = Date.now() / 1000;

        // تنظيف nuke_tracker
        for (const [gid, guildMap] of nukeTracker) {
            for (const [uid, ud] of guildMap) {
                if (now - (ud.timestamp ?? now) > NUKE_WINDOW) guildMap.delete(uid);
            }
        }

        // فحص الريد
        for (const [gid, joins] of raidJoins) {
            const recent = joins.filter(j => now - j.timestamp < RAID_WINDOW);
            raidJoins.set(gid, recent);
            if (recent.length < RAID_THRESHOLD) continue;

            const s = getSettings(gid);
            if (!s.anti_raid) continue;

            const guild = client.guilds.cache.get(gid);
            if (!guild) continue;

            const punishment = s.raid_punishment ?? 'kick';

            if (s.raid_lock_channels) {
                for (const ch of guild.channels.cache.values()) {
                    if (ch.isTextBased()) {
                        try {
                            await ch.permissionOverwrites.create(guild.roles.everyone, { SendMessages: false }, { reason: 'AT Security - Anti-Raid' });
                        } catch { }
                    }
                }
            }

            for (const { userId } of recent) {
                const member = guild.members.cache.get(userId);
                if (member && !isWhitelisted(gid, userId)) {
                    await applyPunishment(guild, member, punishment, '🚨 AT Anti-Raid - انضمام جماعي مشبوه');
                }
            }

            raidJoins.set(gid, []);
            await logAction(client, gid, 'raid_detected', '0', null, { joins: recent.length, punishment });
            await sendAlert(client, guild,
                `🚨 **تم رصد Raid!**\nعدد الانضمامات: **${recent.length}** في آخر ${RAID_WINDOW} ثانية\nالعقوبة: **${punishment}**`);
        }
    }, 15000);

    // Task 2: Beast Mode check (كل 5 دقائق)
    setInterval(async () => {
        for (const guild of client.guilds.cache.values()) {
            const s = getSettings(guild.id);
            if (s.beast_mode && s.beast_mode_until) {
                if (new Date() > new Date(s.beast_mode_until)) {
                    updateSetting(guild.id, 'beast_mode', 0);
                    invalidateCache(guild.id);
                    await sendAlert(client, guild, '⚪ **Beast Mode** انتهت مدته.');
                }
            }
        }
    }, 5 * 60 * 1000);

    // Task 3: Save originals (كل 6 ساعات)
    setInterval(() => {
        for (const guild of client.guilds.cache.values()) {
            const s = getSettings(guild.id);
            if (s.name_protect)   updateSetting(guild.id, 'original_name', guild.name);
            if (s.vanity_protect && guild.vanityURLCode) updateSetting(guild.id, 'original_vanity', guild.vanityURLCode);
            if (s.role_name_protect) {
                const rnames = {};
                guild.roles.cache.forEach(r => { if (!r.managed) rnames[r.id] = r.name; });
                updateSetting(guild.id, 'role_names_backup', JSON.stringify(rnames));
            }
        }
    }, 6 * 60 * 60 * 1000);

    console.log('  🛡️  Advanced Security Cog → Loaded');

    return {
        slashCommands: [{
            name:        'security',
            description: '🛡️ فتح لوحة تحكم AT Security',
        }]
    };
}