import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/core/env";
import { ALICE, call, CHANNEL, GUILD, mockDiscord, ORGANIZER, ORIGIN, OUTSIDER, seedPoll, testEnv } from "./helpers";

let keys: CryptoKeyPair;
let publicHex: string;

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
  publicHex = Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("");
});
afterEach(() => vi.restoreAllMocks());

async function signed(body: unknown, opts: { tamper?: boolean; ts?: number } = {}): Promise<Request> {
  // Discord は押した人の言語（locale）を必ず付けて送る。指定のないテストは日本語の利用者として扱う
  const withLocale = body && typeof body === "object" && (body as { type?: number }).type !== 1 && !("locale" in body) ? { locale: "ja", ...body } : body;
  const text = JSON.stringify(withLocale);
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(ts + text)));
  const hex = Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`${ORIGIN}/discord/interactions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature-Ed25519": hex, "X-Signature-Timestamp": ts },
    body: opts.tamper ? text.replace("1", "2") : text,
  });
}

const e = () => testEnv({ DISCORD_PUBLIC_KEY: publicHex });
const member = (id: string, permissions = "1024") => ({ user: { id, username: `u${id.slice(-2)}` }, roles: [], permissions });

describe("署名検証（security-design S-1）", () => {
  it("正しい署名の PING に応答する", async () => {
    mockDiscord();
    const res = await call(await signed({ type: 1, id: "1", application_id: "1", token: "t" }), e());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: 1 });
  });

  it("改ざんされた本文は 401", async () => {
    const res = await call(await signed({ type: 1, id: "1", application_id: "1", token: "t" }, { tamper: true }), e());
    expect(res.status).toBe(401);
  });

  it("5 分より古い署名は 401（リプレイ対策）", async () => {
    const res = await call(await signed({ type: 1 }, { ts: Math.floor(Date.now() / 1000) - 400 }), e());
    expect(res.status).toBe(401);
  });

  it("署名がなければ 401", async () => {
    const res = await call(new Request(`${ORIGIN}/discord/interactions`, { method: "POST", body: "{}" }), e());
    expect(res.status).toBe(401);
  });
});

describe("/schedule と /di", () => {
  for (const name of ["schedule", "di"]) {
    it(`/${name} だけで下書きを作り、本人にだけ見えるリンクを返す`, async () => {
      const calls = mockDiscord((c) => {
        if (c.path === `/channels/${CHANNEL}`) return { id: CHANNEL, type: 0, permission_overwrites: [] };
        if (c.path === `/guilds/${GUILD}`) return { owner_id: ORGANIZER };
        if (c.path === `/guilds/${GUILD}/roles`) return [{ id: GUILD, name: "@everyone", permissions: "1024", position: 0 }];
        if (c.path.startsWith(`/guilds/${GUILD}/members?`)) return [member(ORGANIZER), member(ALICE), { user: { id: "1", username: "bot", bot: true }, roles: [] }];
        return {};
      });
      const res = await call(
        await signed({ type: 2, id: "9", application_id: "100000000000000001", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ORGANIZER), data: { name } }),
        e(),
      );
      expect(await res.json()).toEqual({ type: 5, data: { flags: 64 } });
      const edit = calls.find((c) => c.method === "PATCH" && c.path.includes("/messages/@original"))!;
      expect(edit).toBeTruthy();
      const json = JSON.stringify(edit.body);
      expect(json).toContain("/l#t=");
      expect(json).toContain("調整を作成する");
      // ロールを指定していないので、ロールの指定をすすめる
      expect(json).toContain("参加者はロールで決めるのがおすすめです。");
      const db = (env as unknown as Env).DB;
      const poll = await db.prepare("SELECT id, status, title, join_policy FROM polls WHERE organizer_id = ? AND channel_id = ? AND status = 'draft'").bind(ORGANIZER, CHANNEL).first<{ id: string; title: string | null; join_policy: string }>();
      expect(poll!.title).toBeNull();
      // 参加者以外が［回答する］を押したときは、既定でチャンネルを見られる人を参加者に追加する（§5.3）
      expect(poll!.join_policy).toBe("open");
      const ps = await db.prepare("SELECT user_id FROM participants WHERE poll_id = ?").bind(poll!.id).all<{ user_id: string }>();
      expect(ps.results.map((p) => p.user_id).sort()).toEqual([ORGANIZER, ALICE].sort()); // Bot は除外
    });
  }

  it("英語の利用者には英語で返し、調整の言語と最初の選択肢も英語にする。日本語で使い回すと日本語に戻す（§6.12）", async () => {
    const db = (env as unknown as Env).DB;
    await db.prepare("DELETE FROM polls WHERE organizer_id = ?").bind(ORGANIZER).run();
    const calls = mockDiscord((c) => {
      if (c.path === `/channels/${CHANNEL}`) return { id: CHANNEL, type: 0, permission_overwrites: [] };
      if (c.path === `/guilds/${GUILD}`) return { owner_id: ORGANIZER };
      if (c.path === `/guilds/${GUILD}/roles`) return [{ id: GUILD, name: "@everyone", permissions: "1024", position: 0 }];
      if (c.path.startsWith(`/guilds/${GUILD}/members?`)) return [member(ORGANIZER)];
      return {};
    });
    const cmd = async (locale: string) =>
      call(await signed({ type: 2, id: "9", application_id: "100000000000000001", token: "tok", locale, guild_id: GUILD, channel_id: CHANNEL, member: member(ORGANIZER), data: { name: "schedule" } }), e());
    await cmd("en-US");
    const reply = JSON.stringify(calls.filter((c) => c.method === "PATCH" && c.path.includes("/messages/@original")).at(-1)!.body);
    expect(reply).toContain("Create the poll");
    expect(reply).not.toMatch(/[ぁ-ん]/);
    const poll = await db.prepare("SELECT id, lang FROM polls WHERE organizer_id = ? AND status = 'draft'").bind(ORGANIZER).first<{ id: string; lang: string }>();
    expect(poll!.lang).toBe("en");
    const labels = async () => (await db.prepare("SELECT label FROM choices WHERE poll_id = ? ORDER BY position").bind(poll!.id).all<{ label: string }>()).results.map((r) => r.label);
    expect(await labels()).toEqual(["Yes", "Maybe", "No"]);
    await cmd("ja");
    expect((await db.prepare("SELECT lang FROM polls WHERE id = ?").bind(poll!.id).first<{ lang: string }>())!.lang).toBe("ja");
    expect(await labels()).toEqual(["参加", "未定", "不可"]);
  });

  it("英語の利用者には、［使い方］［サーバー既定値の設定］と場所の入力フォームも英語で返す（§6.12）", async () => {
    mockDiscord();
    const press = async (customId: string, perms = "1024") =>
      (await (
        await call(
          await signed({ type: 3, id: "9", application_id: "1", token: "tok", locale: "en-GB", guild_id: GUILD, channel_id: CHANNEL, member: member(ORGANIZER, perms), data: { custom_id: customId } }),
          e(),
        )
      ).json()) as unknown;
    const ADMIN = String(1n << 5n);
    for (const [id, perms, word] of [["help", "1024", "How to use DIscheduler"], ["settings", ADMIN, "Defaults for this server"], ["settings_location", ADMIN, "Event location"], ["settings", "1024", "Manage Server"]] as const) {
      const body = JSON.stringify(await press(id, perms));
      expect(body).toContain(word);
      expect(body).not.toMatch(/[ぁ-ん]/);
    }
  });

  it("未入力の下書きは使い回す", async () => {
    mockDiscord((c) => {
      if (c.path === `/channels/${CHANNEL}`) return { id: CHANNEL, type: 0, permission_overwrites: [] };
      if (c.path === `/guilds/${GUILD}`) return { owner_id: ORGANIZER };
      if (c.path === `/guilds/${GUILD}/roles`) return [{ id: GUILD, name: "@everyone", permissions: "1024", position: 0 }];
      if (c.path.startsWith(`/guilds/${GUILD}/members?`)) return [member(ORGANIZER)];
      return {};
    });
    const cmd = async () =>
      call(await signed({ type: 2, id: "9", application_id: "100000000000000001", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ORGANIZER), data: { name: "schedule" } }), e());
    await cmd();
    await cmd();
    await cmd();
    const n = await (env as unknown as Env).DB.prepare("SELECT COUNT(*) AS n FROM polls WHERE organizer_id = ? AND status = 'draft'").bind(ORGANIZER).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });
});

describe("Bot がチャンネルを見られない・投稿できないとき（§5.2）", () => {
  const USER = "400000000000000055";
  const VIEW = 1n << 10n, SEND = 1n << 11n, EMBED = 1n << 14n, THREAD_SEND = 1n << 38n;
  const perms = (...bits: bigint[]) => bits.reduce((a, b) => a | b, 0n).toString();
  const drafts = async () => (await (env as unknown as Env).DB.prepare("SELECT COUNT(*) AS n FROM polls WHERE organizer_id = ?").bind(USER).first<{ n: number }>())!.n;
  const schedule = async (appPermissions: string | undefined, channelType = 0, locale = "ja") =>
    call(
      await signed({
        type: 2, id: "9", application_id: "100000000000000001", token: "tok", locale, guild_id: GUILD, channel_id: CHANNEL,
        channel: { id: CHANNEL, type: channelType }, member: member(USER), data: { name: "schedule" },
        ...(appPermissions === undefined ? {} : { app_permissions: appPermissions }),
      }),
      e(),
    );
  const body = async (res: Response) => (await res.json()) as { type: number; data: { content: string; flags: number } };

  it("Bot がチャンネルを見られなければ、下書きを作らずに、足りない権限を本人にだけ伝える", async () => {
    mockDiscord();
    const b = await body(await schedule(perms(SEND, EMBED)));
    expect(b.type).toBe(4);
    expect(b.data.flags & 64).toBe(64);
    expect(b.data.content).toContain("見られないため");
    expect(b.data.content).toContain("「チャンネルを見る」");
    expect(b.data.content).not.toContain("「メッセージを送信」");
    expect(await drafts()).toBe(0);
  });

  it("見られても投稿できなければ、足りない権限を全部挙げる（英語でも）", async () => {
    mockDiscord();
    const b = await body(await schedule(perms(VIEW), 0, "en-US"));
    expect(b.data.content).toContain("doesn't have permission to post");
    expect(b.data.content).toContain('"Send Messages", "Embed Links"');
    expect(await drafts()).toBe(0);
  });

  it("スレッドでは「スレッドでメッセージを送信」を確かめる", async () => {
    mockDiscord();
    const b = await body(await schedule(perms(VIEW, SEND, EMBED), 11));
    expect(b.data.content).toContain("「スレッドでメッセージを送信」");
    const ok = await schedule(perms(VIEW, THREAD_SEND, EMBED), 11);
    expect((await body(ok)).type).toBe(5);
  });

  it("権限が揃っていれば（管理者権限も含む）、これまでどおり下書きを作る。権限が届かないときは確かめない", async () => {
    mockDiscord();
    expect((await body(await schedule(perms(VIEW, SEND, EMBED)))).type).toBe(5);
    expect((await body(await schedule(perms(1n << 3n)))).type).toBe(5);
    expect((await body(await schedule(undefined))).type).toBe(5);
  });

  it("参加者の自動設定でチャンネルを読めなかったときは、その理由を伝えて手動にする", async () => {
    const { extractParticipants } = await import("../src/discord/members");
    mockDiscord((c) => (c.path === `/channels/${CHANNEL}` ? new Response(JSON.stringify({ code: 50001, message: "Missing Access" }), { status: 403 }) : {}));
    const r = await extractParticipants(e(), GUILD, CHANNEL, null);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("no_channel_access");
      expect(r.message.ja).toContain("見られないため");
    }
  });
});

describe("募集メッセージのボタン", () => {
  it("参加者でない人にはリンクを発行しない", async () => {
    const s = await seedPoll();
    const calls = mockDiscord();
    await call(
      await signed({ type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(OUTSIDER), data: { custom_id: `answer:${s.pollId}` } }),
      e(),
    );
    const edit = calls.find((c) => c.path.includes("/messages/@original"))!;
    expect(JSON.stringify(edit.body)).not.toContain("/l#t=");
  });

  it("別のチャンネルから押された custom_id は拒否する", async () => {
    const s = await seedPoll();
    const calls = mockDiscord();
    await call(
      await signed({ type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: "399999999999999999", member: member(ALICE), data: { custom_id: `answer:${s.pollId}` } }),
      e(),
    );
    expect(JSON.stringify(calls.find((c) => c.path.includes("/messages/@original"))!.body)).not.toContain("/l#t=");
  });

  it("参加者には本人専用のリンクを発行する", async () => {
    const s = await seedPoll();
    const calls = mockDiscord();
    await call(
      await signed({ type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ALICE), data: { custom_id: `answer:${s.pollId}` } }),
      e(),
    );
    const body = calls.find((c) => c.path.includes("/messages/@original"))!.body as { content: string; allowed_mentions: unknown };
    expect(JSON.stringify(body)).toContain("/l#t=");
    // 応答に気づきやすくするため、押した本人だけをメンションする
    expect(body.content.startsWith(`<@${ALICE}> `)).toBe(true);
    expect(body.allowed_mentions).toEqual({ parse: [], users: [ALICE] });
  });

  it("join_policy=open なら、チャンネルを見られる人を参加者に追加する", async () => {
    const s = await seedPoll({ joinPolicy: "open" });
    const calls = mockDiscord();
    await call(
      await signed({ type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(OUTSIDER, "1024"), data: { custom_id: `answer:${s.pollId}` } }),
      e(),
    );
    expect(JSON.stringify(calls.find((c) => c.path.includes("/messages/@original"))!.body)).toContain("/l#t=");
  });
});

describe("参加者以外が［回答する］を押したとき（§5.3）", () => {
  const press = (who: string, pollId: string, perms = "1024") =>
    signed({ type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(who, perms), data: { custom_id: `answer:${pollId}` } });
  const reply = (calls: { path: string; body: unknown }[]) => JSON.stringify(calls.find((c) => c.path.includes("/messages/@original"))!.body);

  it("参加者以外は回答できない設定なら、その旨を伝える", async () => {
    const s = await seedPoll({ joinPolicy: "closed" });
    const calls = mockDiscord();
    await call(await press(OUTSIDER, s.pollId), e());
    expect(reply(calls)).toContain("参加者以外は回答できない設定です");
    expect(reply(calls)).not.toContain("/l#t=");
  });

  it("参加者でない主催者が押したら、回答できない理由と集計画面のリンクを返す（設定が閉じているとき）", async () => {
    const s = await seedPoll({ joinPolicy: "closed", participants: [ALICE] });
    const calls = mockDiscord();
    await call(await press(ORGANIZER, s.pollId), e());
    const body = reply(calls);
    expect(body).toContain("参加者には入っていないため回答できません");
    expect(body).toContain("集計を見る");
    expect(body).toContain("/l#t=");
  });

  it("参加者を追加できる設定なら、参加者でない主催者も参加者に追加して回答できる", async () => {
    const s = await seedPoll({ joinPolicy: "open", participants: [ALICE] });
    const calls = mockDiscord();
    await call(await press(ORGANIZER, s.pollId), e());
    expect(reply(calls)).toContain("回答する");
    const p = await (env as unknown as Env).DB.prepare("SELECT 1 AS x FROM participants WHERE poll_id = ? AND user_id = ?").bind(s.pollId, ORGANIZER).first();
    expect(p).not.toBeNull();
  });
});

describe("サーバーの既定値（§5.3.1）", () => {
  const ADMIN_PERMS = String((1n << 5n) | (1n << 10n)); // サーバー管理 + チャンネルを見る
  const ROLE = "900000000000000001";
  const guildMock = (c: { path: string }) => {
    if (c.path === `/channels/${CHANNEL}`) return { id: CHANNEL, type: 0, permission_overwrites: [] };
    if (c.path === `/guilds/${GUILD}`) return { owner_id: ORGANIZER };
    if (c.path === `/guilds/${GUILD}/roles`) return [{ id: GUILD, name: "@everyone", permissions: "1024", position: 0 }];
    if (c.path.startsWith(`/guilds/${GUILD}/members?`)) return [member(ORGANIZER), { ...member(ALICE), roles: [ROLE] }];
    if (c.path === `/guilds/${GUILD}/members/${ORGANIZER}`) return member(ORGANIZER);
    return {};
  };
  const component = (customId: string, perms: string, values?: string[]) =>
    signed({ type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ORGANIZER, perms), data: { custom_id: customId, values } });
  const schedule = (perms = "1024") =>
    signed({ type: 2, id: "9", application_id: "100000000000000001", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ORGANIZER, perms), data: { name: "schedule" } });
  const db = () => (env as unknown as Env).DB;
  beforeEach(async () => {
    await db().batch([db().prepare("DELETE FROM participants"), db().prepare("DELETE FROM polls"), db().prepare("DELETE FROM guild_settings")]);
  });

  it("サーバー管理の権限がない人は変更できない", async () => {
    mockDiscord();
    const res = await call(await component("settings_role", "1024", [ROLE]), e());
    expect(JSON.stringify(await res.json())).toContain("サーバー管理");
    expect(await db().prepare("SELECT * FROM guild_settings WHERE guild_id = ?").bind(GUILD).first()).toBeNull();
  });

  it("［サーバー既定値の設定］ボタンは管理者にだけ表示する", async () => {
    const calls = mockDiscord(guildMock);
    await call(await schedule("1024"), e());
    expect(JSON.stringify(calls.find((c) => c.path.includes("@original"))!.body)).not.toContain("サーバー既定値の設定");
    await db().prepare("DELETE FROM polls").run();
    const calls2 = mockDiscord(guildMock);
    await call(await schedule(ADMIN_PERMS), e());
    expect(JSON.stringify(calls2.find((c) => c.path.includes("@original"))!.body)).toContain("サーバー既定値の設定");
  });

  it("既定のロールを設定すると、/schedule でそのロールのメンバーが参加者になる", async () => {
    mockDiscord(guildMock);
    const res = await call(await component("settings_role", ADMIN_PERMS, [ROLE]), e());
    expect(((await res.json()) as { type: number }).type).toBe(7);
    await call(await schedule(), e());
    const poll = await db().prepare("SELECT id, target_type, target_id FROM polls WHERE organizer_id = ?").bind(ORGANIZER).first<{ id: string; target_type: string; target_id: string }>();
    expect(poll).toMatchObject({ target_type: "role", target_id: ROLE });
    const ps = await db().prepare("SELECT user_id FROM participants WHERE poll_id = ?").bind(poll!.id).all<{ user_id: string }>();
    expect(ps.results.map((p) => p.user_id)).toEqual([ALICE]);
  });

  it("既定を手動にすると、主催者だけが入った下書きになる", async () => {
    mockDiscord(guildMock);
    await call(await component("settings_mode", ADMIN_PERMS, ["manual"]), e());
    await call(await schedule(), e());
    const poll = await db().prepare("SELECT id, target_type FROM polls WHERE organizer_id = ?").bind(ORGANIZER).first<{ id: string; target_type: string }>();
    expect(poll!.target_type).toBe("manual");
    const ps = await db().prepare("SELECT user_id FROM participants WHERE poll_id = ?").bind(poll!.id).all<{ user_id: string }>();
    expect(ps.results.map((p) => p.user_id)).toEqual([ORGANIZER]);
  });

  it("既定のロールを持つ人がいなければ、チャンネルのメンバーにする", async () => {
    mockDiscord(guildMock);
    await call(await component("settings_role", ADMIN_PERMS, ["900000000000000002"]), e());
    await call(await schedule(), e());
    const poll = await db().prepare("SELECT target_type FROM polls WHERE organizer_id = ?").bind(ORGANIZER).first<{ target_type: string }>();
    expect(poll!.target_type).toBe("channel");
  });
});

describe("サーバーの既定値: イベントの場所（§5.3.1）", () => {
  const ADMIN = String(1n << 5n);
  const db = () => (env as unknown as Env).DB;
  const modalSubmit = (perms: string, value: string) =>
    signed({
      type: 5, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ORGANIZER, perms),
      data: { custom_id: "settings_location_modal", components: [{ type: 1, components: [{ type: 4, custom_id: "location", value }] }] },
    });
  beforeEach(async () => {
    await db().prepare("DELETE FROM guild_settings").run();
  });

  it("［イベントの場所を変更］で、入力欄のあるフォームを開く（管理者だけ）", async () => {
    mockDiscord();
    const btn = (perms: string) => signed({ type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ORGANIZER, perms), data: { custom_id: "settings_location" } });
    const ok = (await (await call(await btn(ADMIN), e())).json()) as { type: number; data: { custom_id: string } };
    expect(ok.type).toBe(9);
    expect(ok.data.custom_id).toBe("settings_location_modal");
    expect(JSON.stringify(await (await call(await btn("1024"), e())).json())).toContain("サーバー管理");
  });

  it("保存すると、参加者の決め方はそのままで、場所だけが変わる。空にすると「Discord」に戻る", async () => {
    mockDiscord();
    await db().prepare("INSERT INTO guild_settings (guild_id, mode, role_id, updated_by, updated_at) VALUES (?, 'manual', NULL, ?, 1)").bind(GUILD, ORGANIZER).run();
    const res = await call(await modalSubmit(ADMIN, "  第2会議室  "), e());
    const body = (await res.json()) as { type: number; data: { content: string } };
    expect(body.type).toBe(7);
    expect(body.data.content).toContain("第2会議室");
    expect(await db().prepare("SELECT mode, event_location FROM guild_settings WHERE guild_id = ?").bind(GUILD).first()).toEqual({ mode: "manual", event_location: "第2会議室" });
    await call(await modalSubmit(ADMIN, ""), e());
    expect(await db().prepare("SELECT event_location FROM guild_settings WHERE guild_id = ?").bind(GUILD).first()).toEqual({ event_location: null });
  });

  it("設定がないサーバーでも保存でき、参加者の決め方は初期値（チャンネル）になる", async () => {
    mockDiscord();
    await call(await modalSubmit(ADMIN, "オンライン"), e());
    expect(await db().prepare("SELECT mode, role_id, event_location FROM guild_settings WHERE guild_id = ?").bind(GUILD).first()).toEqual({ mode: "channel", role_id: null, event_location: "オンライン" });
  });

  const channelPick = (perms: string, id: string, type: number) =>
    signed({
      type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ORGANIZER, perms),
      data: { custom_id: "settings_channel", component_type: 8, values: [id], resolved: { channels: { [id]: { id, type } } } },
    });
  const VOICE = "300000000000000777";

  it("ボイスチャンネルを選ぶと既定になり、文字で場所を保存すると「場所を入力」に戻る（文字の場所は残す）", async () => {
    mockDiscord();
    await call(await modalSubmit(ADMIN, "第2会議室"), e());
    const res = await call(await channelPick(ADMIN, VOICE, 2), e());
    const body = (await res.json()) as { type: number; data: { content: string } };
    expect(body.type).toBe(7);
    expect(body.data.content).toContain(`<#${VOICE}>`);
    expect(body.data.content).toContain("第2会議室");
    expect(await db().prepare("SELECT event_location, event_channel_id FROM guild_settings WHERE guild_id = ?").bind(GUILD).first()).toEqual({ event_location: "第2会議室", event_channel_id: VOICE });
    await call(await modalSubmit(ADMIN, "オンライン"), e());
    expect(await db().prepare("SELECT event_location, event_channel_id FROM guild_settings WHERE guild_id = ?").bind(GUILD).first()).toEqual({ event_location: "オンライン", event_channel_id: null });
  });

  it("ボイスチャンネル以外と、権限のない人の選択は保存しない", async () => {
    mockDiscord();
    expect(JSON.stringify(await (await call(await channelPick(ADMIN, VOICE, 0), e())).json())).toContain("ボイスチャンネルを選んでください");
    expect(JSON.stringify(await (await call(await channelPick("1024", VOICE, 2), e())).json())).toContain("サーバー管理");
    expect(await db().prepare("SELECT * FROM guild_settings WHERE guild_id = ?").bind(GUILD).first()).toBeNull();
  });

  it("権限のない人の送信と、長すぎる・見えない文字を含む場所は保存しない", async () => {
    mockDiscord();
    expect(JSON.stringify(await (await call(await modalSubmit("1024", "A"), e())).json())).toContain("サーバー管理");
    await call(await modalSubmit(ADMIN, "あ".repeat(101)), e());
    await call(await modalSubmit(ADMIN, "A\u200bB"), e());
    expect(await db().prepare("SELECT * FROM guild_settings WHERE guild_id = ?").bind(GUILD).first()).toBeNull();
  });
});

