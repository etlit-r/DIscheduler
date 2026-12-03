// チャンネルに投稿するメッセージの組み立て（docs/design.md §5.5, §6.6）
// 個人ごとの回答は載せず、候補ごとの「参加できる」区分の人数と回答率だけを出す。
// チャンネルの全員が読むので、言語は見る人ごとではなく、調整の言語（polls.lang。§6.12）で書く。
import type { ChoiceRow, ParticipantRow, PollRow, SlotRow, AnswerRow } from "../db";
import { bestSlotIds, compareSlots, effectiveStatus, LIMITS, tally, type SlotTally } from "../shared/model";
import { formatDate } from "../shared/time";
import { translator, type Lang } from "../shared/i18n";

/** Discord の Markdown として解釈される記号をエスケープする */
export function escapeMarkdown(s: string): string {
  return s.replace(/([\\*_~`|>#[\]()\-:<@])/g, "\\$1");
}

function slotLabel(s: SlotRow, lang: Lang): string {
  if (s.all_day) return lang === "en" ? `<t:${s.start_at}:D> all day` : `<t:${s.start_at}:D> 終日`;
  const dash = lang === "en" ? "–" : "〜";
  return s.end_at ? `<t:${s.start_at}:f>${dash}<t:${s.end_at}:t>` : `<t:${s.start_at}:f>${dash}`;
}

/** 調整のタイトル（なければ「日程調整」）。Markdown の記号を無効にしないそのままの文字（Discord イベントの名前など） */
export function rawPollTitle(poll: Pick<PollRow, "title" | "lang">): string {
  return poll.title ?? translator(poll.lang)("日程調整", "Scheduling poll");
}

/** 調整のタイトル（なければ「日程調整」）。Markdown の記号は無効にする */
export function pollTitle(poll: Pick<PollRow, "title" | "lang">): string {
  return escapeMarkdown(rawPollTitle(poll));
}

/** 確定した日時の書き方（確定のお知らせ用。§4.3） */
export function slotWhen(slot: { start_at: number; all_day: number }, lang: Lang): string {
  if (!slot.all_day) return `<t:${slot.start_at}:F>`;
  return translator(lang)(`<t:${slot.start_at}:D>（終日）`, `<t:${slot.start_at}:D> (all day)`);
}

export interface MessageData {
  poll: PollRow;
  slots: SlotRow[];
  choices: ChoiceRow[];
  participants: ParticipantRow[];
  answers: AnswerRow[];
  now: number;
}

/** 候補がこの件数以上あるときは、募集メッセージに一部だけ出す */
export const SLOT_LINES_FROM = 5;
/** 一部だけ出すときの件数（確定した候補と★の候補を合わせてこれより多ければ、それらはすべて出す） */
export const SLOT_LINES_SHOWN = 4;

/**
 * 募集メッセージに出す候補を選ぶ（募集中・締切後だけ。確定後は確定した日時だけを出すので使わない）。
 * 確定した候補を先にするのは、確定した候補があるのに状態が確定でないときの備え（確定した候補があれば状態は確定になる）。
 * 確定した候補 → ★の候補 → 回答のある候補を成績の良い順（★と同じ比べ方。§6.9.3。同じなら日時が早い順）、
 * の順に選び、日時順に並べる。確定した候補と★の候補は、合わせて SLOT_LINES_SHOWN 件を超えてもすべて入れる
 */
export function pickShownSlots<T extends { id: string; start_at: number; fixed_at: number | null }>(slots: T[], tallies: Map<string, SlotTally>, best: ReadonlySet<string>): T[] {
  const must = (s: T) => s.fixed_at !== null || best.has(s.id);
  const t = (id: string): SlotTally => tallies.get(id) ?? { slotId: id, byChoice: {}, ok: 0, maybe: 0, ng: 0, answered: 0, score: 0 };
  const ranked = [...slots].sort(
    (a, b) =>
      Number(b.fixed_at !== null) - Number(a.fixed_at !== null) ||
      Number(best.has(b.id)) - Number(best.has(a.id)) ||
      // 誰も回答していない候補は、回答のある候補より後ろにする
      Number(t(b.id).answered > 0) - Number(t(a.id).answered > 0) ||
      compareSlots({ id: a.id, startAt: a.start_at }, t(a.id), { id: b.id, startAt: b.start_at }, t(b.id)),
  );
  return ranked.slice(0, Math.max(SLOT_LINES_SHOWN, slots.filter(must).length)).sort((a, b) => a.start_at - b.start_at);
}

export const NO_MENTIONS = { parse: [] as string[] };

export function buildPollMessage(d: MessageData) {
  const { poll, slots, choices, participants, answers, now } = d;
  const status = effectiveStatus(poll.status, poll.deadline_at, now);
  const tl = tally(
    slots.map((s) => ({ id: s.id, startAt: s.start_at })),
    choices,
    answers.map((a) => ({ slotId: a.slot_id, userId: a.user_id, choiceId: a.choice_id })),
  );
  const best = bestSlotIds(slots.map((s) => ({ id: s.id, startAt: s.start_at, fixed: s.fixed_at !== null })), tl);
  const answered = new Set(answers.map((a) => a.user_id)).size;
  const okLabel = choices.filter((c) => c.kind === "ok").map((c) => c.symbol).join("");
  const L = poll.lang;
  const t = translator(L);

  const lines: string[] = [];
  if (poll.description) lines.push(escapeMarkdown(poll.description), "");
  // 確定した候補は複数のことがある（§4.3）
  const fixedSlots = slots.filter((s) => s.fixed_at !== null);
  // 確定後は確定した日時だけを出す（ほかの候補と最有力候補の★は出さない。すべての候補は［集計を見る］から見られる）
  const showFixedOnly = status === "fixed" && fixedSlots.length > 0;
  if (showFixedOnly) {
    for (const fixed of fixedSlots) {
      const ok = tl.get(fixed.id)?.ok ?? 0;
      lines.push(t(`**確定: ${slotLabel(fixed, L)}**（参加できる人: ${ok} 人）`, `**Confirmed: ${slotLabel(fixed, L)}** (available: ${ok})`));
    }
    lines.push(t(`（人数は <t:${now}:f> 時点）`, `(counts as of <t:${now}:f>)`));
  } else if (status === "closed") {
    lines.push(t("締切を過ぎました（回答の入力・変更はできます）", "The deadline has passed (you can still enter or change your answer)"));
  } else if (poll.deadline_at) {
    lines.push(t(`締切: <t:${poll.deadline_at}:f>（<t:${poll.deadline_at}:R>）`, `Deadline: <t:${poll.deadline_at}:f> (<t:${poll.deadline_at}:R>)`));
  }
  lines.push(t(`回答: ${answered}/${participants.length} 名`, `Answered: ${answered}/${participants.length}`));
  if (!showFixedOnly) {
    lines.push("", t(`**候補**（${okLabel} の人数）`, `**Date options** (number of ${okLabel})`));
    // 候補が多いとボタンまでスクロールしにくくなるので、5 件以上あるときは一部だけ出す（§5.5）。
    // 確定した候補と、成績の良い候補（★と同じ比べ方）を優先し、日時順に並べる。
    // ここは確定前なので、ふつうは確定した候補（✅）はない（確定した候補があれば状態は確定になる。✅ はその備え）
    const shown = slots.length >= SLOT_LINES_FROM ? pickShownSlots(slots, tl, best) : slots;
    for (const s of shown) {
      const mark = s.fixed_at !== null ? "✅" : best.has(s.id) ? "★" : "・";
      lines.push(`${mark} ${slotLabel(s, L)}　${t(`${tl.get(s.id)?.ok ?? 0} 人`, String(tl.get(s.id)?.ok ?? 0))}`);
    }
    if (shown.length < slots.length) {
      const rest = slots.length - shown.length;
      lines.push(t(`ほか ${rest} 件（すべての候補は［集計を見る］か［回答する］から見られます）`, `${rest} more (see all date options with [View results] or [Answer])`));
    }
  }
  lines.push(
    "",
    t(
      "［回答する］から、あなた専用の入力画面を開けます。回答は参加者同士で共有されます。",
      "Press [Answer] to open your own answer page. Answers are shared among the participants.",
    ),
  );

  return {
    content: "",
    embeds: [
      {
        title: pollTitle(poll).slice(0, 256),
        description: lines.join("\n").slice(0, 4000),
        color: status === "fixed" ? 0x157f4c : 0x4f46e5,
        footer: { text: "DIscheduler" },
      },
    ],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 1, label: t("回答する", "Answer"), custom_id: `answer:${poll.id}` },
          { type: 2, style: 2, label: t("集計を見る", "View results"), custom_id: `view:${poll.id}` },
          { type: 2, style: 2, label: t("使い方", "Help"), custom_id: "help" },
        ],
      },
    ],
    allowed_mentions: NO_MENTIONS,
  };
}

export function buildDeletedMessage(poll: Pick<PollRow, "title" | "lang">) {
  const t = translator(poll.lang);
  return {
    content: "",
    embeds: [{ title: pollTitle(poll), description: t("この調整は主催者によって削除されました。", "This poll was deleted by the organizer."), color: 0x888888 }],
    components: [],
    allowed_mentions: NO_MENTIONS,
  };
}

/** ユーザーへのメンション付きのお知らせ（メンションは指定したユーザーだけに限る。security-design E-3） */
export function buildMentionMessage(text: string, userIds: readonly string[]) {
  const { content, ids } = appendUserMentions(text, userIds);
  return { content, allowed_mentions: { parse: [] as string[], users: ids } };
}

/**
 * 本文の最後の行にユーザーへのメンションを並べる。max 人まで、かつ Discord の上限（本文 2000 文字、allowed_mentions.users 100 人）に
 * 収まる分だけ入れ、本文に書いた人だけを ids として返す（途中で切れたメンションを残さない）
 */
function appendUserMentions(text: string, userIds: readonly string[]): { content: string; ids: string[] } {
  const ids: string[] = [];
  let content = text.slice(0, 2000);
  let sep = "\n";
  for (const id of new Set(userIds)) {
    if (ids.length >= 100) break;
    if (!/^\d{17,20}$/.test(id)) continue;
    const add = `${sep}<@${id}>`;
    if (content.length + add.length > 2000) break;
    content += add;
    ids.push(id);
    sep = " ";
  }
  return { content, ids };
}

/**
 * 募集を始めたお知らせ（§5.5）。募集メッセージへの返信として、募集メッセージとは別に投稿する。
 * 参加者をロールで決めた調整はそのロールを、手動で決めた調整は参加者 1 人ずつを、それ以外は @everyone をメンションする（security-design E-3）。
 * Bot に「@everyone、@here、全てのロールにメンション」の権限がないサーバーでは、@everyone は文字だけが出て通知されない
 */
export function buildAnnounceMessage(poll: Pick<PollRow, "title" | "target_type" | "target_id" | "mention_everyone" | "lang">, pollMessageId: string, participantIds: readonly string[]) {
  const t = translator(poll.lang);
  const text = t(
    `**${pollTitle(poll)}** の募集を始めました。募集メッセージの［回答する］から入力できます。`,
    `**${pollTitle(poll)}** is now open. Press [Answer] on the poll message to enter your availability.`,
  );
  return withPollMention(poll, text, pollMessageId, participantIds);
}

/**
 * 調整の再通知（§5.5）。参加者以外の回答の設定を変えたあとなどに、主催者が［調整の再通知］で投稿する。
 * 募集を始めたお知らせと同じく、募集メッセージへの返信で、参加者のロール（手動なら参加者 1 人ずつ、どちらでもなければ @everyone）をメンションする
 */
export function buildRenotifyMessage(
  poll: Pick<PollRow, "title" | "target_type" | "target_id" | "mention_everyone" | "lang" | "join_policy">,
  pollMessageId: string,
  participantIds: readonly string[],
) {
  const t = translator(poll.lang);
  const who =
    poll.join_policy === "open"
      ? t("チャンネルを見られる人なら、参加者でなくても回答できます。", "Anyone who can see this channel can answer, even if they aren't a participant yet.")
      : t("回答できるのは、この調整の参加者だけです。", "Only the participants of this poll can answer.");
  const text = t(
    `**${pollTitle(poll)}** の回答を受け付けています。${who}募集メッセージの［回答する］から入力できます。`,
    `**${pollTitle(poll)}** is accepting answers. ${who} Press [Answer] on the poll message to enter your availability.`,
  );
  return withPollMention(poll, text, pollMessageId, participantIds);
}

/**
 * 予定のリマインド（§5.7）。日付で書く。時刻のある予定は Discord のタイムスタンプ記法（見る人のタイムゾーンで日付と時刻を表示）、
 * 終日の予定は調整のタイムゾーンでの日付（例: 11/7(土)）。メンションは公開時のお知らせと同じ。
 * 募集メッセージがあれば、その返信にしてリンクも添える
 */
export function buildDayReminderMessage(
  poll: Pick<PollRow, "title" | "target_type" | "target_id" | "mention_everyone" | "guild_id" | "channel_id" | "message_id" | "lang">,
  when: { startAt: number; allDay: boolean; timezone: string },
  participantIds: readonly string[],
) {
  const t = translator(poll.lang);
  const link = poll.message_id ? `\n${messageLink(poll.guild_id, poll.channel_id, poll.message_id)}` : "";
  const title = pollTitle(poll);
  const text = when.allDay
    ? t(`**${title}** は ${formatDate(when.startAt, when.timezone)} です（終日）。${link}`, `**${title}** is on ${formatDate(when.startAt, when.timezone, "en")} (all day).${link}`)
    : t(`**${title}** は <t:${when.startAt}:f> からです。${link}`, `**${title}** starts at <t:${when.startAt}:f>.${link}`);
  return withPollMention(poll, text, poll.message_id, participantIds);
}

/**
 * 確定のお知らせ（§4.3）。いま確定している日時と、前回のお知らせのあとに取り消した日時をまとめて書く。
 * mention のときは、公開時のお知らせ（§5.5）と同じく、参加者をロールで決めた調整はそのロールを、手動で決めた調整は参加者 1 人ずつを、
 * それ以外は @everyone をメンションする
 */
export function buildFixedMessage(
  poll: Pick<PollRow, "title" | "target_type" | "target_id" | "mention_everyone" | "lang">,
  fixed: readonly { when: string; note: string | null }[],
  cancelled: readonly string[],
  mention: boolean,
  participantIds: readonly string[],
) {
  const t = translator(poll.lang);
  const lines = [t(`**${pollTitle(poll)}** の日程のお知らせ`, `**${pollTitle(poll)}**: schedule update`)];
  if (fixed.length) lines.push(t("確定した日時:", "Confirmed dates:"), ...fixed.map((f) => `・${f.when}${f.note ? t(`（${f.note}）`, ` (${f.note})`) : ""}`));
  else lines.push(t("確定している日時はありません。", "No dates are confirmed."));
  if (cancelled.length) lines.push(t("確定を取り消した日時:", "Cancelled dates:"), ...cancelled.map((w) => `・~~${w}~~`));
  const text = lines.join("\n");
  return mention ? withPollMention(poll, text, null, participantIds) : { content: text, allowed_mentions: { parse: [] as string[] } };
}

/**
 * お知らせのメンションの相手（security-design E-3）。
 * 参加者をロールで決めた調整はそのロール、手動で決めた調整は参加者 1 人ずつ、それ以外は @everyone。
 * 手動の調整で参加者が LIMITS.manualMentionMax 人を超えると 1 人ずつはメンションせず、主催者が選んでいれば（mention_everyone）@everyone、
 * 選んでいなければメンションしない
 */
export function pollMentionTarget(poll: Pick<PollRow, "target_type" | "target_id" | "mention_everyone">, participantCount: number): "role" | "users" | "everyone" | "none" {
  if (poll.target_type === "role" && poll.target_id && /^\d{17,20}$/.test(poll.target_id)) return "role";
  if (poll.target_type !== "manual") return "everyone";
  if (participantCount <= LIMITS.manualMentionMax) return "users";
  return poll.mention_everyone === 1 ? "everyone" : "none";
}

/** 本文の最後の行で、pollMentionTarget の相手にメンションする。participantIds は手動の調整のときだけ使う */
function withPollMention(poll: Pick<PollRow, "target_type" | "target_id" | "mention_everyone">, text: string, replyTo: string | null, participantIds: readonly string[]) {
  const reply = replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {};
  const ids = [...new Set(participantIds)];
  switch (pollMentionTarget(poll, ids.length)) {
    case "role":
      return { content: `${text}\n<@&${poll.target_id}>`, allowed_mentions: { parse: [] as string[], roles: [poll.target_id!], replied_user: false }, ...reply };
    case "users": {
      const m = appendUserMentions(text, ids);
      return { content: m.content, allowed_mentions: { parse: [] as string[], users: m.ids, replied_user: false }, ...reply };
    }
    case "everyone":
      return { content: `${text}\n@everyone`, allowed_mentions: { parse: ["everyone"], replied_user: false }, ...reply };
    case "none":
      return { content: text, allowed_mentions: { parse: [] as string[], replied_user: false }, ...reply };
  }
}

export function messageLink(guildId: string, channelId: string, messageId: string): string {
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}
