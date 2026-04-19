// cogs/tickets.js

import {
    SlashCommandBuilder,
    EmbedBuilder,
    PermissionFlagsBits,
    ChannelType,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';

import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ══════════════════════════════════════════
//              CONFIG
// ══════════════════════════════════════════
const DB_FILE = path.join(__dirname, '..', 'tickets.db');

// ══════════════════════════════════════════
//              COLORS
// ══════════════════════════════════════════
const COLOR_SUCCESS = 0x2ECC71;
const COLOR_ERROR   = 0xE74C3C;
const COLOR_INFO    = 0x3498DB;
const COLOR_WARN    = 0xF39C12;
const COLOR_PURPLE  = 0x9B59B6;
const COLOR_DARK    = 0x2C3E50;

// ══════════════════════════════════════════
//              DATABASE
// ══════════════════════════════════════════
let db;

function initDb() {
    db = new Database(DB_FILE);

    db.exec(`
        CREATE TABLE IF NOT EXISTS ticket_config (
            guild_id        TEXT PRIMARY KEY,
            category_id     TEXT,
            log_channel_id  TEXT,
            support_role_id TEXT,
            close_action    TEXT DEFAULT 'archive',
            ticket_count    INTEGER DEFAULT 0
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS tickets (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            guild_id      TEXT,
            channel_id    TEXT UNIQUE,
            user_id       TEXT,
            ticket_number INTEGER,
            subject       TEXT,
            category      TEXT DEFAULT 'general',
            status        TEXT DEFAULT 'open',
            claimed_by    TEXT,
            created_at    TEXT,
            closed_at     TEXT
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS ticket_messages (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            channel_id TEXT,
            author     TEXT,
            content    TEXT,
            time       TEXT
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS ticket_blacklist (
            guild_id TEXT,
            user_id  TEXT,
            reason   TEXT,
            added_at TEXT,
            PRIMARY KEY (guild_id, user_id)
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS support_teams (
            guild_id TEXT,
            role_id  TEXT,
            PRIMARY KEY (guild_id, role_id)
        )
    `);

    console.log('  📦 Tickets → DB initialized');
}

// ══════════════════════════════════════════
//              EMBED HELPERS
// ══════════════════════════════════════════
function makeEmbed({ title, description = '', color = COLOR_INFO, user = null, footer = null }) {
    const embed = new EmbedBuilder()
        .setTitle(title)
        .setDescription(description || '\u200b')
        .setColor(color)
        .setTimestamp();

    if (user) {
        embed.setFooter({
            text: footer || `بواسطة ${user.displayName}`,
            iconURL: user.displayAvatarURL()
        });
    } else if (footer) {
        embed.setFooter({ text: footer });
    }
    return embed;
}

const successEmbed = (t, d = '', u = null) =>
    makeEmbed({ title: `✅ ${t}`, description: d, color: COLOR_SUCCESS, user: u });
const errorEmbed = (t, d = '', u = null) =>
    makeEmbed({ title: `❌ ${t}`, description: d, color: COLOR_ERROR, user: u });
const infoEmbed = (t, d = '', u = null) =>
    makeEmbed({ title: `ℹ️ ${t}`, description: d, color: COLOR_INFO, user: u });
const warnEmbed = (t, d = '', u = null) =>
    makeEmbed({ title: `⚠️ ${t}`, description: d, color: COLOR_WARN, user: u });

// ══════════════════════════════════════════
//              UTILITY
// ══════════════════════════════════════════
function nowStr() {
    return new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function getConfig(guildId) {
    return db.prepare('SELECT * FROM ticket_config WHERE guild_id=?').get(guildId) ?? null;
}

function getTicketByChannel(channelId) {
    return db.prepare('SELECT * FROM tickets WHERE channel_id=?').get(channelId) ?? null;
}

function isBlacklisted(guildId, userId) {
    return !!db.prepare(
        'SELECT 1 FROM ticket_blacklist WHERE guild_id=? AND user_id=?'
    ).get(guildId, userId);
}

function isSupport(member, config) {
    if (!member) return false;
    if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
    if (config?.support_role_id && member.roles.cache.has(config.support_role_id)) return true;
    const teams = db.prepare('SELECT role_id FROM support_teams WHERE guild_id=?').all(member.guild.id);
    return teams.some(t => member.roles.cache.has(t.role_id));
}

function isInTicket(channel) {
    return !!getTicketByChannel(channel.id);
}

async function sendLog(guild, config, embed) {
    if (!config?.log_channel_id) return;
    const ch = guild.channels.cache.get(config.log_channel_id);
    if (ch) try { await ch.send({ embeds: [embed] }); } catch (_) {}
}

// ══════════════════════════════════════════
//              SAFE REPLY HELPER
// ══════════════════════════════════════════

// ✅ دالة مركزية للرد — تتجنب double-reply و Unknown interaction
async function safeReply(interaction, payload) {
    try {
        if (interaction.replied || interaction.deferred) {
            await interaction.followUp({ ...payload, ephemeral: true });
        } else {
            await interaction.reply({ ...payload, ephemeral: true });
        }
    } catch (err) {
        // إذا انتهت مهلة الـ interaction نتجاهل الخطأ
        if (err.code !== 10062) console.error('  ⚠️ safeReply error:', err.message);
    }
}

const CAT_LABELS = {
    support: '🛠️ دعم تقني', billing: '💳 فواتير',
    report:  '🚨 بلاغ',     partner: '🤝 شراكة',
    other:   '📋 أخرى',     general: '📋 عام',
};

// ══════════════════════════════════════════
//         COMPONENT BUILDERS
// ══════════════════════════════════════════
function buildUserPanelRows() {
    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('tk_open_select')
                .setLabel('🎫 فتح تيكيت')
                .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
                .setCustomId('tk_my_tickets')
                .setLabel('📋 تيكيتاتي')
                .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
                .setCustomId('tk_close_btn')
                .setLabel('🔒 إغلاق التيكيت')
                .setStyle(ButtonStyle.Danger),
        ),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('tk_closerequest_btn')
                .setLabel('❓ طلب إغلاق')
                .setStyle(ButtonStyle.Secondary),
        ),
    ];
}

function buildManagePanelRows(channelId, isClaimed = false) {
    return [
        new ActionRowBuilder().addComponents(
            isClaimed
                ? new ButtonBuilder()
                    .setCustomId(`tk_unclaim:${channelId}`)
                    .setLabel('🔓 إلغاء المطالبة')
                    .setStyle(ButtonStyle.Secondary)
                : new ButtonBuilder()
                    .setCustomId(`tk_claim:${channelId}`)
                    .setLabel('🙋 مطالبة')
                    .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`tk_transfer:${channelId}`)
                .setLabel('🔀 نقل التيكيت')
                .setStyle(ButtonStyle.Secondary),
        ),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`tk_add_user:${channelId}`)
                .setLabel('➕ إضافة عضو')
                .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
                .setCustomId(`tk_remove_user:${channelId}`)
                .setLabel('➖ إزالة عضو')
                .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
                .setCustomId(`tk_rename:${channelId}`)
                .setLabel('✏️ تغيير الاسم')
                .setStyle(ButtonStyle.Secondary),
        ),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`tk_reopen:${channelId}`)
                .setLabel('🔓 إعادة فتح')
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`tk_delete:${channelId}`)
                .setLabel('🗑️ حذف التيكيت')
                .setStyle(ButtonStyle.Danger),
        ),
    ];
}

