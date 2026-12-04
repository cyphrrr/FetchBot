// /geburtstag und alles, was daran hängt: Formular (Modal), Übersicht, Knöpfe.
//
// Bewusst keine Slash-Optionen/Unterbefehle: die wurden in der Praxis als Text
// eingetippt ("/geburtstag 02 08") und kamen nie beim Bot an. Stattdessen:
//   - /geburtstag oder Knopf der Eintrage-Nachricht
//       noch nichts eingetragen -> direkt das Formular
//       schon eingetragen       -> Übersicht mit "Ändern" / "Entfernen"
//   - Formular: ein Freitextfeld, das fast jede Schreibweise versteht; die Antwort
//     nennt das Datum ausgeschrieben, damit Vertipper auffallen.
// Alle Antworten sind ephemer (nur für die Person selbst sichtbar).
//
// Speicherung kommt von außen (deps), damit sich das ohne Discord testen lässt.
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, LabelBuilder, TextInputBuilder, TextInputStyle, MessageFlags,
} from 'discord.js';
import { parseBirthdayInput, toInputString, formatDate } from './birthdays.js';

export const BD_ID = {
  modal: 'geburtstag:modal',
  input: 'datum',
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

/** Das Formular; mit vorhandenem Datum ("MM-DD" oder null) vorausgefüllt. */
export function buildBirthdayModal(currentDate) {
  const input = new TextInputBuilder()
    .setCustomId(BD_ID.input)
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMinLength(3)
    .setMaxLength(20)
    .setPlaceholder('z.B. 24.12. oder 2. August');
  if (currentDate) input.setValue(toInputString(currentDate));

  return new ModalBuilder()
    .setCustomId(BD_ID.modal)
    .setTitle('🎂 Dein Geburtstag')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Tag und Monat')
        .setDescription('Nur Tag + Monat, kein Jahr. Z.B. 24.12. — die Reihenfolge ist immer Tag, dann Monat.')
        .setTextInputComponent(input),
    );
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
 *   getBirthday(userId)          — { date: "MM-DD" } | undefined
 *   setBirthday(userId, {month, day}) — async, gibt { date }
 *   deleteBirthday(userId)       — async, wirft { httpStatus: 404 }, wenn nichts da
 *   isAnnouncing()               — true, wenn ein Glückwunsch-Kanal gesetzt ist
 *   log(msg)                     — Fehlerausgabe
 * Gibt handle(interaction) zurück: true, wenn die Interaktion uns gehörte.
 */
export function createBirthdayInteractions({ getBirthday, setBirthday, deleteBirthday, isAnnouncing, log = console.error }) {
  const modalFor = (userId) => buildBirthdayModal(getBirthday(userId)?.date ?? null);

  /** Einstieg: ohne Eintrag direkt das Formular, mit Eintrag die Übersicht. */
  async function start(interaction) {
    const entry = getBirthday(interaction.user.id);
    if (!entry) return interaction.showModal(modalFor(interaction.user.id));
    return interaction.reply(ephemeral(
      `🎂 Eingetragen ist: **${formatDate(entry.date)}**. Ich gratuliere dir an deinem Tag!`,
      birthdayButtons({ withRemove: true }),
    ));
  }

  /** Formular abgeschickt: Eingabe deuten, speichern, ausgeschrieben bestätigen. */
  async function submit(interaction) {
    const parsed = parseBirthdayInput(interaction.fields.getTextInputValue(BD_ID.input));
    if (parsed.error) {
      return interaction.reply(ephemeral(`❌ ${parsed.error}`, birthdayButtons({ withRemove: false, editLabel: 'Nochmal eingeben' })));
    }
    const { date } = await setBirthday(interaction.user.id, parsed);
    const lines = [`🎂 Gespeichert: **${formatDate(date)}**. Ich gratuliere dir an deinem Tag!`];
    if (parsed.hadYear) lines.push('_(Das Jahr speichere ich nicht — nur Tag und Monat.)_');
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
