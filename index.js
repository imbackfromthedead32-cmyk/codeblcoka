const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, PermissionFlagsBits, ChannelType, } = require('discord.js');
const { Pool } = require('pg');
const express = require('express');
const TOKEN = process.env.DISCORD_TOKEN || process.env.TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const DATABASE_URL = process.env.DATABASE_URL;
const PORT = Number(process.env.PORT || 3000);
if (!TOKEN)
    throw new Error('Missing DISCORD_TOKEN environment variable.');
if (!CLIENT_ID)
    throw new Error('Missing CLIENT_ID environment variable.');
if (!DATABASE_URL)
    throw new Error('Missing DATABASE_URL. PostgreSQL is required so session documentation survives restarts.');
const pool = DATABASE_URL
    ? new Pool({
        connectionString: DATABASE_URL,
        ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false },
    })
    : null;
const client = new Client({
    intents: [GatewayIntentBits.Guilds],
});
const pendingCodeChanges = new Map();
const commands = [
    new SlashCommandBuilder()
        .setName('setup')
        .setDescription('Configure the custom game code system (Administrator only)')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addStringOption(option => option.setName('game')
        .setDescription('Which game does this server host?')
        .setRequired(true)
        .addChoices({ name: 'Fortnite', value: 'fortnite' }, { name: 'Minecraft', value: 'minecraft' }))
        .addChannelOption(option => option.setName('channel')
        .setDescription('Channel where code announcements will be posted')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(true))
        .addRoleOption(option => option.setName('whitelist_role_1')
        .setDescription('Role allowed to create and wipe codes')
        .setRequired(true))
        .addRoleOption(option => option.setName('whitelist_role_2')
        .setDescription('Another role allowed to manage codes')
        .setRequired(false))
        .addRoleOption(option => option.setName('whitelist_role_3')
        .setDescription('Another role allowed to manage codes')
        .setRequired(false))
        .addRoleOption(option => option.setName('whitelist_role_4')
        .setDescription('Another role allowed to manage codes')
        .setRequired(false))
        .addRoleOption(option => option.setName('whitelist_role_5')
        .setDescription('Another role allowed to manage codes')
        .setRequired(false)),
    new SlashCommandBuilder()
        .setName('code')
        .setDescription('Create a new private game-code announcement')
        .addStringOption(option => option.setName('code')
        .setDescription('Fortnite key or Minecraft server address / join details')
        .setRequired(true)
        .setMaxLength(200)),
    new SlashCommandBuilder()
        .setName('wipecode')
        .setDescription('End the active code and close its participant list'),
    new SlashCommandBuilder()
        .setName('viewcodeinfo')
        .setDescription('View documented participants for the active or a previous session')
        .addStringOption(option => option.setName('search')
        .setDescription('Search by Discord username, Discord ID, or game username')
        .setRequired(false)
        .setMaxLength(100))
        .addStringOption(option => option.setName('session')
        .setDescription('Custom number (optional; e.g. 1 for Custom #1)')
        .setRequired(false)
        .setMaxLength(20)),
].map(command => command.toJSON());
async function initialiseDatabase() {
    if (!pool) {
        console.warn('DATABASE_URL is not set. Data will only exist until the bot restarts.');
        return;
    }
    await pool.query(`
    CREATE TABLE IF NOT EXISTS custom_code_settings (
      guild_id TEXT PRIMARY KEY,
      game TEXT NOT NULL CHECK (game IN ('fortnite', 'minecraft')),
      channel_id TEXT NOT NULL,
      whitelist_role_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
    await pool.query(`
    CREATE TABLE IF NOT EXISTS custom_code_sessions (
      id BIGSERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      game TEXT NOT NULL CHECK (game IN ('fortnite', 'minecraft')),
      code TEXT,
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at TIMESTAMPTZ,
      active BOOLEAN NOT NULL DEFAULT TRUE
    )
  `);
    await pool.query(`ALTER TABLE custom_code_sessions ADD COLUMN IF NOT EXISTS custom_number INTEGER`);
    await pool.query('DROP INDEX IF EXISTS one_custom_number_per_guild');
    await pool.query(`
      WITH numbered AS (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY guild_id ORDER BY id) AS number
        FROM custom_code_sessions
      )
      UPDATE custom_code_sessions AS sessions
      SET custom_number = numbered.number
      FROM numbered
      WHERE sessions.id = numbered.id
    `);
    await pool.query(`
    CREATE UNIQUE INDEX one_custom_number_per_guild
    ON custom_code_sessions (guild_id, custom_number)
  `);
    await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_custom_code_per_guild
    ON custom_code_sessions (guild_id) WHERE active = TRUE
  `);
    await pool.query(`
    CREATE TABLE IF NOT EXISTS custom_code_participants (
      session_id BIGINT NOT NULL REFERENCES custom_code_sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      discord_tag TEXT NOT NULL,
      game_username TEXT NOT NULL,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (session_id, user_id)
    )
  `);
}
async function getSettings(guildId) {
    if (!pool)
        return memorySettings.get(guildId) || null;
    const result = await pool.query('SELECT guild_id, game, channel_id, whitelist_role_ids FROM custom_code_settings WHERE guild_id = $1', [guildId]);
    return result.rows[0] || null;
}
async function saveSettings(guildId, game, channelId, roleIds) {
    if (!pool) {
        memorySettings.set(guildId, {
            guild_id: guildId,
            game,
            channel_id: channelId,
            whitelist_role_ids: roleIds,
        });
        return;
    }
    await pool.query(`INSERT INTO custom_code_settings (guild_id, game, channel_id, whitelist_role_ids)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (guild_id) DO UPDATE SET
       game = EXCLUDED.game,
       channel_id = EXCLUDED.channel_id,
       whitelist_role_ids = EXCLUDED.whitelist_role_ids,
       updated_at = NOW()`, [guildId, game, channelId, JSON.stringify(roleIds)]);
}
async function getActiveSession(guildId) {
    if (!pool)
        return memorySessions.find(session => session.guild_id === guildId && session.active) || null;
    const result = await pool.query(`SELECT id, guild_id, game, code, created_by, created_at, ended_at, active, custom_number
     FROM custom_code_sessions WHERE guild_id = $1 AND active = TRUE
     ORDER BY created_at DESC LIMIT 1`, [guildId]);
    return result.rows[0] || null;
}
async function getSessionById(guildId, sessionId) {
    if (!pool)
        return memorySessions.find(session => session.guild_id === guildId && String(session.id) === String(sessionId)) || null;
    const result = await pool.query(`SELECT id, guild_id, game, code, created_by, created_at, ended_at, active, custom_number
     FROM custom_code_sessions WHERE guild_id = $1 AND id = $2`, [guildId, sessionId]);
    return result.rows[0] || null;
}
async function getSessionByCustomNumber(guildId, customNumber) {
    const result = await pool.query(
        'SELECT id, guild_id, game, code, created_by, created_at, ended_at, active, custom_number FROM custom_code_sessions WHERE guild_id = $1 AND custom_number = $2',
        [guildId, customNumber]
    );
    return result.rows[0] || null;
}
async function createSession(guildId, game, code, creatorId) {
    if (!pool) {
        const previous = memorySessions.find(item => item.guild_id === guildId && item.active) || null;
        const previousSnapshot = previous ? { ...previous } : null;
        if (previous) {
            previous.active = false;
            previous.ended_at = new Date();
            previous.code = null;
        }
        const customNumber = memorySessions.filter(item => item.guild_id === guildId).length + 1;
        const session = {
            id: String(++memorySessionCounter),
            custom_number: customNumber,
            guild_id: guildId,
            game,
            code,
            created_by: creatorId,
            created_at: new Date(),
            ended_at: null,
            active: true,
        };
        memorySessions.push(session);
        return { session, previous: previousSnapshot };
    }
    const db = await pool.connect();
    try {
        await db.query('BEGIN');
        await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [guildId]);
        const previousResult = await db.query(`UPDATE custom_code_sessions
       SET active = FALSE, ended_at = NOW(), code = NULL
       WHERE guild_id = $1 AND active = TRUE
       RETURNING id, code, ended_at`, [guildId]);
        const previous = previousResult.rows[0] || null;
        const numberResult = await db.query(
            'SELECT COALESCE(MAX(custom_number), 0) + 1 AS next_number FROM custom_code_sessions WHERE guild_id = $1',
            [guildId]
        );
        const customNumber = Number(numberResult.rows[0].next_number);
        const result = await db.query(`INSERT INTO custom_code_sessions (guild_id, game, code, created_by, custom_number)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, guild_id, game, code, created_by, created_at, ended_at, active, custom_number`, [guildId, game, code, creatorId, customNumber]);
        await db.query('COMMIT');
        return { session: result.rows[0], previous };
    }
    catch (error) {
        await db.query('ROLLBACK');
        throw error;
    }
    finally {
        db.release();
    }
}
async function rollbackSessionCreation(guildId, created) {
    if (!created?.session) return;
    if (!pool) {
        const current = memorySessions.find(item => item.guild_id === guildId && String(item.id) === String(created.session.id));
        if (current) {
            current.active = false;
            current.ended_at = new Date();
            current.code = null;
        }
        if (created.previous) {
            const previous = memorySessions.find(item => item.guild_id === guildId && String(item.id) === String(created.previous.id));
            if (previous) Object.assign(previous, created.previous, { active: true, ended_at: null });
        }
        return;
    }
    const db = await pool.connect();
    try {
        await db.query('BEGIN');
        await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [guildId]);
        await db.query(`UPDATE custom_code_sessions SET active = FALSE, ended_at = NOW(), code = NULL WHERE id = $1 AND guild_id = $2`, [created.session.id, guildId]);
        if (created.previous) {
            await db.query(`UPDATE custom_code_sessions SET active = TRUE, ended_at = NULL, code = $2 WHERE id = $1 AND guild_id = $3`, [created.previous.id, created.previous.code, guildId]);
        }
        await db.query('COMMIT');
    }
    catch (error) {
        await db.query('ROLLBACK').catch(() => {});
        throw error;
    }
    finally {
        db.release();
    }
}