function buildAdminPanelRows() {
    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('tk_admin_setup')
                .setLabel('⚙️ الإعداد')
                .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
                .setCustomId('tk_admin_panel')
                .setLabel('📨 إرسال البانيل')
                .setStyle(ButtonStyle.Success),
        ),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('tk_admin_team_add')
                .setLabel('➕ إضافة رول دعم')
                .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
                .setCustomId('tk_admin_team_remove')
                .setLabel('➖ إزالة رول دعم')
                .setStyle(ButtonStyle.Secondary),
        ),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('tk_admin_bl_ban')
                .setLabel('🚫 حظر مستخدم')
                .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
                .setCustomId('tk_admin_bl_unban')
                .setLabel('✅ رفع حظر')
                .setStyle(ButtonStyle.Success),
        ),
    ];
}

function buildStatsPanelRows() {
    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('tk_stats_overview')
                .setLabel('📊 نظرة عامة')
                .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
                .setCustomId('tk_stats_list_all')
                .setLabel('📋 كل التيكيتات')
                .setStyle(ButtonStyle.Secondary),
        ),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('tk_stats_list_open')
                .setLabel('🟢 المفتوحة')
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId('tk_stats_list_closed')
                .setLabel('🔴 المغلقة')
                .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
                .setCustomId('tk_stats_blacklist')
                .setLabel('🚫 المحظورون')
                .setStyle(ButtonStyle.Secondary),
        ),
    ];
}

function buildTicketControls(channelId, isClaimed = false) {
    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`tk_close:${channelId}`)
                .setLabel('🔒 إغلاق')
                .setStyle(ButtonStyle.Danger),
            isClaimed
                ? new ButtonBuilder()
                    .setCustomId(`tk_unclaim:${channelId}`)
                    .setLabel('🔓 إلغاء المطالبة')
                    .setStyle(ButtonStyle.Secondary)
                : new ButtonBuilder()
                    .setCustomId(`tk_claim:${channelId}`)
                    .setLabel('🙋 مطالبة')
                    .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`tk_add_user:${channelId}`)
                .setLabel('➕ إضافة')
                .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
                .setCustomId(`tk_remove_user:${channelId}`)
                .setLabel('➖ إزالة')
                .setStyle(ButtonStyle.Secondary),
        )
    ];
}

function buildClosedControls(channelId) {
    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`tk_reopen:${channelId}`)
                .setLabel('🔓 إعادة فتح')
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`tk_delete:${channelId}`)
                .setLabel('🗑️ حذف')
                .setStyle(ButtonStyle.Danger),
        )
    ];
}

function buildCloseRequestControls(channelId) {
    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`tk_cr_yes:${channelId}`)
                .setLabel('✅ نعم، كل شيء اتحل')
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`tk_cr_no:${channelId}`)
                .setLabel('❌ لا، لا يزال هناك مشكلة')
                .setStyle(ButtonStyle.Danger),
        )
    ];
}

function buildCategorySelect() {
    return [
        new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
                .setCustomId('tk_cat_select')
                .setPlaceholder('اختر نوع التيكيت...')
                .addOptions([
                    { label: '🛠️ دعم تقني', value: 'support',  description: 'مشكلة تقنية أو استفسار' },
                    { label: '💳 فواتير',    value: 'billing',  description: 'مشكلة في الدفع' },
                    { label: '🚨 بلاغ',      value: 'report',   description: 'الإبلاغ عن مشكلة' },
                    { label: '🤝 شراكة',     value: 'partner',  description: 'طلب شراكة أو تعاون' },
                    { label: '📋 أخرى',      value: 'other',    description: 'أي موضوع آخر' },
                ])
        )
    ];
}

// ══════════════════════════════════════════
//         MODAL BUILDERS
// ══════════════════════════════════════════
function buildSetupModal() {
    return new ModalBuilder()
        .setCustomId('tk_modal_setup')
        .setTitle('⚙️ إعداد نظام التيكيتات')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('tk_setup_category_id')
                    .setLabel('ID الكاتيجوري (للتيكيتات)')
                    .setPlaceholder('123456789012345678')
                    .setStyle(TextInputStyle.Short)
                    .setMinLength(17).setMaxLength(20)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('tk_setup_log_id')
                    .setLabel('ID قناة اللوغ')
                    .setPlaceholder('123456789012345678')
                    .setStyle(TextInputStyle.Short)
                    .setMinLength(17).setMaxLength(20)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('tk_setup_role_id')
                    .setLabel('ID رول الدعم (اختياري)')
                    .setPlaceholder('اتركه فارغاً إن لم يوجد')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(false)
                    .setMaxLength(20)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('tk_setup_close_action')
                    .setLabel('إجراء الإغلاق: archive أو delete')
                    .setPlaceholder('archive')
                    .setStyle(TextInputStyle.Short)
                    .setMinLength(6).setMaxLength(7)
            ),
        );
}

function buildPanelTitleModal() {
    return new ModalBuilder()
        .setCustomId('tk_modal_panel_title')
        .setTitle('📨 إرسال البانيل')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('tk_panel_title')
                    .setLabel('عنوان البانيل')
                    .setPlaceholder('🎫 نظام التيكيتات')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(false)
                    .setMaxLength(100)
            )
        );
}

function buildTeamRoleModal(action) {
    return new ModalBuilder()
        .setCustomId(`tk_modal_team:${action}`)
        .setTitle(action === 'add' ? '➕ إضافة رول دعم' : '➖ إزالة رول دعم')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('tk_team_role_id')
                    .setLabel('ID الرول')
                    .setPlaceholder('123456789012345678')
                    .setStyle(TextInputStyle.Short)
                    .setMinLength(17).setMaxLength(20)
            )
        );
}

function buildBlacklistModal(action) {
    const components = [
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('tk_bl_user_id')
                .setLabel('ID المستخدم')
                .setPlaceholder('123456789012345678')
                .setStyle(TextInputStyle.Short)
                .setMinLength(17).setMaxLength(20)
        ),
    ];

    if (action === 'ban') {
        components.push(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('tk_bl_reason')
                    .setLabel('السبب (اختياري)')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(false)
                    .setMaxLength(200)
            )
        );
    }

    return new ModalBuilder()
        .setCustomId(`tk_modal_bl:${action}`)
        .setTitle(action === 'ban' ? '🚫 حظر مستخدم' : '✅ رفع حظر مستخدم')
        .addComponents(...components);
}

function buildTransferModal(channelId) {
    return new ModalBuilder()
        .setCustomId(`tk_modal_transfer:${channelId}`)
        .setTitle('🔀 نقل التيكيت')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('tk_transfer_user_id')
                    .setLabel('ID العضو المستقبِل')
                    .setPlaceholder('123456789012345678')
                    .setStyle(TextInputStyle.Short)
                    .setMinLength(17).setMaxLength(20)
            )
        );
}

