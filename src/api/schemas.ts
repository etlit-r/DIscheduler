// Web API の入力スキーマ（未知のキーは拒否する。docs/design.md §8.1）
import * as v from "valibot";
import { CHOICE_COLORS, CHOICE_KINDS, LIMITS } from "../shared/model";
import { vmsg } from "../shared/i18n";
import { charLength, graphemeLength, hasControlChars, hasControlCharsExceptNewline, isSafeChoiceText } from "../shared/text";

const id = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{22}$/));
const snowflake = v.pipe(v.string(), v.regex(/^\d{17,20}$/));
const epoch = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(4102444800));

const singleLine = (max: number) =>
  v.pipe(
    v.string(),
    v.trim(),
    v.check((s) => charLength(s) >= 1 && charLength(s) <= max, vmsg(`1〜${max} 文字で入力してください`, `Enter 1 to ${max} characters`)),
    v.check((s) => !hasControlChars(s), vmsg("使えない文字が含まれています", "Contains characters that can't be used")),
  );

export const SessionBody = v.strictObject({ token: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{43}$/)) });

/** 主催者の調整一覧から調整を開く（docs/design.md §6.11） */
export const OpenPollBody = v.strictObject({ to: v.picklist(["edit", "summary"]) });

export const PatchPollBody = v.strictObject({
  updatedAt: v.optional(epoch),
  title: v.optional(singleLine(LIMITS.titleMax)),
  description: v.optional(
    v.nullable(
      v.pipe(
        v.string(),
        v.check((s) => charLength(s) <= LIMITS.descriptionMax, vmsg(`${LIMITS.descriptionMax} 文字以内で入力してください`, `Enter up to ${LIMITS.descriptionMax} characters`)),
        v.check((s) => !hasControlCharsExceptNewline(s), vmsg("使えない文字が含まれています", "Contains characters that can't be used")),
      ),
    ),
  ),
  deadlineAt: v.optional(epoch),
  timezone: v.optional(v.pipe(v.string(), v.maxLength(64))),
  timezoneAuto: v.optional(v.boolean()),
  // 予定のリマインド（§5.7）: 当日（0）か前日（1）の何時（0〜23）に送るか
  remindDayOffset: v.optional(v.picklist([0, 1])),
  remindHour: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(23))),
  members: v.optional(v.picklist(["auto", "manual"])),
  roleId: v.optional(v.nullable(snowflake)),
  joinPolicy: v.optional(v.picklist(["closed", "open"])),
  // 手動の調整で参加者が多く 1 人ずつメンションできないとき、代わりに @everyone をメンションするか（§5.5）
  mentionEveryone: v.optional(v.boolean()),
});

export const SlotsBody = v.strictObject({
  updatedAt: v.optional(epoch),
  slots: v.pipe(
    v.array(
      v.strictObject({
        id: v.nullable(id),
        startAt: epoch,
        endAt: v.nullable(epoch),
        allDay: v.boolean(),
      }),
    ),
    v.maxLength(LIMITS.slotsMax, vmsg(`候補は ${LIMITS.slotsMax} 件までです`, `You can add up to ${LIMITS.slotsMax} date options`)),
  ),
});

const choiceText = (maxGraphemes: number, maxChars: number) =>
  v.pipe(
    v.string(),
    v.trim(),
    v.check((s) => graphemeLength(s) >= 1 && graphemeLength(s) <= maxGraphemes && charLength(s) <= maxChars, vmsg("長さが正しくありません", "The length is not valid")),
    v.check(isSafeChoiceText, vmsg("使えない文字が含まれています", "Contains characters that can't be used")),
  );

export const ChoicesBody = v.strictObject({
  choicesVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  choices: v.pipe(
    v.array(
      v.strictObject({
        id: v.nullable(id),
        symbol: choiceText(LIMITS.choiceSymbolGraphemesMax, 8),
        label: choiceText(LIMITS.choiceLabelMax, LIMITS.choiceLabelMax),
        kind: v.picklist(CHOICE_KINDS as ["ok", "maybe", "ng"]),
        score: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(LIMITS.choiceScoreMax)),
        color: v.picklist(CHOICE_COLORS as ["green", "teal", "yellow", "orange", "red", "gray"]),
      }),
    ),
    v.minLength(LIMITS.choicesMin, vmsg(`選択肢は ${LIMITS.choicesMin} 個以上にしてください`, `Add at least ${LIMITS.choicesMin} answer choices`)),
    v.maxLength(LIMITS.choicesMax, vmsg(`選択肢は ${LIMITS.choicesMax} 個までです`, `You can add up to ${LIMITS.choicesMax} answer choices`)),
  ),
  reassign: v.pipe(v.array(v.strictObject({ from: id, to: id })), v.maxLength(LIMITS.choicesMax)),
});