describe("6 回目のレビューの修正", () => {
  it("［サーバー既定値の設定］では、保存済みのロールを選択状態にしない（削除されていても開けるように）", async () => {
    mockDiscord();
    const db = (env as unknown as Env).DB;
    await db.prepare("INSERT OR REPLACE INTO guild_settings (guild_id, mode, role_id, updated_by, updated_at) VALUES (?, 'role', '900000000000000555', ?, 1)").bind(GUILD, ORGANIZER).run();
    const res = await call(
      await signed({ type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ORGANIZER, String(1n << 5n)), data: { custom_id: "settings" } }),
      e(),
    );
    const body = JSON.stringify(await res.json());
    expect(body).not.toContain("default_values");
    expect(body).toContain("900000000000000555"); // 本文には表示する
  });
});


describe("正式なアドレス（PUBLIC_ORIGIN）への転送（docs/design.md §14）", () => {
  const CANONICAL = "https://discheduler.example.pages.dev";
  const env2 = () => testEnv({ DISCORD_PUBLIC_KEY: publicHex, PUBLIC_ORIGIN: CANONICAL });

  it("正式なアドレス以外への GET は、パスと検索条件を保ったまま正式なアドレスへ転送する", async () => {
    const res = await call(new Request(`${ORIGIN}/p/AAAAAAAAAAAAAAAAAAAAAA/answer?x=1`), env2());
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`${CANONICAL}/p/AAAAAAAAAAAAAAAAAAAAAA/answer?x=1`);
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
  });

  it("正式なアドレス以外への API の書き込みは受け付けず、理由を JSON で返す（画面に理由を出せるように）", async () => {
    const res = await call(new Request(`${ORIGIN}/api/session`, { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json" }, body: "{}" }), env2());
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; messages: { ja: string } } };
    expect(body.error.code).toBe("wrong_origin");
    expect(body.error.messages.ja).toContain(CANONICAL);
  });

  it("Discord からの通信は、旧アドレスでも処理し、入力リンクや案内には正式なアドレスを使う", async () => {
    const res = await call(
      await signed({ type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ALICE), data: { custom_id: "help" } }),
      env2(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { content: string } };
    expect(body.data.content).toContain(`${CANONICAL}/security`);
    expect(body.data.content).toContain(`${CANONICAL}/manual/`);
    expect(body.data.content).not.toContain(ORIGIN);
  });

  it("正式なアドレスへのアクセスはそのまま処理する", async () => {
    const res = await call(new Request(`${CANONICAL}/api/session`, { method: "POST", headers: { Origin: CANONICAL, "Content-Type": "application/json" }, body: "{}" }), env2());
    expect(res.status).not.toBe(301);
    expect(res.status).not.toBe(404);
  });
});

