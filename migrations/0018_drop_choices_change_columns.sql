-- 使わなくなった列を消す（docs/design.md §6.9.4）
-- choices_changed_at・choices_ack_version: 公開後は選択肢を変更できなくしたので、「選択肢が変更されました」の知らせに使っていた列が要らなくなった
-- 注意: マイグレーションはデプロイより先に当たる。この変更より前の Worker はこれらの列を読み書きするので、
-- マイグレーションのあと新しい Worker に切り替わるまでの間は、調整の読み込みと選択肢の保存がエラーになる（利用者の判断で、同じデプロイで消す）
ALTER TABLE polls DROP COLUMN choices_changed_at;
ALTER TABLE participants DROP COLUMN choices_ack_version;
