// スラッシュコマンドの定義と登録（docs/design.md §4.4）
// Bot トークンは Cloudflare にだけ置くため、登録は Worker 自身が行う。
// 定義が変わったときだけ（meta テーブルの版と比べて）Discord に登録し直す。
import type { Env } from "../core/env";
import { sha256Hex } from "../core/lib";
import { discord } from "./rest";

function commandDef(name: string) {
  return {
    name,
    type: 1,
    description: "Create a schedule poll for this channel",
    description_localizations: { ja: "このチャンネルで日程調整を作成します（何も指定せずに実行できます）" },
    contexts: [0], // ギルド内のみ
    integration_types: [0], // ギルドインストールのみ
    options: [
      {
        type: 3,
        name: "title",
        description: "Title (can be entered later on the web page)",
        description_localizations: { ja: "タイトル（あとで Web 画面でも入力できます）" },
        max_length: 100,
        required: false,
      },
      {
        type: 8,
        name: "role",
        description: "Participants are members with this role",
        description_localizations: { ja: "このロールのメンバーを参加者にする" },
        required: false,
      },
      {
        type: 4,
        name: "deadline",
        description: "Days from publishing to the deadline (default 7)",
        description_localizations: { ja: "公開から締切までの日数（既定 7 日）" },
        min_value: 1,
        max_value: 90,
        required: false,
      },
    ],
  };
}

/**
 * 作成した調整の一覧・使い方・サーバー既定値の設定を開くコマンド（§4.4）。
 * `/schedule` は実行すると下書きを作るので、管理だけしたいときに下書きを作らずに済むよう、別のコマンドにする
 */
export const MANAGE_COMMAND = "schedule-manage";

const manageDef = {
  name: MANAGE_COMMAND,
  type: 1,
  description: "Open your polls, help and server defaults (doesn't create a poll)",
  description_localizations: { ja: "作成した調整の一覧・使い方・サーバー既定値の設定を開きます（調整は作りません）" },
  contexts: [0],
  integration_types: [0],
};

export const COMMANDS = [commandDef("schedule"), commandDef("di"), manageDef];

/** この isolate で確認済みの版（同じ isolate では D1 を読み直さない） */
let confirmedVersion: string | null = null;

/** テスト用: 確認済みの記録を消す */
export function resetCommandsCache(): void {
  confirmedVersion = null;
}

export async function syncCommands(env: Env, opts: { force?: boolean } = {}): Promise<void> {
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_APPLICATION_ID) return;
  const version = await sha256Hex(JSON.stringify(COMMANDS) + env.DISCORD_APPLICATION_ID);
  if (!opts.force && confirmedVersion === version) return;
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'commands_version'").first<{ value: string }>();
  if (row?.value === version) {
    confirmedVersion = version;
    return;
  }
  await discord(env, "PUT", `/applications/${env.DISCORD_APPLICATION_ID}/commands`, COMMANDS);
  await env.DB.prepare("INSERT INTO meta (key, value) VALUES ('commands_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(version)
    .run();
  confirmedVersion = version;
  console.log(JSON.stringify({ event: "commands_registered" }));
}
