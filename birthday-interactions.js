// /geburtstag und alles, was daran hängt: Formular (Modal), Übersicht, Knöpfe.
//
// Bewusst keine Slash-Optionen/Unterbefehle: die wurden in der Praxis als Text
// eingetippt ("/geburtstag 02 08") und kamen nie beim Bot an. Stattdessen:
//   - /geburtstag oder Knopf der Eintrage-Nachricht
//       noch nichts eingetragen -> direkt das Formular
//       schon eingetragen       -> Übersicht mit "Ändern" / "Entfernen"
//   - Formular: Tag als Zahl, Monat als Auswahlliste, Jahr freiwillig. Discord
//     erlaubt in einer Auswahlliste höchstens 25 Einträge — für 31 Tage oder ~100
//     Jahre reicht das nicht, deshalb sind Tag und Jahr kurze Zahlenfelder. Die
//     Antwort nennt das Datum ausgeschrieben, damit Vertipper auffallen.
// Alle Antworten sind ephemer (nur für die Person selbst sichtbar).
//
// Speicherung kommt von außen (deps), damit sich das ohne Discord testen lässt.
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, LabelBuilder, TextInputBuilder, TextInputStyle,
  StringSelectMenuBuilder, StringSelectMenuOptionBuilder, MessageFlags,
} from 'discord.js';
import {
  formatDate, parseDateString, parseDayInput, parseYearInput, validateBirthday, MONTH_NAMES,
} from './birthdays.js';

/** Feld-IDs innerhalb des Formulars. */
export const BD_FIELD = { day: 'tag', month: 'monat', year: 'jahr' };

export const BD_ID = {
  modal: 'geburtstag:modal',
  edit: 'geburtstag:edit',
  remove: 'geburtstag:remove',
  // Knopf der öffentlichen Eintrage-Nachricht. Läuft über die customId, nicht über
  // die Nachricht — funktioniert also auch nach Neustarts ohne Nachladen.
  open: 'geburtstag:open',
};

export const BIRTHDAY_COMMAND = {
  name: 'geburtstag',
  description: 'Geburtstag eintragen, ändern oder löschen — öffnet ein kurzes Formular',
};

/** Das Formular; mit vorhandenem Eintrag ({ date: "MM-DD", year? } oder null) vorausgefüllt. */
export function buildBirthdayModal(entry) {
  const current = parseDateString(entry?.date);

  const day = new TextInputBuilder()
    .setCustomId(BD_FIELD.day)
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMinLength(1)
    .setMaxLength(3)
    .setPlaceholder('z.B. 24');
  if (current) day.setValue(String(current.day));

  const month = new StringSelectMenuBuilder()
    .setCustomId(BD_FIELD.month)
    .setPlaceholder('Monat auswählen')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(MONTH_NAMES.map((name, i) => new StringSelectMenuOptionBuilder()
      .setLabel(name)
      .setValue(String(i + 1))
      .setDefault(current?.month === i + 1)));

  const year = new TextInputBuilder()
    .setCustomId(BD_FIELD.year)
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(4)
    .setPlaceholder('z.B. 1990 — oder leer lassen');
  if (Number.isInteger(entry?.year)) year.setValue(String(entry.year));

  return new ModalBuilder()
    .setCustomId(BD_ID.modal)
    .setTitle('🎂 Dein Geburtstag')
    .addLabelComponents(
      new LabelBuilder().setLabel('Tag').setDescription('Nur die Zahl, z.B. 24').setTextInputComponent(day),
      new LabelBuilder().setLabel('Monat').setStringSelectMenuComponent(month),
      new LabelBuilder()
        .setLabel('Jahr (freiwillig)')
        .setDescription('Wenn du es angibst, steht dein Alter im Glückwunsch.')
        .setTextInputComponent(year),
    );
}

/** Formularwerte lesen und prüfen -> { month, day, year } oder { error }. */
export function readBirthdayFields(userId, fields, now = new Date()) {
  const day = parseDayInput(fields.getTextInputValue(BD_FIELD.day));
  if (day.error) return day;
  const month = Number(fields.getStringSelectValues(BD_FIELD.month)?.[0]);
  let rawYear = '';
  try { rawYear = fields.getTextInputValue(BD_FIELD.year) ?? ''; } catch { /* leeres freiwilliges Feld */ }
  const year = parseYearInput(rawYear, now);
  if (year.error) return year;
  const value = { month, day: day.day, year: year.year };
  const problem = validateBirthday(userId, value, now);
  return problem ? { error: problem } : value;
}

