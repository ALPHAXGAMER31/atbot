import {
    Client,
    GatewayIntentBits,
    Collection,
    Events,
    ActivityType,
    EmbedBuilder,
    REST,
    Routes,
} from 'discord.js';
import { readdirSync, existsSync, mkdirSync } from 'fs';
import { join, dirname }                       from 'path';
import { fileURLToPath }                       from 'url';
import { TOKEN, OWNER_IDS, GUILD_ID }         from './config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ════════════════════════════════════════════════
//  💜Developed by iam.alpha, Founder of UltraCodeSpace Group


// ════════════════════════════════════════════════

const SIGNATURE = {
    author : 'iam.alpha',
    group  : 'UltraCodeSpace Group',
    credit : '💜Developed by iam.alpha, Founder of UltraCodeSpace Group',
};

// ════════════════════════════════════════════════
//  🔍 فحص الإعدادات
// ════════════════════════════════════════════════
console.log('═'.repeat(60));
console.log(`💜 ${SIGNATURE.credit}`);
console.log('═'.repeat(60));
console.log('🔍 فحص الإعدادات...');

if (TOKEN) {
    console.log(`✅ TOKEN        → يبدأ بـ: ${TOKEN.slice(0, 20)}...`);
} else {
    console.log('❌ DISCORD_TOKEN غير موجود في .env');
    process.exit(1);
}

if (OWNER_IDS.length) {
    console.log(`✅ OWNER_IDS    → ${OWNER_IDS.join(', ')}`);
} else {
    console.log('⚠️  OWNER_IDS غير موجود - لن يكون هناك أونرز');
}

if (GUILD_ID) {
    console.log(`✅ GUILD_ID     → ${GUILD_ID}`);
} else {
    console.log('⚠️  GUILD_ID غير موجود - المزامنة ستكون عالمية (بطيئة)');
}

console.log('═'.repeat(60));

// ════════════════════════════════════════════════
//  🤖 إنشاء الـ Client
// ════════════════════════════════════════════════
const client = new Client({
    intents: Object.values(GatewayIntentBits)
});

client.commands      = new Collection();
client.slashCommands = new Collection();
client.ownerIds      = new Set(OWNER_IDS);

// ════════════════════════════════════════════════
//  📦 تحميل الـ Cogs
// ════════════════════════════════════════════════
async function loadCogs() {
    console.log('─'.repeat(60));
    console.log('⚙️  جاري تحميل موديولات AT...');
    console.log('─'.repeat(60));

    const cogsPath = join(__dirname, 'cogs');

    if (!existsSync(cogsPath)) {
        console.log('⚠️  مجلد cogs غير موجود، جاري إنشاؤه...');
        mkdirSync(cogsPath, { recursive: true });
    }

    const files = readdirSync(cogsPath)
        .filter(f => f.endsWith('.js') && !f.startsWith('_'))
        .sort();

    let loaded = 0;
    let failed = 0;

    for (const file of files) {
        try {
            const cogPath = join(cogsPath, file);
            const cog     = await import(`file://${cogPath}`);

            if (typeof cog.setup !== 'function') {
                throw new Error('مفيش دالة setup()');
            }

            await cog.setup(client);

            console.log(`  ✅ ${file.padEnd(25)} → تم التحميل`);
            loaded++;

        } catch (err) {
            console.log(`  ❌ ${file.padEnd(25)} → فشل: ${err.message}`);
            failed++;
        }
    }

    console.log('─'.repeat(60));
    console.log(`📦 النتيجة: ✅ ${loaded} نجح | ❌ ${failed} فشل`);
}

// ════════════════════════════════════════════════
//  🔄 مزامنة الأوامر
// ════════════════════════════════════════════════
async function syncCommands(retries = 3) {
    console.log('─'.repeat(60));
    console.log('🔄 جاري مزامنة الأوامر...');

    const seen     = new Set();
    const commands = [];

    for (const [name, cmd] of client.slashCommands) {
        if (seen.has(name)) continue;
        seen.add(name);
        const json = cmd.data?.toJSON?.() ?? cmd.data;
        if (json) commands.push(json);
    }

    if (commands.length === 0) {
        console.log('⚠️  مفيش أوامر للمزامنة');
        console.log('─'.repeat(60));
        return;
    }

    console.log(`📋 الأوامر: ${commands.map(c => c.name).join(', ')}`);

    const rest = new REST({ version: '10' }).setToken(TOKEN);

    try {
        if (GUILD_ID) {
            await rest.put(
                Routes.applicationGuildCommands(client.user.id, GUILD_ID),
                { body: commands }
            );
            console.log(`⚡ تم مزامنة ${commands.length} أمر للسيرفر: ${GUILD_ID}`);
        } else {
            await rest.put(
                Routes.applicationCommands(client.user.id),
                { body: commands }
            );
            console.log(`⚡ تم مزامنة ${commands.length} أمر عالمياً`);
        }

    } catch (err) {
        if (err.status === 429) {
            const wait = (err.retryAfter ?? 30) * 1000;
            console.log(`⚠️  Rate Limit! انتظر ${wait / 1000} ثانية...`);
            await new Promise(r => setTimeout(r, wait));
            if (retries > 0) await syncCommands(retries - 1);
        } else {
            console.log(`❌ فشلت المزامنة: ${err.message}`);
            console.log('📛 التفاصيل:', JSON.stringify(err.rawError ?? {}, null, 2));
        }
    }

    console.log('─'.repeat(60));
}

