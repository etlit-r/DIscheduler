// Worker と Web 画面で共有する型・定数・集計ロジック
// （docs/design.md §6.9 回答の選択肢、§6.9.3 集計と最有力候補）

import { epochToZoned, zonedToEpoch } from "./time";
export type ChoiceKind = "ok" | "maybe" | "ng";
export type ChoiceColor = "green" | "teal" | "yellow" | "orange" | "red" | "gray";
export type PollStatus = "draft" | "open" | "closed" | "fixed";
export type Role = "organizer" | "participant";
export type Purpose = "edit" | "answer" | "view";

export const LIMITS = {
  titleMax: 100,
  descriptionMax: 1000,
  commentMax: 100,
  slotsMax: 30,
  participantsMax: 100,
  /** 参加者を手動で決めた調整のお知らせで、1 人ずつメンションできる人数（超えたら @everyone にするかを主催者が選ぶ。§5.5） */
  manualMentionMax: 20,
  choicesMin: 2,
  choicesMax: 5,
  choiceSymbolGraphemesMax: 2,
  choiceLabelMax: 10,
  choiceScoreMax: 10,
  displayNameMax: 64,
  bodyBytesMax: 32 * 1024,
  /** 新しく足す候補は、今日から何か月先の同じ日までにするか（§6.3） */
  slotAheadMonths: 6,
} as const;

export const CHOICE_COLORS: readonly ChoiceColor[] = ["green", "teal", "yellow", "orange", "red", "gray"];
export const CHOICE_KINDS: readonly ChoiceKind[] = ["ok", "maybe", "ng"];

export const KIND_LABEL: Record<ChoiceKind, string> = {
  ok: "参加できる",
  maybe: "未定",
  ng: "参加できない",
};

export const KIND_LABEL_EN: Record<ChoiceKind, string> = {
  ok: "Available",
  maybe: "Maybe",
  ng: "Not available",
};

export const DEFAULT_SCORE: Record<ChoiceKind, number> = { ok: 4, maybe: 2, ng: 0 };
export const DEFAULT_COLOR: Record<ChoiceKind, ChoiceColor> = { ok: "green", maybe: "yellow", ng: "red" };

export interface ChoiceInput {
  symbol: string;
  label: string;
  kind: ChoiceKind;
  score: number;
  color: ChoiceColor;
}

export interface ChoiceTemplate {
  id: string;
  name: string;
  choices: ChoiceInput[];
}

/** ひな形（§6.9.2）。先頭が既定 */
export const CHOICE_TEMPLATES: readonly ChoiceTemplate[] = [
  {
    id: "standard",
    name: "標準",
    choices: [
      { symbol: "○", label: "参加", kind: "ok", score: 4, color: "green" },
      { symbol: "△", label: "未定", kind: "maybe", score: 2, color: "yellow" },
      { symbol: "×", label: "不可", kind: "ng", score: 0, color: "red" },
    ],
  },
  {
    id: "binary",
    name: "2 択",
    choices: [
      { symbol: "○", label: "参加", kind: "ok", score: 4, color: "green" },
      { symbol: "×", label: "不可", kind: "ng", score: 0, color: "red" },
    ],
  },
  {
    id: "four",
    name: "4 段階",
    choices: [
      { symbol: "◎", label: "ぜひ参加", kind: "ok", score: 5, color: "green" },
      { symbol: "○", label: "参加できる", kind: "ok", score: 4, color: "teal" },
      { symbol: "△", label: "未定", kind: "maybe", score: 2, color: "yellow" },
      { symbol: "×", label: "不可", kind: "ng", score: 0, color: "red" },
    ],
  },
  {
    id: "time",
    name: "時間の条件つき",
    choices: [
      { symbol: "○", label: "参加", kind: "ok", score: 4, color: "green" },
      { symbol: "遅", label: "遅刻", kind: "maybe", score: 2, color: "teal" },
      { symbol: "早", label: "早退", kind: "maybe", score: 2, color: "orange" },
      { symbol: "×", label: "不可", kind: "ng", score: 0, color: "red" },
    ],
  },
];

/** 英語のひな形（§6.12）。並びと区分・点数・色は日本語のひな形と同じ */
export const CHOICE_TEMPLATES_EN: readonly ChoiceTemplate[] = [
  {
    id: "standard",
    name: "Standard",
    choices: [
      { symbol: "○", label: "Yes", kind: "ok", score: 4, color: "green" },
      { symbol: "△", label: "Maybe", kind: "maybe", score: 2, color: "yellow" },
      { symbol: "×", label: "No", kind: "ng", score: 0, color: "red" },
    ],
  },
  {
    id: "binary",
    name: "Yes / No",
    choices: [
      { symbol: "○", label: "Yes", kind: "ok", score: 4, color: "green" },
      { symbol: "×", label: "No", kind: "ng", score: 0, color: "red" },
    ],
  },
  {
    id: "four",
    name: "4 levels",
    choices: [
      { symbol: "◎", label: "Definitely", kind: "ok", score: 5, color: "green" },
      { symbol: "○", label: "Yes", kind: "ok", score: 4, color: "teal" },
      { symbol: "△", label: "Maybe", kind: "maybe", score: 2, color: "yellow" },
      { symbol: "×", label: "No", kind: "ng", score: 0, color: "red" },
    ],
  },
  {
    id: "time",
    name: "With time notes",
    choices: [
      { symbol: "○", label: "Yes", kind: "ok", score: 4, color: "green" },
      { symbol: "L", label: "Late", kind: "maybe", score: 2, color: "teal" },
      { symbol: "E", label: "Early exit", kind: "maybe", score: 2, color: "orange" },
      { symbol: "×", label: "No", kind: "ng", score: 0, color: "red" },
    ],
  },
];