export const ParticipantsBody = v.strictObject({
  add: v.pipe(v.array(snowflake), v.maxLength(25)),
  remove: v.pipe(v.array(snowflake), v.maxLength(LIMITS.participantsMax)),
});

export const AnswersBody = v.strictObject({
  choicesVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  answers: v.pipe(v.array(v.strictObject({ slotId: id, choiceId: id })), v.maxLength(LIMITS.slotsMax)),
  comment: v.nullable(
    v.pipe(
      v.string(),
      v.trim(),
      v.check((s) => charLength(s) <= LIMITS.commentMax, vmsg(`${LIMITS.commentMax} 文字以内で入力してください`, `Enter up to ${LIMITS.commentMax} characters`)),
      v.check((s) => !hasControlChars(s), vmsg("使えない文字が含まれています", "Contains characters that can't be used")),
    ),
  ),
});

/** Discord イベントの内容（確定のお知らせのときに登録する。§4.3） */
const EventBody = v.strictObject({
  type: v.picklist(["voice", "external"]),
  channelId: v.nullable(snowflake),
  location: v.nullable(singleLine(100)),
});

export const FixBody = v.strictObject({
  slotId: id,
  // Discord イベントは確定のお知らせのときに登録する。デプロイ前に開いた画面が送ってくる値は受け付けて、使わない
  event: v.optional(v.nullable(EventBody)),
});

/**
 * 確定のお知らせ（確定日と取り消しをまとめて投稿する。§4.3）。
 * event を渡すと、確定したすべての日時に、同じ内容の Discord イベントを登録する（登録済みならこの内容に更新する）
 */
export const AnnounceBody = v.strictObject({
  mention: v.boolean(),
  // 手動の調整で参加者が多く 1 人ずつメンションできないとき、画面で「@everyone にメンションしてお知らせする」を見て選んだか（§5.5）。
  // 画面を開いたあとで参加者の数が変わっても、画面に出ていなかった @everyone にはしない
  everyone: v.optional(v.boolean()),
  event: v.optional(v.nullable(EventBody)),
});

/** お知らせをせずに、確定したすべての日時へ Discord イベントを登録する（§4.3） */
export const EventsBody = v.strictObject({
  event: EventBody,
});

/**
 * 画面で起きた、利用者には直せないエラーの知らせ（§12 の監視）。
 * - http: DIscheduler の JSON でない失敗の応答（Cloudflare が返したエラーページなど）。調整・候補の ID は画面で「:id」に、
 *   数字の ID は「:n」に伏せてから送る。問い合わせの文字列（?q=...）は送らない
 * - script: 画面のプログラムの不具合（予期しない例外）。エラーの文と、画面のプログラムの中の位置だけ
 */
export const ClientErrorBody = v.variant("kind", [
  v.strictObject({
    kind: v.literal("http"),
    status: v.pipe(v.number(), v.integer(), v.minValue(100), v.maxValue(599)),
    method: v.picklist(["GET", "POST", "PUT", "PATCH", "DELETE"]),
    path: v.pipe(v.string(), v.maxLength(120), v.regex(/^\/api(\/(?:[a-z][a-z0-9-]*|:id|:n)){1,6}$/)),
    /** 画面で失敗した時刻（秒） */
    at: epoch,
    /** Cloudflare の Ray ID（cf-ray ヘッダー）。なければ null */
    ray: v.nullable(v.pipe(v.string(), v.regex(/^[0-9a-f]{16}(-[A-Z]{3})?$/))),
  }),
  v.strictObject({
    kind: v.literal("script"),
    message: v.pipe(v.string(), v.minLength(1), v.maxLength(200), v.check((t) => !hasControlChars(t))),
    /** 画面のプログラムの中の位置（/app/assets/….js:行:列）。分からなければ null */
    where: v.nullable(v.pipe(v.string(), v.maxLength(120), v.regex(/^\/app\/assets\/[A-Za-z0-9._-]+\.js:\d{1,7}:\d{1,7}$/))),
    at: epoch,
  }),
]);