async function endActiveSession(guildId) {
    if (!pool) {
        const session = await getActiveSession(guildId);
        if (!session)
            return null;
        session.active = false;
        session.ended_at = new Date();
        session.code = null;
        return session;
    }
    const result = await pool.query(`UPDATE custom_code_sessions
     SET active = FALSE, ended_at = NOW(), code = NULL
     WHERE guild_id = $1 AND active = TRUE
     RETURNING id, game, custom_number`, [guildId]);
    return result.rows[0] || null;
}
async function claimUnlock(sessionId, guildId, userId, discordTag, gameUsername) {
    const db = await pool.connect();
    try {
        await db.query('BEGIN');
        const sessionResult = await db.query(
            `SELECT id, guild_id, game, code, created_by, created_at, ended_at, active, custom_number
             FROM custom_code_sessions
             WHERE id = $1 AND guild_id = $2
             FOR UPDATE`,
            [sessionId, guildId]
        );
        const session = sessionResult.rows[0];
        if (!session || !session.active || !session.code) {
            await db.query('ROLLBACK');
            return { status: 'ended' };
        }
        const participantResult = await db.query(
            `INSERT INTO custom_code_participants
               (session_id, user_id, discord_tag, game_username)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (session_id, user_id) DO NOTHING
             RETURNING user_id`,
            [sessionId, userId, discordTag, gameUsername]
        );
        if (participantResult.rowCount !== 1) {
            await db.query('COMMIT');
            return { status: 'already_unlocked' };
        }
        await db.query('COMMIT');
        return { status: 'ok', session };
    }
    catch (error) {
        await db.query('ROLLBACK').catch(() => {});
        throw error;
    }
    finally {
        db.release();
    }
}
async function getParticipants(sessionId, searchText = '') {
    if (!pool) {
        let rows = [...memoryParticipants.values()].filter(row => String(row.session_id) === String(sessionId));
        if (searchText) {
            const needle = searchText.toLowerCase().replace(/[<@!>]/g, '');
            rows = rows.filter(row => row.user_id.toLowerCase().includes(needle) ||
                row.discord_tag.toLowerCase().includes(searchText.toLowerCase()) ||
                row.game_username.toLowerCase().includes(searchText.toLowerCase()));
        }
        return rows.sort((a, b) => new Date(a.joined_at) - new Date(b.joined_at));
    }
    const result = await pool.query(`SELECT session_id, user_id, discord_tag, game_username, joined_at
     FROM custom_code_participants
     WHERE session_id = $1
       AND (
         $2 = ''
         OR user_id ILIKE '%' || $2 || '%'
         OR discord_tag ILIKE '%' || $2 || '%'
         OR game_username ILIKE '%' || $2 || '%'
       )
     ORDER BY joined_at ASC
     LIMIT 100`, [sessionId, searchText.replace(/[<@!>]/g, '')]);
    return result.rows;
}
function hasWhitelistedRole(member, settings) {
    const roleIds = Array.isArray(settings.whitelist_role_ids)
        ? settings.whitelist_role_ids
        : [];
    const roles = member?.roles;
    return roleIds.some(roleId => roles?.cache?.has(roleId) || (Array.isArray(roles) && roles.includes(roleId))); 
}
async function requireSetup(interaction) {
    const settings = await getSettings(interaction.guildId);
    if (!settings) {
        await interaction.editReply({ content: 'This server has not configured the code system yet. An administrator must run `/setup` first.' });
        return null;
    }
    return settings;
}
async function requireWhitelisted(interaction, settings) {
    if (!hasWhitelistedRole(interaction.member, settings)) {
        await interaction.editReply({ content: 'You do not have a whitelisted role for managing custom codes.' });
        return false;
    }
    return true;
}
function buildAnnouncement(session) {
    if (!session || !session.id || !session.custom_number || !session.game || !session.code) {
        throw new Error('The custom session data is incomplete; no announcement was sent.');
    }
    const game = session.game;
    const sessionId = session.id;
    const isFortnite = game === 'fortnite';
    const embed = new EmbedBuilder()
        .setColor(isFortnite ? 0x5865F2 : 0x2E8B57)
        .setTitle(isFortnite ? 'Fortnite Custom' : 'Minecraft Server')
        .setDescription(isFortnite
        ? 'A Fortnite custom is now being hosted! To join, please click the button below and you will be shown the code privately.\n\nBy clicking the button, you will need to give some information to access the code. Please keep your Fortnite username at hand!'
        : 'A Minecraft server session is now being hosted! To join, please click the button below and you will be shown the server address and join details privately.\n\nBy clicking the button, you will need to give some information to access the server. Please keep your Minecraft username at hand!')
        .addFields({ name: 'Custom', value: `#${session.custom_number}`, inline: true }, { name: 'Game', value: isFortnite ? 'Fortnite' : 'Minecraft', inline: true })
        .setFooter({ text: 'Your code and join details are only shown privately after unlocking.' })
        .setTimestamp();
    const row = new ActionRowBuilder().addComponents(new ButtonBuilder()
        .setCustomId(`unlock_code:${sessionId}`)
        .setLabel('Unlock Code')
        .setStyle(ButtonStyle.Primary));
    return { embeds: [embed], components: [row] };
}
async function getAnnouncementChannel(guild, settings) {
    const channel = await guild.channels.fetch(settings.channel_id).catch(() => null);
    if (!channel || !channel.isTextBased() || typeof channel.send !== 'function') {
        throw new Error('The configured codes channel could not be found or is not a text channel.');
    }
    const me = guild.members.me || await guild.members.fetchMe();
    if (!channel.permissionsFor(me)?.has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
        throw new Error('I need View Channel, Send Messages, and Embed Links permissions in the configured codes channel.');
    }
    return channel;
}
async function publishSession(channel, session) {
    await channel.send(buildAnnouncement(session));
}
function buildInfoEmbed(session, participants, searchText) {
    const gameLabel = session.game === 'fortnite' ? 'Fortnite' : 'Minecraft';
    const ended = !session.active;
    const lines = participants.slice(0, 20).map((person, index) => {
        const nameLabel = session.game === 'fortnite' ? 'Fortnite' : 'Minecraft';
        return `**${index + 1}.** <@${person.user_id}> — **${nameLabel}:** ${escapeMarkdown(person.game_username)}\n   <t:${Math.floor(new Date(person.joined_at).getTime() / 1000)}:R> · \`${person.user_id}\``;
    });
    const embed = new EmbedBuilder()
        .setColor(ended ? 0x6B7280 : 0x22C55E)
        .setTitle(`${gameLabel} Custom #${session.custom_number} — Participant Records`)
        .setDescription(lines.join('\n\n') || 'No participant records match this search.')
        .addFields({ name: 'Status', value: ended ? 'Archived / ended' : 'Active', inline: true }, { name: 'Participants shown', value: String(participants.length), inline: true })
        .setFooter({ text: searchText ? `Search: ${searchText}` : 'Use /viewcodeinfo search:<Discord name, ID, or game username>' })
        .setTimestamp(new Date(session.created_at));
    return embed;
}
function escapeMarkdown(value) {
    return String(value).replace(/([\\_*~`|>])/g, '\\$1').slice(0, 80);
}
async function handleSetup(interaction) {
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
        return interaction.editReply({ content: 'Only server administrators can run `/setup`.' });
    }
    const game = interaction.options.getString('game', true);
    const channel = interaction.options.getChannel('channel', true);
    const roleIds = [
        interaction.options.getRole('whitelist_role_1', true).id,
        interaction.options.getRole('whitelist_role_2')?.id,
        interaction.options.getRole('whitelist_role_3')?.id,
        interaction.options.getRole('whitelist_role_4')?.id,
        interaction.options.getRole('whitelist_role_5')?.id,
    ].filter(Boolean);
    const botMember = interaction.guild.members.me || await interaction.guild.members.fetchMe();
    const permissions = channel.permissionsFor(botMember);
    if (!permissions?.has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
        return interaction.editReply({
            content: `I cannot post in ${channel}. Give me **View Channel**, **Send Messages**, and **Embed Links** there, then run \`/setup\` again.`,
        });
    }
    await saveSettings(interaction.guildId, game, channel.id, roleIds);
    const roleList = roleIds.map(id => `<@&${id}>`).join(', ');
    const embed = new EmbedBuilder()
        .setColor(0x22C55E)
        .setTitle('Custom Code System Configured')
        .setDescription('Setup is complete. All code commands are now enabled for authorised users.')
        .addFields({ name: 'Main game', value: game === 'fortnite' ? 'Fortnite' : 'Minecraft', inline: true }, { name: 'Codes channel', value: `<#${channel.id}>`, inline: true }, { name: 'Whitelisted roles', value: roleList })
        .setFooter({ text: 'Only administrators can change this setup.' })
        .setTimestamp();
    return interaction.editReply({ embeds: [embed] });
}
async function beginCodeCreation(interaction, settings, code) {
    const previous = await getActiveSession(interaction.guildId);
    if (previous) {
        const confirmationId = `${interaction.guildId}:${interaction.user.id}:${Date.now()}`;
        pendingCodeChanges.set(confirmationId, {
            guildId: interaction.guildId,
            userId: interaction.user.id,
            game: settings.game,
            code,
            settings,
            expiresAt: Date.now() + 2 * 60 * 1000,
        });
        const embed = new EmbedBuilder()
            .setColor(0xF59E0B)
            .setTitle('Replace the current code?')
            .setDescription(`A code is already active in this server.\n\nProceeding will end custom **#${previous.custom_number}**, archive its participant records, and publish a new code announcement with a fresh participant list.\n\nThe previous session will remain available through \`/viewcodeinfo\` using its custom number.\n\n**Are you sure you want to proceed?**`)
            .setFooter({ text: 'This confirmation expires in 2 minutes.' });
        const row = new ActionRowBuilder().addComponents(new ButtonBuilder()
            .setCustomId(`codechange_yes:${confirmationId}`)
            .setLabel('Proceed')
            .setStyle(ButtonStyle.Danger), new ButtonBuilder()
            .setCustomId(`codechange_no:${confirmationId}`)
            .setLabel('Cancel')
            .setStyle(ButtonStyle.Secondary));
        return interaction.editReply({ embeds: [embed], components: [row] });
    }
    let created = null;
    try {
        const channel = await getAnnouncementChannel(interaction.guild, settings);
        created = await createSession(interaction.guildId, settings.game, code, interaction.user.id);
        await publishSession(channel, created.session);
        const session = created.session;
        return interaction.editReply(`Your ${settings.game === 'fortnite' ? 'Fortnite' : 'Minecraft'} Custom **#${session.custom_number}** announcement has been posted in <#${settings.channel_id}>. The code itself was not included in the public announcement.`);
    }
    catch (error) {
        console.error('Could not publish new code session:', error);
        if (created) await rollbackSessionCreation(interaction.guildId, created).catch(rollbackError => console.error('Could not restore previous custom:', rollbackError));
        return interaction.editReply(`I couldn't publish the announcement: ${error.message}`);
    }
}
let startupReady;
client.once('ready', async () => {
    console.log(`Logged in as ${client.user.tag}`);
    try {
        startupReady = (async () => {
        await initialiseDatabase();
        const rest = new REST({ version: '10' }).setToken(TOKEN);
        await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
        console.log('Registered custom-code slash commands.');
        })();
        await startupReady;
    }
    catch (error) {
        console.error('Startup / command registration error:', error);
    }
});
client.on('interactionCreate', async (interaction) => {
    try {
        if (interaction.isChatInputCommand()) {
            await interaction.deferReply({ ephemeral: true });
            if (startupReady) await startupReady;
        }
        if (interaction.isModalSubmit() && interaction.customId.startsWith('unlock_modal:')) {
            await interaction.deferReply({ ephemeral: true });
            if (startupReady) await startupReady;
        }
        if (interaction.isButton()) {
            const id = interaction.customId;
            if (id.startsWith('codechange_yes:') || id.startsWith('codechange_no:')) {
                await interaction.deferUpdate();
                if (startupReady) await startupReady;
                const [action, ...rest] = id.split(':');
                const confirmationId = rest.join(':');
                const pending = pendingCodeChanges.get(confirmationId);
                if (!pending || pending.expiresAt < Date.now()) {
                    pendingCodeChanges.delete(confirmationId);
                    return interaction.editReply({ content: 'This confirmation has expired. Run `/code` again.', embeds: [], components: [] });
                }
                if (pending.userId !== interaction.user.id) {
                    return interaction.followUp({ content: 'Only the person who started this code change can confirm it.', ephemeral: true });
                }
                pendingCodeChanges.delete(confirmationId);
                if (action === 'codechange_no') {
                    return interaction.editReply({ content: 'Code replacement cancelled. The current session is unchanged.', embeds: [], components: [] });
                }
                const settings = await getSettings(pending.guildId);
                if (!settings || !hasWhitelistedRole(interaction.member, settings)) {
                    return interaction.editReply({ content: 'Your whitelisted role or server setup has changed. No code was replaced.', embeds: [], components: [] });
                }
                await interaction.editReply({ content: 'Publishing the new custom…', embeds: [], components: [] });
                let created = null;
                try {
                    const channel = await getAnnouncementChannel(interaction.guild, settings);
                    created = await createSession(pending.guildId, pending.game, pending.code, interaction.user.id);
                    const session = created.session;
                    await publishSession(channel, session);
                    return interaction.followUp({
                        content: `New custom **#${session.custom_number}** posted in <#${settings.channel_id}>. The previous session has been archived.`,
                        ephemeral: true,
                    });
                }
                catch (error) {
                    console.error('Code announcement error:', error);
                    if (created) await rollbackSessionCreation(pending.guildId, created).catch(rollbackError => console.error('Could not restore previous custom:', rollbackError));
                    return interaction.followUp({ content: `The session could not be posted: ${error.message}`, ephemeral: true });
                }
            }
            if (id.startsWith('unlock_code:')) {
                const sessionId = id.split(':')[1];
                const modal = new ModalBuilder()
                    .setCustomId(`unlock_modal:${sessionId}`)
                    .setTitle('Enter your username');
                const usernameInput = new TextInputBuilder()
                    .setCustomId('game_username')
                    .setLabel('Enter your username')
                    .setPlaceholder('Enter your Fortnite or Minecraft username')
                    .setStyle(TextInputStyle.Short)
                    .setMinLength(2)
                    .setMaxLength(32)
                    .setRequired(true);
                modal.addComponents(new ActionRowBuilder().addComponents(usernameInput));
                return interaction.showModal(modal);
            }
            return;
        }
        if (interaction.isModalSubmit() && interaction.customId.startsWith('unlock_modal:')) {
            const sessionId = interaction.customId.split(':')[1];
            if (!interaction.guildId) {
                return interaction.editReply({ content: 'This unlock can only be used inside the server where it was posted.' });
            }
            const gameUsername = interaction.fields.getTextInputValue('game_username').trim();
            if (!gameUsername || /[\r\n]/.test(gameUsername)) {
                return interaction.editReply({ content: 'Please enter a valid in-game username.' });
            }
            const claim = await claimUnlock(sessionId, interaction.guildId, interaction.user.id, interaction.user.tag, gameUsername);
            if (claim.status === 'ended') {
                return interaction.editReply({ content: 'This custom has ended. The code is no longer available.' });
            }
            if (claim.status === 'already_unlocked') {
                return interaction.editReply({ content: 'You have already unlocked this custom. The code can only be viewed once per person, and it cannot be shown again.' });
            }
            const session = claim.session;
            const gameName = session.game === 'fortnite' ? 'Fortnite custom key' : 'Minecraft server address / join details';
            const embed = new EmbedBuilder()
                .setColor(0x22C55E)
                .setTitle('Unlock Code')
                .setDescription(`**${gameName}:**\n\`\`\`\n${session.code}\n\`\`\`\n\n**Important:** Do not close this message until you have entered the code. You can only unlock this custom once and will not be able to view the code again.`)
                .addFields({ name: 'Discord account', value: `${interaction.user.tag}\n\`${interaction.user.id}\``, inline: true }, { name: session.game === 'fortnite' ? 'Fortnite username' : 'Minecraft username', value: gameUsername, inline: true })
                .setFooter({ text: 'This response is private. Do not share another player’s personal information.' })
                .setTimestamp();
            return interaction.editReply({ embeds: [embed] });
        }
        if (!interaction.isChatInputCommand())
            return;
        const { commandName } = interaction;
        if (commandName === 'setup')
            return handleSetup(interaction);
        if (!interaction.guildId || !interaction.guild) {
            return interaction.editReply({ content: 'This command can only be used inside a server.' });
        }
        const settings = await requireSetup(interaction);
        if (!settings)
            return;
        if (commandName === 'code') {
            if (!(await requireWhitelisted(interaction, settings)))
                return;
            const code = interaction.options.getString('code', true).trim();
            if (!code)
                return interaction.editReply({ content: 'Please provide a valid code or server address.' });
            return beginCodeCreation(interaction, settings, code);
        }
        if (commandName === 'wipecode') {
            if (!(await requireWhitelisted(interaction, settings)))
                return;
            const ended = await endActiveSession(interaction.guildId);
            if (!ended) {
                return interaction.editReply({ content: 'There is no active code to wipe.' });
            }
            return interaction.editReply({
                content: `Active custom **#${ended.custom_number || ended.id}** has been ended. Its code is no longer available to unlock. Its participant documentation remains archived for authorised review.`,
            });
        }
        if (commandName === 'viewcodeinfo') {
            if (!(await requireWhitelisted(interaction, settings)))
                return;
            const searchText = interaction.options.getString('search') || '';
            const requestedSession = interaction.options.getString('session');
            const session = requestedSession
                ? await getSessionByCustomNumber(interaction.guildId, requestedSession)
                : await getActiveSession(interaction.guildId);
            if (!session) {
                return interaction.editReply({
                    content: requestedSession
                        ? 'I could not find that custom number in this server.'
                        : 'There is no active custom. Supply a custom number to view an archived custom.',
                });
            }
            const participants = await getParticipants(session.id, searchText);
            const embed = buildInfoEmbed(session, participants, searchText);
            return interaction.editReply({ embeds: [embed] });
        }
    }
    catch (error) {
        console.error('Interaction error:', error);
        const response = { content: 'Something went wrong while processing that command. Please try again or contact a server administrator.', ephemeral: true };
        if (interaction.isRepliable?.()) {
            if (interaction.deferred || interaction.replied) {
                await interaction.followUp({ content: response.content, ephemeral: true }).catch(() => { });
            }
            else {
                await interaction.reply(response).catch(() => { });
            }
        }
    }
});
const app = express();
app.get('/check', (_req, res) => {
    res.json({ status: client.isReady() ? 'online' : 'starting', bot: client.user?.tag || null, database: pool ? 'configured' : 'memory-only' });
});
app.listen(PORT, () => console.log(`Health endpoint listening on ${PORT}`));
const memorySettings = new Map();
const memorySessions = [];
const memoryParticipants = new Map();
let memorySessionCounter = 0;
client.login(TOKEN).catch(error => {
    console.error('Discord login failed:', error);
    process.exit(1);
});
process.on('SIGTERM', async () => {
    await pool?.end().catch(() => { });
    client.destroy();
    process.exit(0);
});