describe("［作成した調整を管理］（§6.11）", () => {
  it("このサーバーで主催している調整があれば、一覧ページのリンクを本人にだけ返す", async () => {
    const calls = mockDiscord(() => ({}));
    await seedPoll();
    const res = await call(
      await signed({ type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ORGANIZER), data: { custom_id: "manage" } }),
      e(),
    );
    expect(res.status).toBe(200);
    const edit = calls.find((c) => c.method === "PATCH" && c.path.includes("/webhooks/"));
    const body = edit!.body as { content: string; components: { components: { url: string; label: string }[] }[] };
    expect(body.content).toContain("一覧");
    expect(body.components[0]!.components[0]!.label).toBe("作成した調整の一覧を開く");
    expect(body.components[0]!.components[0]!.url.startsWith(`${ORIGIN}/l#t=`)).toBe(true);
  });

  it("主催している調整がなければ、そう伝える", async () => {
    const calls = mockDiscord(() => ({}));
    await call(
      await signed({ type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(OUTSIDER), data: { custom_id: "manage" } }),
      e(),
    );
    const edit = calls.find((c) => c.method === "PATCH" && c.path.includes("/webhooks/"));
    expect((edit!.body as { content: string }).content).toContain("主催している調整はありません");
  });
});

describe("/schedule の応答（§4.4）", () => {
  // ほかのテストの調整が残っていても数に入らないよう、このテストだけの利用者にする
  const ME = "100000000000000777";
  const schedule = async () =>
    signed({ type: 2, id: "9", application_id: "100000000000000001", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ME), data: { name: "schedule" } });
  const reply = (calls: { method: string; path: string; body: unknown }[]) =>
    calls.filter((c) => c.method === "PATCH" && c.path.includes("/messages/@original")).at(-1)!.body as { content: string };

  it("下書きを作ったことは伝えず、2 回目も同じ下書きを使い回す", async () => {
    const calls = mockDiscord((c) => (c.path === `/channels/${CHANNEL}` ? { id: CHANNEL, type: 0, permission_overwrites: [] } : c.path.startsWith(`/guilds/${GUILD}/members?`) ? [member(ME)] : {}));
    await call(await schedule(), e());
    expect(reply(calls).content).not.toContain("下書き");
    expect(reply(calls).content).toContain("［調整を作成する］");
    await call(await schedule(), e());
    expect(reply(calls).content).not.toContain("下書き");
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM polls WHERE organizer_id = ? AND status = 'draft'").bind(ME).first<{ n: number }>();
    expect(n!.n).toBe(1);
    // 使い回したときは、削除の予定をその実行から 3 日後に延ばす
    await env.DB.prepare("UPDATE polls SET purge_after = 1 WHERE organizer_id = ?").bind(ME).run();
    await call(await schedule(), e());
    const row = await env.DB.prepare("SELECT purge_after FROM polls WHERE organizer_id = ?").bind(ME).first<{ purge_after: number }>();
    expect(row!.purge_after).toBeGreaterThan(Math.floor(Date.now() / 1000) + 2 * 86400);
  });

  it("/schedule を実行しただけなら、［作成した調整を管理］は「主催している調整はありません」と答える", async () => {
    const calls = mockDiscord((c) => (c.path === `/channels/${CHANNEL}` ? { id: CHANNEL, type: 0, permission_overwrites: [] } : c.path.startsWith(`/guilds/${GUILD}/members?`) ? [member(ME)] : {}));
    await call(await schedule(), e());
    await call(
      await signed({ type: 3, id: "9", application_id: "1", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ME), data: { custom_id: "manage" } }),
      e(),
    );
    const edit = calls.filter((c) => c.method === "PATCH" && c.path.includes("/webhooks/")).at(-1)!;
    expect((edit.body as { content: string }).content).toContain("主催している調整はありません");
  });
});