/** Knopfzeile: "Ändern" (bzw. anders beschriftet) + optional "Entfernen". */
export function birthdayButtons({ withRemove, editLabel = 'Ändern', editEmoji = '✏️' }) {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(BD_ID.edit).setLabel(editLabel).setEmoji(editEmoji).setStyle(ButtonStyle.Secondary),
  );
  if (withRemove) {
    row.addComponents(new ButtonBuilder().setCustomId(BD_ID.remove).setLabel('Entfernen').setEmoji('🗑️').setStyle(ButtonStyle.Danger));
  }
  return [row];
}

/** Knopf für die öffentliche Eintrage-Nachricht. */
export function birthdayPromptButton() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(BD_ID.open).setLabel('Geburtstag eintragen').setEmoji('🎂').setStyle(ButtonStyle.Primary),
  );
}

const ephemeral = (content, components = []) => ({ content, components, flags: MessageFlags.Ephemeral });

/**
 * deps:
 *   getBirthday(userId)          — { date: "MM-DD", year? } | undefined
 *   setBirthday(userId, {month, day, year}) — async, gibt { date, year? }
 *   deleteBirthday(userId)       — async, wirft { httpStatus: 404 }, wenn nichts da
 *   isAnnouncing()               — true, wenn ein Glückwunsch-Kanal gesetzt ist
 *   log(msg)                     — Fehlerausgabe
 * Gibt handle(interaction) zurück: true, wenn die Interaktion uns gehörte.
 */
export function createBirthdayInteractions({ getBirthday, setBirthday, deleteBirthday, isAnnouncing, log = console.error }) {
  const modalFor = (userId) => buildBirthdayModal(getBirthday(userId) ?? null);

  /** Einstieg: ohne Eintrag direkt das Formular, mit Eintrag die Übersicht. */
  async function start(interaction) {
    const entry = getBirthday(interaction.user.id);
    if (!entry) return interaction.showModal(modalFor(interaction.user.id));
    return interaction.reply(ephemeral(
      `🎂 Eingetragen ist: **${formatDate(entry.date, entry.year)}**. Ich gratuliere dir an deinem Tag!`,
      birthdayButtons({ withRemove: true }),
    ));
  }

  /** Formular abgeschickt: prüfen, speichern, ausgeschrieben bestätigen. */
  async function submit(interaction) {
    const parsed = readBirthdayFields(interaction.user.id, interaction.fields);
    if (parsed.error) {
      return interaction.reply(ephemeral(`❌ ${parsed.error}`, birthdayButtons({ withRemove: false, editLabel: 'Nochmal eingeben' })));
    }
    const { date, year } = await setBirthday(interaction.user.id, parsed);
    const lines = [`🎂 Gespeichert: **${formatDate(date, year)}**. Ich gratuliere dir an deinem Tag!`];
    if (!isAnnouncing()) lines.push('_(Hinweis: Auf diesem Server sind die Glückwünsche noch nicht eingerichtet.)_');
    return interaction.reply(ephemeral(lines.join('\n'), birthdayButtons({ withRemove: true })));
  }

  /** "Entfernen" (Übersicht oder Bestätigung): löschen, "Neu eintragen" anbieten. */
  async function remove(interaction) {
    const again = birthdayButtons({ withRemove: false, editLabel: 'Neu eintragen', editEmoji: '🎂' });
    try {
      await deleteBirthday(interaction.user.id);
      return interaction.update({ content: '🗑️ Dein Geburtstag wurde entfernt.', components: again });
    } catch (err) {
      if (err.httpStatus === 404) return interaction.update({ content: 'Du hast keinen Geburtstag eingetragen.', components: again });
      throw err;
    }
  }

  return async function handle(interaction) {
    const isCommand = interaction.isChatInputCommand() && interaction.commandName === BIRTHDAY_COMMAND.name;
    const id = interaction.isButton() || interaction.isModalSubmit() ? interaction.customId : null;
    if (!isCommand && !Object.values(BD_ID).includes(id)) return false;

    try {
      if (isCommand || id === BD_ID.open) await start(interaction);
      else if (id === BD_ID.edit) await interaction.showModal(modalFor(interaction.user.id));
      else if (id === BD_ID.modal) await submit(interaction);
      else if (id === BD_ID.remove) await remove(interaction);
    } catch (err) {
      log(`[geburtstag] Interaktion fehlgeschlagen: ${err.message}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply(ephemeral('❌ Das hat nicht geklappt — bitte gleich nochmal versuchen.')).catch(() => {});
      }
    }
    return true;
  };
}