// ══════════════════════════════════════════
//         CORE: إنشاء التيكيت
// ══════════════════════════════════════════
async function createTicket(interaction, subject, category = 'general') {
    const guild  = interaction.guild;
    const user   = interaction.user;
    const config = getConfig(guild.id);

    if (!config) {
        return safeReply(interaction, { embeds: [errorEmbed('البوت غير مُعد', 'استخدم /ticket-admin وافتح لوحة الإعداد أولاً.')] });
    }
    if (isBlacklisted(guild.id, user.id)) {
        return safeReply(interaction, { embeds: [errorEmbed('محظور', 'لا يمكنك فتح تيكيت.')] });
    }

    const existing = db.prepare(
        'SELECT channel_id FROM tickets WHERE guild_id=? AND user_id=? AND status=?'
    ).get(guild.id, user.id, 'open');

    if (existing) {
        const ch = guild.channels.cache.get(existing.channel_id);
        return safeReply(interaction, {
            embeds: [warnEmbed('لديك تيكيت مفتوح', `تيكيتك: ${ch ? `<#${ch.id}>` : 'تم حذفه'}`)]
        });
    }

    db.prepare('UPDATE ticket_config SET ticket_count = ticket_count + 1 WHERE guild_id=?').run(guild.id);
    const num  = getConfig(guild.id).ticket_count;
    const name = `ticket-${String(num).padStart(4, '0')}`;

    const perms = [
        { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
        {
            id: user.id,
            allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.ReadMessageHistory,
                PermissionFlagsBits.AttachFiles,
            ]
        },
    ];

    if (config.support_role_id) {
        perms.push({
            id: config.support_role_id,
            allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.ReadMessageHistory,
                PermissionFlagsBits.ManageMessages,
                PermissionFlagsBits.AttachFiles,
            ]
        });
    }

    let ticketCh;
    try {
        ticketCh = await guild.channels.create({
            name,
            type: ChannelType.GuildText,
            parent: config.category_id ?? null,
            permissionOverwrites: perms,
            topic: `تيكيت ${user.username} | ${CAT_LABELS[category]} | #${num}`,
        });
    } catch (err) {
        return safeReply(interaction, { embeds: [errorEmbed('فشل إنشاء التيكيت', err.message)] });
    }

    const createdAt = nowStr();
    db.prepare(`
        INSERT INTO tickets (guild_id,channel_id,user_id,ticket_number,subject,category,status,created_at)
        VALUES (?,?,?,?,?,?,?,?)
    `).run(guild.id, ticketCh.id, user.id, num, subject, category, 'open', createdAt);

    const embed = makeEmbed({
        title: `🎫 تيكيت #${num} — ${CAT_LABELS[category]}`,
        description:
            `مرحباً ${user}!\n\n` +
            `**📋 موضوعك:**\n${subject}\n\n` +
            `سيرد عليك فريق الدعم قريباً.`,
        color: COLOR_DARK,
        user,
    });
    embed.addFields(
        { name: '📁 التصنيف', value: CAT_LABELS[category],   inline: true },
        { name: '🔢 الرقم',   value: `#${num}`,              inline: true },
        { name: '📅 التاريخ', value: createdAt.slice(0, 10), inline: true },
    );

    await ticketCh.send({
        content: config.support_role_id ? `<@&${config.support_role_id}>` : '',
        embeds: [embed],
        components: buildTicketControls(ticketCh.id),
    });

    await safeReply(interaction, {
        embeds: [successEmbed('تم فتح التيكيت!', `تيكيتك: <#${ticketCh.id}>`, user)]
    });

    await sendLog(guild, config, makeEmbed({
        title: '🎫 تيكيت جديد',
        description: `**المستخدم:** ${user}\n**الشانل:** <#${ticketCh.id}>\n**الموضوع:** ${subject.slice(0, 200)}`,
        color: COLOR_SUCCESS,
        footer: `#${num}`,
    }));
}

// ══════════════════════════════════════════
//         ACTION FUNCTIONS
// ══════════════════════════════════════════
async function doClose(interaction, channelId, reason = '') {
    const guild   = interaction.guild;
    const user    = interaction.user;
    const config  = getConfig(guild.id);
    const ticket  = getTicketByChannel(channelId);
    const channel = guild.channels.cache.get(channelId);

    if (!ticket || !channel) {
        return safeReply(interaction, { embeds: [errorEmbed('التيكيت غير موجود.')] });
    }

    const member  = await guild.members.fetch(user.id).catch(() => null);
    const isOwner = ticket.user_id === user.id;
    if (!isOwner && !isSupport(member, config)) {
        return safeReply(interaction, { embeds: [errorEmbed('لا يوجد صلاحية لإغلاق هذا التيكيت.')] });
    }

    const closedAt = nowStr();
    db.prepare('UPDATE tickets SET status=?, closed_at=? WHERE channel_id=?')
      .run('closed', closedAt, channelId);

    const closeEmbed = makeEmbed({
        title: '🔒 تم إغلاق التيكيت',
        description:
            `**أُغلق بواسطة:** ${user}\n` +
            (reason ? `**السبب:** ${reason}\n` : '') +
            `**الوقت:** ${closedAt}`,
        color: COLOR_ERROR,
    });

    if (config?.close_action === 'delete') {
        await channel.send({ embeds: [closeEmbed] });
        await safeReply(interaction, { embeds: [warnEmbed('سيُحذف التيكيت خلال 5 ثوانٍ...')] });
        setTimeout(async () => {
            try {
                db.prepare('DELETE FROM tickets WHERE channel_id=?').run(channelId);
                db.prepare('DELETE FROM ticket_messages WHERE channel_id=?').run(channelId);
                await channel.delete();
            } catch (_) {}
        }, 5000);
    } else {
        try {
            await channel.permissionOverwrites.delete(ticket.user_id);
            if (!channel.name.startsWith('closed-')) {
                await channel.setName(`closed-${channel.name}`);
            }
        } catch (_) {}
        await channel.send({ embeds: [closeEmbed], components: buildClosedControls(channelId) });
        await safeReply(interaction, { embeds: [successEmbed('تم الإغلاق!', '', user)] });
    }

    await sendLog(guild, config, makeEmbed({
        title: '🔒 إغلاق تيكيت',
        description: `**#${ticket.ticket_number}** — بواسطة ${user}\n${reason ? `**السبب:** ${reason}` : ''}`,
        color: COLOR_WARN,
    }));
}

async function doReopen(interaction, channelId) {
    const guild   = interaction.guild;
    const user    = interaction.user;
    const config  = getConfig(guild.id);
    const member  = await guild.members.fetch(user.id).catch(() => null);
    const ticket  = getTicketByChannel(channelId);
    const channel = guild.channels.cache.get(channelId);

    if (!isSupport(member, config)) {
        return safeReply(interaction, { embeds: [errorEmbed('لا يوجد صلاحية.')] });
    }
    if (!ticket || !channel) {
        return safeReply(interaction, { embeds: [errorEmbed('التيكيت غير موجود.')] });
    }

    db.prepare('UPDATE tickets SET status=?, closed_at=NULL WHERE channel_id=?').run('open', channelId);

    try {
        await channel.permissionOverwrites.create(ticket.user_id, {
            ViewChannel: true, SendMessages: true, ReadMessageHistory: true,
        });
        if (channel.name.startsWith('closed-')) {
            await channel.setName(channel.name.replace('closed-', ''));
        }
    } catch (_) {}

    await channel.send({
        embeds: [successEmbed('تم إعادة فتح التيكيت!', `أعاد <@${user.id}> فتح هذا التيكيت.`)],
        components: buildTicketControls(channelId),
    });

    await safeReply(interaction, { embeds: [successEmbed('تم!', '', user)] });
}

async function doDelete(interaction, channelId) {
    const guild  = interaction.guild;
    const user   = interaction.user;
    const config = getConfig(guild.id);
    const member = await guild.members.fetch(user.id).catch(() => null);

    if (!isSupport(member, config)) {
        return safeReply(interaction, { embeds: [errorEmbed('لا يوجد صلاحية.')] });
    }

    const channel = guild.channels.cache.get(channelId);
    if (!channel) {
        return safeReply(interaction, { embeds: [errorEmbed('الشانل غير موجود.')] });
    }

    await safeReply(interaction, { embeds: [warnEmbed('سيُحذف التيكيت خلال 3 ثوانٍ...')] });

    setTimeout(async () => {
        try {
            db.prepare('DELETE FROM tickets WHERE channel_id=?').run(channelId);
            db.prepare('DELETE FROM ticket_messages WHERE channel_id=?').run(channelId);
            await channel.delete();
        } catch (_) {}
    }, 3000);
}

async function doClaim(interaction, channelId) {
    const guild   = interaction.guild;
    const user    = interaction.user;
    const config  = getConfig(guild.id);
    const member  = await guild.members.fetch(user.id).catch(() => null);
    const ticket  = getTicketByChannel(channelId);
    const channel = guild.channels.cache.get(channelId);

    if (!ticket || !channel) {
        return safeReply(interaction, { embeds: [errorEmbed('التيكيت غير موجود.')] });
    }

    // ✅ فحص الصلاحية أولاً قبل أي شيء
    if (!isSupport(member, config)) {
        return safeReply(interaction, {
            embeds: [errorEmbed('لا يوجد صلاحية', 'هذا الزر لفريق الدعم فقط.')]
        });
    }

    if (ticket.claimed_by) {
        const c = guild.members.cache.get(ticket.claimed_by);
        return safeReply(interaction, {
            embeds: [warnEmbed('مطالب به بالفعل', `يتعامل معه ${c ? `<@${c.id}>` : 'شخص آخر'}`)]
        });
    }

    db.prepare('UPDATE tickets SET claimed_by=? WHERE channel_id=?').run(user.id, channelId);
    await channel.send({
        embeds: [successEmbed('تم المطالبة!', `<@${user.id}> يتعامل مع هذا التيكيت الآن.`)]
    });

    try {
        await interaction.message?.edit({ components: buildTicketControls(channelId, true) });
    } catch (_) {}

    await safeReply(interaction, { embeds: [successEmbed('تم!', '', user)] });
}

async function doUnclaim(interaction, channelId) {
    const guild  = interaction.guild;
    const user   = interaction.user;
    const config = getConfig(guild.id);
    const ticket = getTicketByChannel(channelId);

    if (!ticket) {
        return safeReply(interaction, { embeds: [errorEmbed('التيكيت غير موجود.')] });
    }

    if (ticket.claimed_by !== user.id) {
        const member = await guild.members.fetch(user.id).catch(() => null);
        if (!isSupport(member, config)) {
            return safeReply(interaction, { embeds: [errorEmbed('لا يوجد صلاحية.')] });
        }
    }

    db.prepare('UPDATE tickets SET claimed_by=NULL WHERE channel_id=?').run(channelId);

    const channel = guild.channels.cache.get(channelId);
    if (channel) {
        await channel.send({
            embeds: [infoEmbed('إلغاء المطالبة', `أُلغيت مطالبة <@${user.id}>.`)]
        });
        try {
            await interaction.message?.edit({ components: buildTicketControls(channelId, false) });
        } catch (_) {}
    }

    await safeReply(interaction, { embeds: [successEmbed('تم!', '', user)] });
}

// ══════════════════════════════════════════
//    PANEL DISPLAY FUNCTIONS
// ══════════════════════════════════════════
async function showUserPanel(interaction) {
    const embed = makeEmbed({
        title: '🎫 لوحة التيكيتات',
        description:
            '**مرحباً!** اختر ما تريد:\n\n' +
            '**🎫 فتح تيكيت** — فتح طلب دعم جديد\n' +
            '**📋 تيكيتاتي** — عرض تيكيتاتك السابقة\n' +
            '**🔒 إغلاق التيكيت** — إغلاق التيكيت الحالي\n' +
            '**❓ طلب إغلاق** — إرسال طلب تأكيد الإغلاق',
        color: COLOR_PURPLE,
        user: interaction.user,
    });
    if (interaction.guild.iconURL()) embed.setThumbnail(interaction.guild.iconURL());

    await safeReply(interaction, {
        embeds: [embed],
        components: buildUserPanelRows()
    });
}

async function showManagePanel(interaction) {
    const guild  = interaction.guild;
    const user   = interaction.user;
    const config = getConfig(guild.id);
    const member = await guild.members.fetch(user.id).catch(() => null);

    if (!isSupport(member, config)) {
        return safeReply(interaction, {
            embeds: [errorEmbed('هذه اللوحة لفريق الدعم فقط.')]
        });
    }

    if (!isInTicket(interaction.channel)) {
        return safeReply(interaction, {
            embeds: [errorEmbed('يجب أن تكون داخل تيكيت لاستخدام هذه اللوحة.')]
        });
    }

    const channelId = interaction.channel.id;
    const ticket    = getTicketByChannel(channelId);
    const isClaimed = !!ticket?.claimed_by;

    const embed = makeEmbed({
        title: '⚙️ لوحة إدارة التيكيت',
        description:
            `**التيكيت:** #${ticket?.ticket_number ?? '—'}\n` +
            `**المستخدم:** <@${ticket?.user_id ?? '—'}>\n` +
            `**التصنيف:** ${CAT_LABELS[ticket?.category] ?? '—'}\n` +
            `**الحالة:** ${ticket?.status === 'open' ? '🟢 مفتوح' : '🔴 مغلق'}\n` +
            `**مطالب به:** ${isClaimed ? `<@${ticket.claimed_by}>` : '—'}`,
        color: COLOR_INFO,
        user,
    });

    await safeReply(interaction, {
        embeds: [embed],
        components: buildManagePanelRows(channelId, isClaimed)
    });
}

async function showAdminPanel(interaction) {
    const user  = interaction.user;

    const embed = makeEmbed({
        title: '🔧 لوحة تحكم الأدمن',
        description:
            '**⚙️ الإعداد** — إعداد الكاتيجوري، اللوغ، رول الدعم\n' +
            '**📨 إرسال البانيل** — إرسال بانيل التيكيتات في القناة الحالية\n' +
            '**➕ إضافة رول دعم** — إضافة رول لفريق الدعم\n' +
            '**➖ إزالة رول دعم** — إزالة رول من فريق الدعم\n' +
            '**🚫 حظر مستخدم** — منع مستخدم من فتح تيكيتات\n' +
            '**✅ رفع حظر** — السماح للمستخدم بفتح تيكيتات',
        color: COLOR_WARN,
        user,
        footer: 'Admin Only',
    });

    await safeReply(interaction, {
        embeds: [embed],
        components: buildAdminPanelRows()
    });
}

async function showStatsPanel(interaction) {
    const embed = makeEmbed({
        title: '📊 لوحة الإحصائيات',
        description:
            '**📊 نظرة عامة** — إحصائيات عامة عن التيكيتات\n' +
            '**📋 كل التيكيتات** — عرض آخر 15 تيكيت\n' +
            '**🟢 المفتوحة** — التيكيتات المفتوحة فقط\n' +
            '**🔴 المغلقة** — التيكيتات المغلقة فقط\n' +
            '**🚫 المحظورون** — قائمة المحظورين',
        color: COLOR_INFO,
        user: interaction.user,
    });

    await safeReply(interaction, {
        embeds: [embed],
        components: buildStatsPanelRows()
    });
}

// ══════════════════════════════════════════
//         COMPONENT INTERACTION ROUTER
// ══════════════════════════════════════════
async function handleComponentInteraction(interaction) {

    // ✅ تأكد إن الـ customId بتاعنا فقط
    const customId = interaction.customId ?? '';
    if (!customId.startsWith('tk_')) return;

    try {
        // ── Modal Submit ──
        if (interaction.isModalSubmit()) {
            const colonIdx = customId.indexOf(':');
            const base     = colonIdx >= 0 ? customId.slice(0, colonIdx) : customId;
            const param    = colonIdx >= 0 ? customId.slice(colonIdx + 1) : null;

            if (base === 'tk_modal_open') {
                await interaction.deferReply({ flags: 64 });
                const subject = interaction.fields.getTextInputValue('tk_input_subject').trim();
                return await createTicket(interaction, subject, param ?? 'general');
            }

            if (base === 'tk_modal_close') {
                await interaction.deferReply({ flags: 64 });
                const reason = interaction.fields.getTextInputValue('tk_input_close_reason')?.trim() ?? '';
                return await doClose(interaction, param, reason);
            }

            if (base === 'tk_modal_close_panel') {
                await interaction.deferReply({ flags: 64 });
                const reason = interaction.fields.getTextInputValue('tk_input_close_reason')?.trim() ?? '';
                return await doClose(interaction, interaction.channel.id, reason);
            }

            if (base === 'tk_modal_rename') {
                await interaction.deferReply({ flags: 64 });
                const newName = interaction.fields.getTextInputValue('tk_input_rename').trim();
                const channel = interaction.guild.channels.cache.get(param);
                if (!channel) return safeReply(interaction, { embeds: [errorEmbed('الشانل غير موجود.')] });
                await channel.setName(newName);
                return safeReply(interaction, {
                    embeds: [successEmbed('تم تغيير الاسم!', `**${newName}**`, interaction.user)]
                });
            }

            if (base === 'tk_modal_add') {
                await interaction.deferReply({ flags: 64 });
                const userId  = interaction.fields.getTextInputValue('tk_input_user_id').trim();
                const channel = interaction.guild.channels.cache.get(param);
                if (!channel) return safeReply(interaction, { embeds: [errorEmbed('الشانل غير موجود.')] });
                let target;
                try { target = await interaction.guild.members.fetch(userId); } catch (_) {
                    return safeReply(interaction, { embeds: [errorEmbed('العضو غير موجود.')] });
                }
                await channel.permissionOverwrites.create(target.id, {
                    ViewChannel: true, SendMessages: true, ReadMessageHistory: true,
                });
                await channel.send({ embeds: [infoEmbed('تمت الإضافة', `${target} انضم للتيكيت.`)] });
                return safeReply(interaction, { embeds: [successEmbed('تمت الإضافة!', '', interaction.user)] });
            }

            if (base === 'tk_modal_remove') {
                await interaction.deferReply({ flags: 64 });
                const userId  = interaction.fields.getTextInputValue('tk_input_user_id').trim();
                const channel = interaction.guild.channels.cache.get(param);
                const ticket  = getTicketByChannel(param);
                if (!channel) return safeReply(interaction, { embeds: [errorEmbed('الشانل غير موجود.')] });
                if (ticket?.user_id === userId) {
                    return safeReply(interaction, { embeds: [warnEmbed('لا يمكن إزالة صاحب التيكيت.')] });
                }
                await channel.permissionOverwrites.delete(userId);
                await channel.send({ embeds: [infoEmbed('تمت الإزالة', `<@${userId}> أُزيل من التيكيت.`)] });
                return safeReply(interaction, { embeds: [successEmbed('تمت الإزالة!', '', interaction.user)] });
            }

            if (base === 'tk_modal_setup') {
                await interaction.deferReply({ flags: 64 });
                const guild       = interaction.guild;
                const user        = interaction.user;
                const categoryId  = interaction.fields.getTextInputValue('tk_setup_category_id').trim();
                const logId       = interaction.fields.getTextInputValue('tk_setup_log_id').trim();
                const roleId      = interaction.fields.getTextInputValue('tk_setup_role_id').trim() || null;
                const closeAction = interaction.fields.getTextInputValue('tk_setup_close_action').trim().toLowerCase();
                const validAction = closeAction === 'delete' ? 'delete' : 'archive';

                const existing = getConfig(guild.id);
                if (existing) {
                    db.prepare(`
                        UPDATE ticket_config
                        SET category_id=?, log_channel_id=?, support_role_id=?, close_action=?
                        WHERE guild_id=?
                    `).run(categoryId, logId, roleId, validAction, guild.id);
                } else {
                    db.prepare(`
                        INSERT INTO ticket_config (guild_id, category_id, log_channel_id, support_role_id, close_action)
                        VALUES (?,?,?,?,?)
                    `).run(guild.id, categoryId, logId, roleId, validAction);
                }

                const embed = successEmbed('تم الإعداد!', '', user);
                embed.addFields(
                    { name: '📁 الكاتيجوري',    value: `<#${categoryId}>`,                               inline: true },
                    { name: '📋 قناة اللوغ',    value: `<#${logId}>`,                                    inline: true },
                    { name: '👮 رول الدعم',      value: roleId ? `<@&${roleId}>` : '—',                  inline: true },
                    { name: '🔒 إجراء الإغلاق', value: validAction === 'archive' ? '📦 أرشفة' : '🗑️ حذف', inline: true },
                );
                return safeReply(interaction, { embeds: [embed] });
            }

            if (base === 'tk_modal_panel_title') {
                const guild  = interaction.guild;
                const user   = interaction.user;
                const config = getConfig(guild.id);

                if (!config) {
                    return safeReply(interaction, {
                        embeds: [errorEmbed('شغّل /ticket-admin وافتح لوحة الإعداد أولاً.')]
                    });
                }

                const title = interaction.fields.getTextInputValue('tk_panel_title').trim() || '🎫 نظام التيكيتات';
                const panelEmbed = makeEmbed({
                    title,
                    description:
                        '**مرحباً بك في نظام الدعم!**\n\n' +
                        'اضغط على **🎫 فتح تيكيت** لفتح طلب دعم جديد.\n\n' +
                        '**📌 التصنيفات المتاحة:**\n' +
                        '🛠️ دعم تقني  •  💳 فواتير  •  🚨 بلاغ  •  🤝 شراكة  •  📋 أخرى',
                    color: COLOR_PURPLE,
                    footer: `${guild.name} • Support System`,
                });
                if (guild.iconURL()) panelEmbed.setThumbnail(guild.iconURL());

                const panelComponents = [
                    new ActionRowBuilder().addComponents(
                        new ButtonBuilder()
                            .setCustomId('tk_open_select')
                            .setLabel('🎫 فتح تيكيت')
                            .setStyle(ButtonStyle.Primary),
                        new ButtonBuilder()
                            .setCustomId('tk_my_tickets')
                            .setLabel('📋 تيكيتاتي')
                            .setStyle(ButtonStyle.Secondary),
                    )
                ];

                await interaction.channel.send({ embeds: [panelEmbed], components: panelComponents });
                return safeReply(interaction, {
                    embeds: [successEmbed('تم إرسال البانيل!', `في <#${interaction.channel.id}>`, user)]
                });
            }

            if (base === 'tk_modal_team') {
                await interaction.deferReply({ flags: 64 });
                const guild  = interaction.guild;
                const user   = interaction.user;
                const action = param;
                const roleId = interaction.fields.getTextInputValue('tk_team_role_id').trim();

                let role;
                try { role = await guild.roles.fetch(roleId); } catch (_) {}
                if (!role) return safeReply(interaction, { embeds: [errorEmbed('الرول غير موجود.')] });

                if (action === 'add') {
                    db.prepare('INSERT OR REPLACE INTO support_teams (guild_id, role_id) VALUES (?,?)').run(guild.id, roleId);
                    return safeReply(interaction, {
                        embeds: [successEmbed('تمت الإضافة!', `<@&${roleId}> أصبح جزءاً من فريق الدعم.`, user)]
                    });
                }
                if (action === 'remove') {
                    db.prepare('DELETE FROM support_teams WHERE guild_id=? AND role_id=?').run(guild.id, roleId);
                    return safeReply(interaction, {
                        embeds: [successEmbed('تمت الإزالة!', `<@&${roleId}> أُزيل من فريق الدعم.`, user)]
                    });
                }
            }

            if (base === 'tk_modal_bl') {
                await interaction.deferReply({ flags: 64 });
                const guild  = interaction.guild;
                const user   = interaction.user;
                const action = param;
                const userId = interaction.fields.getTextInputValue('tk_bl_user_id').trim();

                let target;
                try { target = await guild.members.fetch(userId); } catch (_) {}
                if (!target) return safeReply(interaction, { embeds: [errorEmbed('العضو غير موجود.')] });

                if (action === 'ban') {
                    const reason = interaction.fields.getTextInputValue('tk_bl_reason')?.trim() ?? 'غير محدد';
                    db.prepare('INSERT OR REPLACE INTO ticket_blacklist (guild_id, user_id, reason, added_at) VALUES (?,?,?,?)')
                      .run(guild.id, userId, reason, nowStr());
                    return safeReply(interaction, {
                        embeds: [successEmbed('تم الحظر!', `<@${userId}> لا يمكنه فتح تيكيتات.\n**السبب:** ${reason}`, user)]
                    });
                }
                if (action === 'unban') {
                    const bl = db.prepare('SELECT 1 FROM ticket_blacklist WHERE guild_id=? AND user_id=?').get(guild.id, userId);
                    if (!bl) return safeReply(interaction, { embeds: [warnEmbed('المستخدم ليس محظوراً.')] });
                    db.prepare('DELETE FROM ticket_blacklist WHERE guild_id=? AND user_id=?').run(guild.id, userId);
                    return safeReply(interaction, {
                        embeds: [successEmbed('تم رفع الحظر!', `<@${userId}> يمكنه فتح تيكيتات الآن.`, user)]
                    });
                }
            }

            if (base === 'tk_modal_transfer') {
                await interaction.deferReply({ flags: 64 });
                const guild     = interaction.guild;
                const user      = interaction.user;
                const config    = getConfig(guild.id);
                const channelId = param;
                const userId    = interaction.fields.getTextInputValue('tk_transfer_user_id').trim();

                let targetMember;
                try { targetMember = await guild.members.fetch(userId); } catch (_) {}
                if (!targetMember) {
                    return safeReply(interaction, { embeds: [errorEmbed('العضو غير موجود.')] });
                }
                if (!isSupport(targetMember, config)) {
                    return safeReply(interaction, { embeds: [errorEmbed('العضو ليس في فريق الدعم.')] });
                }

                db.prepare('UPDATE tickets SET claimed_by=? WHERE channel_id=?').run(targetMember.id, channelId);

                const channel = guild.channels.cache.get(channelId);
                if (channel) {
                    await channel.send({
                        embeds: [infoEmbed('تم نقل التيكيت', `نُقل من ${user} إلى ${targetMember}.`)]
                    });
                }
                return safeReply(interaction, {
                    embeds: [successEmbed('تم النقل!', `التيكيت الآن عند ${targetMember}`, user)]
                });
            }

            return;
        }

        // ── Buttons ──
        if (interaction.isButton()) {
            const colonIdx = customId.indexOf(':');
            const base     = colonIdx >= 0 ? customId.slice(0, colonIdx) : customId;
            const param    = colonIdx >= 0 ? customId.slice(colonIdx + 1) : null;

            if (base === 'tk_open_select') {
                return interaction.reply({
                    embeds: [infoEmbed('اختر نوع التيكيت')],
                    components: buildCategorySelect(),
                    flags: 64
                });
            }

            if (base === 'tk_my_tickets') {
                await interaction.deferReply({ flags: 64 });
                const rows = db.prepare(
                    'SELECT * FROM tickets WHERE guild_id=? AND user_id=? ORDER BY id DESC LIMIT 10'
                ).all(interaction.guild.id, interaction.user.id);

                if (!rows.length) {
                    return safeReply(interaction, {
                        embeds: [infoEmbed('لا يوجد تيكيتات', 'لم تفتح أي تيكيت بعد.')]
                    });
                }

                const embed = infoEmbed('تيكيتاتي', '', interaction.user);
                for (const t of rows) {
                    const ch = interaction.guild.channels.cache.get(t.channel_id);
                    embed.addFields({
                        name: `${t.status === 'open' ? '🟢' : '🔴'} #${t.ticket_number} — ${CAT_LABELS[t.category] ?? t.category}`,
                        value:
                            `**الشانل:** ${ch ? `<#${ch.id}>` : 'محذوف'}\n` +
                            `**التاريخ:** ${(t.created_at ?? '').slice(0, 10)}`,
                        inline: true,
                    });
                }
                return safeReply(interaction, { embeds: [embed] });
            }

            if (base === 'tk_close_btn') {
                if (!isInTicket(interaction.channel)) {
                    return interaction.reply({
                        embeds: [errorEmbed('يجب أن تكون داخل تيكيت لإغلاقه.')],
                        flags: 64
                    });
                }
                return interaction.showModal(
                    new ModalBuilder()
                        .setCustomId('tk_modal_close_panel')
                        .setTitle('🔒 إغلاق التيكيت')
                        .addComponents(
                            new ActionRowBuilder().addComponents(
                                new TextInputBuilder()
                                    .setCustomId('tk_input_close_reason')
                                    .setLabel('سبب الإغلاق (اختياري)')
                                    .setStyle(TextInputStyle.Paragraph)
                                    .setRequired(false)
                                    .setMaxLength(500)
                            )
                        )
                );
            }

            if (base === 'tk_closerequest_btn') {
                if (!isInTicket(interaction.channel)) {
                    return interaction.reply({
                        embeds: [errorEmbed('يجب أن تكون داخل تيكيت.')],
                        flags: 64
                    });
                }
                const guild  = interaction.guild;
                const user   = interaction.user;
                const config = getConfig(guild.id);
                const member = await guild.members.fetch(user.id).catch(() => null);

                if (!isSupport(member, config)) {
                    return interaction.reply({
                        embeds: [errorEmbed('هذا الزر لفريق الدعم فقط.')],
                        flags: 64
                    });
                }

                const ticket    = getTicketByChannel(interaction.channel.id);
                const channelId = interaction.channel.id;

                await interaction.reply({
                    content: `<@${ticket.user_id}>`,
                    embeds: [makeEmbed({
                        title: '❓ طلب إغلاق التيكيت',
                        description:
                            `مرحباً <@${ticket.user_id}>!\n\nهل اتحلت مشكلتك؟`,
                        color: COLOR_WARN,
                    })],
                    components: buildCloseRequestControls(channelId),
                });
                return;
            }

            if (base === 'tk_close') {
                return interaction.showModal(
                    new ModalBuilder()
                        .setCustomId(`tk_modal_close:${param}`)
                        .setTitle('🔒 إغلاق التيكيت')
                        .addComponents(
                            new ActionRowBuilder().addComponents(
                                new TextInputBuilder()
                                    .setCustomId('tk_input_close_reason')
                                    .setLabel('سبب الإغلاق (اختياري)')
                                    .setStyle(TextInputStyle.Paragraph)
                                    .setRequired(false)
                                    .setMaxLength(500)
                            )
                        )
                );
            }

            if (base === 'tk_claim') {
                // ✅ deferReply فوراً بدون انتظار
                await interaction.deferReply({ flags: 64 });
                return await doClaim(interaction, param);
            }

            if (base === 'tk_unclaim') {
                await interaction.deferReply({ flags: 64 });
                return await doUnclaim(interaction, param);
            }

            if (base === 'tk_reopen') {
                await interaction.deferReply({ flags: 64 });
                return await doReopen(interaction, param);
            }

            if (base === 'tk_delete') {
                await interaction.deferReply({ flags: 64 });
                return await doDelete(interaction, param);
            }

            if (base === 'tk_add_user') {
                return interaction.showModal(
                    new ModalBuilder()
                        .setCustomId(`tk_modal_add:${param}`)
                        .setTitle('➕ إضافة عضو للتيكيت')
                        .addComponents(
                            new ActionRowBuilder().addComponents(
                                new TextInputBuilder()
                                    .setCustomId('tk_input_user_id')
                                    .setLabel('ID العضو')
                                    .setPlaceholder('123456789012345678')
                                    .setStyle(TextInputStyle.Short)
                                    .setMinLength(17).setMaxLength(20)
                            )
                        )
                );
            }

            if (base === 'tk_remove_user') {
                return interaction.showModal(
                    new ModalBuilder()
                        .setCustomId(`tk_modal_remove:${param}`)
                        .setTitle('➖ إزالة عضو من التيكيت')
                        .addComponents(
                            new ActionRowBuilder().addComponents(
                                new TextInputBuilder()
                                    .setCustomId('tk_input_user_id')
                                    .setLabel('ID العضو')
                                    .setPlaceholder('123456789012345678')
                                    .setStyle(TextInputStyle.Short)
                                    .setMinLength(17).setMaxLength(20)
                            )
                        )
                );
            }

            if (base === 'tk_rename') {
                return interaction.showModal(
                    new ModalBuilder()
                        .setCustomId(`tk_modal_rename:${param}`)
                        .setTitle('✏️ إعادة تسمية التيكيت')
                        .addComponents(
                            new ActionRowBuilder().addComponents(
                                new TextInputBuilder()
                                    .setCustomId('tk_input_rename')
                                    .setLabel('الاسم الجديد')
                                    .setStyle(TextInputStyle.Short)
                                    .setMinLength(1).setMaxLength(50)
                            )
                        )
                );
            }

            if (base === 'tk_transfer') {
                return interaction.showModal(buildTransferModal(param));
            }

            if (base === 'tk_cr_yes') {
                await interaction.deferReply({ flags: 64 });
                return await doClose(interaction, param, 'المستخدم أكد أن المشكلة اتحلت ✅');
            }

            if (base === 'tk_cr_no') {
                return interaction.reply({
                    embeds: [infoEmbed('حسناً!', 'سيبقى التيكيت مفتوحاً، يُرجى توضيح مشكلتك.')],
                    flags: 64
                });
            }

            // ── أزرار الأدمن ──
            if (base === 'tk_admin_setup')       return interaction.showModal(buildSetupModal());
            if (base === 'tk_admin_panel')       return interaction.showModal(buildPanelTitleModal());
            if (base === 'tk_admin_team_add')    return interaction.showModal(buildTeamRoleModal('add'));
            if (base === 'tk_admin_team_remove') return interaction.showModal(buildTeamRoleModal('remove'));
            if (base === 'tk_admin_bl_ban')      return interaction.showModal(buildBlacklistModal('ban'));
            if (base === 'tk_admin_bl_unban')    return interaction.showModal(buildBlacklistModal('unban'));

            // ── أزرار الإحصائيات ──
            if (base === 'tk_stats_overview') {
                await interaction.deferReply({ flags: 64 });
                const guildId = interaction.guild.id;
                const config  = getConfig(guildId);
                const total   = db.prepare('SELECT COUNT(*) as c FROM tickets WHERE guild_id=?').get(guildId).c;
                const open    = db.prepare('SELECT COUNT(*) as c FROM tickets WHERE guild_id=? AND status=?').get(guildId, 'open').c;
                const closed  = db.prepare('SELECT COUNT(*) as c FROM tickets WHERE guild_id=? AND status=?').get(guildId, 'closed').c;
                const claimed = db.prepare('SELECT COUNT(*) as c FROM tickets WHERE guild_id=? AND claimed_by IS NOT NULL AND status=?').get(guildId, 'open').c;
                const blCount = db.prepare('SELECT COUNT(*) as c FROM ticket_blacklist WHERE guild_id=?').get(guildId).c;
                const teams   = db.prepare('SELECT COUNT(*) as c FROM support_teams WHERE guild_id=?').get(guildId).c;

                const embed = makeEmbed({ title: '📊 إحصائيات التيكيتات', color: COLOR_PURPLE, user: interaction.user });
                embed.addFields(
                    { name: '📊 الإجمالي',       value: String(total),   inline: true },
                    { name: '🟢 مفتوحة',         value: String(open),    inline: true },
                    { name: '🔴 مغلقة',          value: String(closed),  inline: true },
                    { name: '🙋 مطالب بها',      value: String(claimed), inline: true },
                    { name: '🚫 محظورون',        value: String(blCount), inline: true },
                    { name: '👥 فرق الدعم',      value: String(teams),   inline: true },
                    { name: '⚙️ إجراء الإغلاق',  value: config?.close_action === 'delete' ? '🗑️ حذف' : '📦 أرشفة', inline: true },
                    { name: '📁 الكاتيجوري',     value: config?.category_id ? `<#${config.category_id}>` : '—',     inline: true },
                    { name: '📋 قناة اللوغ',     value: config?.log_channel_id ? `<#${config.log_channel_id}>` : '—', inline: true },
                );
                return safeReply(interaction, { embeds: [embed] });
            }

            if (
                base === 'tk_stats_list_all'    ||
                base === 'tk_stats_list_open'   ||
                base === 'tk_stats_list_closed'
            ) {
                await interaction.deferReply({ flags: 64 });
                const guildId = interaction.guild.id;
                const filter  = base === 'tk_stats_list_open'
                    ? 'open'
                    : base === 'tk_stats_list_closed'
                        ? 'closed'
                        : 'all';

                let query  = 'SELECT * FROM tickets WHERE guild_id=?';
                const args = [guildId];
                if (filter !== 'all') { query += ' AND status=?'; args.push(filter); }
                query += ' ORDER BY id DESC LIMIT 15';

                const rows = db.prepare(query).all(...args);
                if (!rows.length) {
                    return safeReply(interaction, { embeds: [infoEmbed('لا توجد تيكيتات')] });
                }

                const embed = infoEmbed(`قائمة التيكيتات (${rows.length})`, '', interaction.user);
                for (const t of rows) {
                    const ch      = interaction.guild.channels.cache.get(t.channel_id);
                    const claimed = t.claimed_by ? `👤 <@${t.claimed_by}>` : '—';
                    embed.addFields({
                        name: `${t.status === 'open' ? '🟢' : '🔴'} #${t.ticket_number} — ${CAT_LABELS[t.category] ?? t.category}`,
                        value:
                            `**الشانل:** ${ch ? `<#${ch.id}>` : 'محذوف'}\n` +
                            `**المستخدم:** <@${t.user_id}>\n` +
                            `**مطالب به:** ${claimed}\n` +
                            `**التاريخ:** ${(t.created_at ?? '').slice(0, 10)}`,
                        inline: true,
                    });
                }
                return safeReply(interaction, { embeds: [embed] });
            }

            if (base === 'tk_stats_blacklist') {
                await interaction.deferReply({ flags: 64 });
                const rows = db.prepare(
                    'SELECT * FROM ticket_blacklist WHERE guild_id=? ORDER BY added_at DESC'
                ).all(interaction.guild.id);

                if (!rows.length) {
                    return safeReply(interaction, { embeds: [infoEmbed('قائمة المحظورين فارغة')] });
                }

                const embed = makeEmbed({
                    title: `🚫 المحظورون (${rows.length})`,
                    color: COLOR_ERROR,
                    user: interaction.user
                });
                for (const r of rows.slice(0, 10)) {
                    embed.addFields({
                        name: `<@${r.user_id}>`,
                        value: `**السبب:** ${r.reason ?? '—'}\n**التاريخ:** ${(r.added_at ?? '').slice(0, 10)}`,
                        inline: true,
                    });
                }
                if (rows.length > 10) embed.setFooter({ text: `يُعرض 10 من أصل ${rows.length}` });
                return safeReply(interaction, { embeds: [embed] });
            }

            return;
        }

        // ── Select Menus ──
        if (interaction.isAnySelectMenu()) {
            if (customId === 'tk_cat_select') {
                const cat = interaction.values[0];
                return interaction.showModal(
                    new ModalBuilder()
                        .setCustomId(`tk_modal_open:${cat}`)
                        .setTitle('🎫 فتح تيكيت جديد')
                        .addComponents(
                            new ActionRowBuilder().addComponents(
                                new TextInputBuilder()
                                    .setCustomId('tk_input_subject')
                                    .setLabel('موضوع التيكيت')
                                    .setPlaceholder('اشرح مشكلتك باختصار...')
                                    .setStyle(TextInputStyle.Paragraph)
                                    .setMinLength(10)
                                    .setMaxLength(500)
                            )
                        )
                );
            }
        }

    } catch (err) {
        console.error('  ❌ Tickets Component Error:', err);
        // ✅ تجاهل Unknown interaction في catch
        if (err.code === 10062) return;
        try {
            const payload = { embeds: [errorEmbed('خطأ غير متوقع', err.message)], flags: 64 };
            if (interaction.replied || interaction.deferred) await interaction.followUp(payload);
            else await interaction.reply(payload);
        } catch (_) {}
    }
}

// ══════════════════════════════════════════
//   COMMAND 1: /ticket
// ══════════════════════════════════════════
const ticketUserCmd = {
    data: new SlashCommandBuilder()
        .setName('ticket')
        .setDescription('🎫 لوحة تحكم التيكيتات للمستخدمين'),

    async execute(interaction) {
        await showUserPanel(interaction);
    }
};

// ══════════════════════════════════════════
//   COMMAND 2: /ticket-manage
// ══════════════════════════════════════════
const ticketManageCmd = {
    data: new SlashCommandBuilder()
        .setName('ticket-manage')
        .setDescription('⚙️ لوحة إدارة التيكيت الحالي (فريق الدعم فقط)')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

    async execute(interaction) {
        await showManagePanel(interaction);
    }
};

// ══════════════════════════════════════════
//   COMMAND 3: /ticket-admin
// ══════════════════════════════════════════
const ticketAdminCmd = {
    data: new SlashCommandBuilder()
        .setName('ticket-admin')
        .setDescription('🔧 لوحة تحكم الأدمن — إعداد وإدارة نظام التيكيتات')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

    async execute(interaction) {
        await showAdminPanel(interaction);
    }
};

// ══════════════════════════════════════════
//   COMMAND 4: /ticket-stats
// ══════════════════════════════════════════
const ticketStatsCmd = {
    data: new SlashCommandBuilder()
        .setName('ticket-stats')
        .setDescription('📊 لوحة إحصائيات التيكيتات')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

    async execute(interaction) {
        await showStatsPanel(interaction);
    }
};

// ══════════════════════════════════════════
//              SETUP FUNCTION
// ══════════════════════════════════════════
export async function setup(client) {
    initDb();

    client.slashCommands.set('ticket',        ticketUserCmd);
    client.slashCommands.set('ticket-manage', ticketManageCmd);
    client.slashCommands.set('ticket-admin',  ticketAdminCmd);
    client.slashCommands.set('ticket-stats',  ticketStatsCmd);

    client.on('messageCreate', (message) => {
        if (message.author.bot) return;
        if (!getTicketByChannel(message.channel.id)) return;
        try {
            db.prepare('INSERT INTO ticket_messages (channel_id, author, content, time) VALUES (?,?,?,?)')
              .run(
                message.channel.id,
                message.author.username,
                message.content.slice(0, 2000) || '[مرفق/صورة]',
                nowStr()
              );
        } catch (_) {}
    });

    client.on('componentInteraction', handleComponentInteraction);

    console.log('  ✅ Tickets Cog → loaded');
}