describe("ロールの指定をすすめる案内", () => {
  it("/schedule で role を指定したときは出さない", async () => {
    const calls = mockDiscord((c) => {
      if (c.path === `/channels/${CHANNEL}`) return { id: CHANNEL, type: 0, permission_overwrites: [] };
      if (c.path === `/guilds/${GUILD}`) return { owner_id: ORGANIZER };
      if (c.path === `/guilds/${GUILD}/roles`) return [{ id: GUILD, name: "@everyone", permissions: "1024", position: 0 }, { id: "400000000000000077", name: "定例", permissions: "0", position: 1 }];
      if (c.path.startsWith(`/guilds/${GUILD}/members?`)) return [{ ...member(ALICE), roles: ["400000000000000077"] }, member(ORGANIZER)];
      return {};
    });
    await call(
      await signed({
        type: 2, id: "9", application_id: "100000000000000001", token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: member(ORGANIZER),
        data: { name: "schedule", options: [{ name: "role", type: 8, value: "400000000000000077" }] },
      }),
      e(),
    );
    const edit = calls.find((c) => c.method === "PATCH" && c.path.includes("/messages/@original"))!;
    expect(JSON.stringify(edit.body)).toContain("調整を作成する");
    expect(JSON.stringify(edit.body)).not.toContain("参加者はロールで決めるのがおすすめです。");
  });
});