// ════════════════════════════════════════════════
//  🎯 Events
// ════════════════════════════════════════════════
client.once(Events.ClientReady, async (c) => {
    console.log('═'.repeat(60));
    console.log(`💜 ${SIGNATURE.credit}`);
    console.log('═'.repeat(60));
    console.log('🚀 AT System Online');
    console.log(`👤 البوت      : ${c.user.username} (${c.user.id})`);
    console.log(`📊 السيرفرات  : ${c.guilds.cache.size}`);
    console.log(`👥 المستخدمين : ${c.guilds.cache.reduce((a, g) => a + g.memberCount, 0)}`);
    console.log(`⏱️  Ping       : ${Math.round(c.ws.ping)}ms`);
    console.log('═'.repeat(60));

    await loadCogs();
    await syncCommands();

    c.user.setPresence({
        activities: [{
            name: 'AT Security System 🛡️',
            type: ActivityType.Watching,
        }],
        status: 'online',
    });
});

// ── Slash Commands ──
client.on(Events.InteractionCreate, async (interaction) => {
    if (interaction.isChatInputCommand()) {
        const command = client.slashCommands.get(interaction.commandName);
        if (!command) return;

        try {
            await command.execute(interaction, client);
        } catch (err) {
            console.error(`⚠️  خطأ في '${interaction.commandName}': ${err}`);
            const payload = { content: '❌ حصل خطأ!', ephemeral: true };
            if (interaction.replied || interaction.deferred) {
                await interaction.followUp(payload).catch(() => {});
            } else {
                await interaction.reply(payload).catch(() => {});
            }
        }
        return;
    }

    if (
        interaction.isButton()        ||
        interaction.isModalSubmit()   ||
        interaction.isAnySelectMenu()
    ) {
        client.emit('componentInteraction', interaction);
    }
});

// ── Prefix Commands ──
client.on(Events.MessageCreate, async (message) => {
    if (message.author.bot)               return;
    if (!message.content.startsWith('!')) return;

    const args        = message.content.slice(1).trim().split(/\s+/);
    const commandName = args.shift().toLowerCase();
    const command     = client.commands.get(commandName);
    if (!command) return;

    try {
        await command.execute(message, args, client);
    } catch (err) {
        console.error(`⚠️  خطأ في '${commandName}': ${err}`);
        await message.reply('❌ حصل خطأ!').catch(() => {});
    }
});

// ════════════════════════════════════════════════
//  🔍 أمر !check
// ════════════════════════════════════════════════
client.commands.set('check', {
    execute: async (message, args, client) => {
        const embed = new EmbedBuilder()
            .setTitle('✅ AT Core System')
            .setDescription('النظام يعمل بشكل مثالي!')
            .setColor(0x00FF00)
            .addFields(
                { name: '🤖 البوت',      value: `<@${client.user.id}>`,            inline: true },
                { name: '🌐 السيرفرات', value: String(client.guilds.cache.size),   inline: true },
                { name: '⏱️ Ping',       value: `${Math.round(client.ws.ping)}ms`, inline: true },
                // ════════════════════════════════════
                //  ✍️ التوقيع في الـ embed
                // ════════════════════════════════════
                {
                    name  : '💜 Credits',
                    value : `**${SIGNATURE.credit}**`,
                    inline: false,
                },
            )
            // ✅ التوقيع في الـ footer
            .setFooter({
                text: `${SIGNATURE.credit}`,
            });

        await message.reply({ embeds: [embed] });
    }
});

// ════════════════════════════════════════════════
//  🚀 تشغيل البوت
// ════════════════════════════════════════════════
try {
    await client.login(TOKEN);
} catch (err) {
    if (err.code === 'TokenInvalid') {
        console.log('═'.repeat(60));
        console.log('❌ فشل تسجيل الدخول! TOKEN خاطئ أو منتهي');
        console.log('💡 اذهب إلى: discord.com/developers/applications');
        console.log('   ثم اضغط Reset Token وحدّث .env');
        console.log('═'.repeat(60));
    } else if (err.message?.includes('disallowed intents')) {
        console.log('═'.repeat(60));
        console.log('❌ يجب تفعيل Privileged Intents!');
        console.log('💡 اذهب إلى: discord.com/developers/applications');
        console.log('   Bot → Privileged Gateway Intents → فعّل الثلاثة');
        console.log('═'.repeat(60));
    } else {
        console.log(`❌ خطأ غير متوقع: ${err.message}`);
    }
    process.exit(1);
}

// ── إيقاف نظيف ──
process.on('SIGINT', () => {
    console.log('\n👋 تم إيقاف البوت يدوياً');
    console.log(`💜 ${SIGNATURE.credit}`);
    client.destroy();
    process.exit(0);
});