/** 言語に合ったひな形 */
export function choiceTemplates(lang: "ja" | "en"): readonly ChoiceTemplate[] {
  return lang === "en" ? CHOICE_TEMPLATES_EN : CHOICE_TEMPLATES;
}

/** answers.prev_choice_id で「確定時点では未回答だった」を表す値 */
export const UNANSWERED = "";

export interface ChoiceLike {
  id: string;
  kind: ChoiceKind;
  score: number;
}

export interface AnswerLike {
  slotId: string;
  userId: string;
  choiceId: string;
}

export interface SlotLike {
  id: string;
  startAt: number;
  /** 確定した候補か（★の判定から外す。§6.9.3） */
  fixed?: boolean;
}

export interface SlotTally {
  slotId: string;
  /** 選択肢 ID → 人数 */
  byChoice: Record<string, number>;
  ok: number;
  maybe: number;
  ng: number;
  answered: number;
  score: number;
}

/** 候補ごとの集計（未回答は数えない） */
export function tally(slots: readonly SlotLike[], choices: readonly ChoiceLike[], answers: readonly AnswerLike[]): Map<string, SlotTally> {
  const choiceById = new Map(choices.map((c) => [c.id, c]));
  const result = new Map<string, SlotTally>();
  for (const s of slots) {
    const byChoice: Record<string, number> = {};
    for (const c of choices) byChoice[c.id] = 0;
    result.set(s.id, { slotId: s.id, byChoice, ok: 0, maybe: 0, ng: 0, answered: 0, score: 0 });
  }
  for (const a of answers) {
    const t = result.get(a.slotId);
    const c = choiceById.get(a.choiceId);
    if (!t || !c) continue;
    t.byChoice[c.id] = (t.byChoice[c.id] ?? 0) + 1;
    t[c.kind] += 1;
    t.answered += 1;
    t.score += c.score;
  }
  return result;
}

/** ★を付ける候補の数の上限。いちばん良い候補がこれより多く並んだら、どれにも付けない（絞れていないため） */
export const BEST_SLOTS_MAX = 3;

/**
 * 最有力候補（★）の判定（§6.9.3）
 * 1. ng が少ない 2. 点数の合計が大きい 3. ok が多い、で比べ、いちばん良い候補をすべて返す（同じ成績なら複数）。
 * その数が BEST_SLOTS_MAX を超えたとき（全部同じ成績のときなど）と、誰も回答していないときは空。
 * 確定した候補（fixed）は「確定」と表示するので、★の判定から外す（同じ成績の件数にも数えない）
 */
export function bestSlotIds(slots: readonly SlotLike[], tallies: Map<string, SlotTally>): Set<string> {
  let top: SlotTally | null = null;
  let ids: string[] = [];
  for (const slot of slots) {
    if (slot.fixed) continue;
    const t = tallies.get(slot.id);
    if (!t || t.answered === 0) continue;
    const cmp = top ? compareTally(t, top) : -1;
    if (cmp < 0) {
      top = t;
      ids = [slot.id];
    } else if (cmp === 0) ids.push(slot.id);
  }
  return new Set(ids.length <= BEST_SLOTS_MAX ? ids : []);
}

/** 成績だけの比較（負なら a が上）。日時は見ない */
function compareTally(ta: SlotTally, tb: SlotTally): number {
  if (ta.ng !== tb.ng) return ta.ng - tb.ng;
  if (ta.score !== tb.score) return tb.score - ta.score;
  return tb.ok - ta.ok;
}

/** 並び順「点数の高い順」用の比較（負なら a が上） */
export function compareSlots(a: SlotLike, ta: SlotTally, b: SlotLike, tb: SlotTally): number {
  return compareTally(ta, tb) || a.startAt - b.startAt;
}

/** 締切を過ぎたかを含めた実際の状態（Cron の状態変更を待たない） */
export function effectiveStatus(status: PollStatus, deadlineAt: number | null, now: number): PollStatus {
  if (status === "open" && deadlineAt !== null && deadlineAt <= now) return "closed";
  return status;
}

/** 回答を入力・変更できる状態か（§4.2） */
export function canAnswer(status: PollStatus): boolean {
  return status === "open" || status === "closed" || status === "fixed";
}

/** 予定のリマインドの既定（当日の 17 時。§5.7） */
export const DEFAULT_REMIND = { dayOffset: 0, hour: 17 } as const;

/**
 * 確定した日時のリマインドを送る時刻（UNIX 秒。§5.7）。
 * 予定の日付（調整のタイムゾーン）の dayOffset 日前の hour 時。予定が始まってから（終日の予定はその日が終わってから）になるなら null（送らない）
 */
export function reminderAt(slot: { startAt: number; allDay: boolean }, tz: string, dayOffset: number, hour: number): number | null {
  const p = epochToZoned(slot.startAt, tz);
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day - dayOffset));
  const at = zonedToEpoch(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, 0, tz);
  const limit = slot.allDay ? slot.startAt + 24 * 3600 : slot.startAt;
  return at < limit ? at : null;
}
