-- 参加者を手動で決めた調整で、参加者が 20 人を超えて 1 人ずつメンションできないとき、代わりに @everyone をメンションするか（docs/design.md §5.5）。
-- 主催者が S2 で選ぶ。0 = メンションせずに投稿する（既定）、1 = @everyone をメンションする
ALTER TABLE polls ADD COLUMN mention_everyone INTEGER NOT NULL DEFAULT 0 CHECK (mention_everyone IN (0, 1));
