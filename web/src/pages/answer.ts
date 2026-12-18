// S3: 回答入力（各候補の集計つき。docs/design.md §6.4）
import { ApiError, loadPoll, request, type PollData } from "../lib/api";
import { choiceMark, dateTimeText, memberMatrix, mountViewerTzSwitch, timeZoneLabel, rememberDonation, showError, slotText, statusBanner, viewerTimeZone, errorText } from "../ui/common";
import { h, notice, render, setTitle } from "../lib/dom";
import { canAnswer, tally } from "../../../src/shared/model";
import { formatDate, formatSlotTime, zoneAbbr } from "../lib/time";
import { staticHref, tr } from "../lib/i18n";
import { mountGcalPanel } from "../ui/gcal";

export async function answerPage(pollId: string): Promise<void> {
  const app = document.getElementById("app")!;
  let data: PollData;
  try {
    data = await loadPoll(pollId);
  } catch (e) {
    return showError(e, "answer");
  }
  rememberDonation(data.donationUrl);
  if (!data.me.isParticipant) {
    location.replace(`/p/${pollId}`);
    return;
  }

  // 入力中の内容（保存するまで集計には入れない）
  const draft = new Map<string, string>();
  for (const a of data.answers) if (a.userId === data.me.userId) draft.set(a.slotId, a.choiceId);
  let comment = data.me.comment ?? "";
  let message: HTMLElement | null = null;
  // 描き直しても、押したボタンのフォーカスと、開いた［みんなの回答］を保つ（画面全体を作り直すため）
  let focusKey: string | null = null;
  let whoOpen = false;
  // 未回答の候補があるまま保存しようとして止めたら、未回答の行を目立たせる
  let showMissing = false;
  // 保存して完了画面へ移るときは、離れる確認を出さない
  let leaving = false;
  /** 保存に失敗したときのエラー。下に固定した［保存する］を押した人が気づけるよう、ボタンのすぐ上に出す */
  let saveError: HTMLElement | null = null;

  /**
   * 読み込み直したあと、手元の選択のうち、なくなった候補・選択肢を選んでいたものを外す。外した件数（候補がなくなったものは数えない）を返す。
   * 外さないと、画面では何も選んでいないように見えるのに、保存すると「見つかりません」で失敗するため
   */
  const pruneDraft = (): number => {
    const choiceIds = new Set(data.choices.map((c) => c.id));
    const slotIds = new Set(data.slots.map((s) => s.id));
    let cleared = 0;
    for (const [slotId, choiceId] of [...draft]) {
      if (!slotIds.has(slotId)) draft.delete(slotId);
      else if (!choiceIds.has(choiceId)) {
        draft.delete(slotId);
        cleared++;
      }
    }
    return cleared;
  };

  /** 保存していない変更があるか（選んだ回答かひとことが、保存済みの内容と違う） */
  const isDirty = () => {
    const mine = new Map<string, string>();
    for (const a of data.answers) if (a.userId === data.me.userId) mine.set(a.slotId, a.choiceId);
    if (mine.size !== draft.size) return true;
    for (const [slotId, choiceId] of draft) if (mine.get(slotId) !== choiceId) return true;
    return comment.trim() !== (data.me.comment ?? "").trim();
  };

  const reload = async (msg?: HTMLElement) => {
    try {
      const before = { choicesVersion: data.poll.choicesVersion, slots: data.slots.map((s) => s.id).join(",") };
      const dirty = isDirty();
      data = await loadPoll(pollId);
      message = msg ?? null;
      // 入力している間に、主催者が選択肢か候補日時を変えていたら、手元の選択を合わせ、知らせる（別のタブから戻ったときの読み直しなど）
      const cleared = pruneDraft();
      const changed = before.choicesVersion !== data.poll.choicesVersion || before.slots !== data.slots.map((s) => s.id).join(",");
      if (cleared) {
        showMissing = true;
        message = notice(
          "warn",
          tr(
            `主催者が回答の選択肢か候補日時を変更しました。なくなった選択肢を選んでいた ${cleared} 件の候補を未回答に戻したので、選び直してから［保存する］を押してください。`,
            `The organizer changed the answer choices or date options. ${cleared} date option(s) used a choice that no longer exists and are now unanswered. Choose again, then press [Save].`,
          ),
        );
      } else if (changed && dirty) {
        message = notice("warn", tr("主催者が回答の選択肢か候補日時を変更しました。入力した回答は残しています。内容を確かめてから［保存する］を押してください。", "The organizer changed the answer choices or date options. Your answers were kept. Check them, then press [Save]."));
      }
      draw();
    } catch (e) {
      // 入力中の内容があるときは、エラー画面に切り替えず（入力が消えるため）、画面の中に知らせる
      if (isDirty()) {
        message = notice("error", errorText(e, "answer", tr("最新の回答を読み込めませんでした。", "Couldn't load the latest answers.")));
        draw();
        return;
      }
      showError(e, "answer");
    }
  };

  /**
   * 回答の途中で主催者が選択肢を変えて、保存できなかったとき。ポップアップ（モーダルのダイアログ）で［再読み込み］を出す。
   * 再読み込みは画面の中で最新の選択肢を読み込み直すだけで、入力した回答・ひとことは残す（なくなった選択肢を選んでいた候補だけ未回答に戻し、目立たせる）
   */
  function openChoicesChangedDialog(): void {
    const dialog = h("dialog", { class: "modal modal-warn", aria: { labelledby: "choices-changed-title" } });
    const status = h("p", { class: "dialog-error", role: "alert" });
    status.hidden = true;
    const later = h("button", { type: "button", class: "btn btn-secondary", onClick: () => dialog.close() }, tr("閉じる", "Close"));
    const reloadBtn: HTMLButtonElement = h(
      "button",
      {
        type: "button",
        class: "btn btn-primary",
        onClick: async () => {
          reloadBtn.disabled = true;
          later.disabled = true;
          try {
            data = await loadPoll(pollId);
          } catch (e) {
            status.textContent = errorText(e, "answer", tr("読み込めませんでした。", "Couldn't load the poll."));
            status.hidden = false;
            reloadBtn.disabled = false;
            later.disabled = false;
            return;
          }
          // なくなった選択肢を選んでいた候補は、未回答に戻す（候補がなくなったものも外す）
          const cleared = pruneDraft();
          saveError = null;
          showMissing = data.slots.some((s) => !draft.has(s.id));
          message = notice(
            cleared ? "warn" : "ok",
            cleared
              ? tr(`最新の選択肢を読み込みました。なくなった選択肢を選んでいた ${cleared} 件の候補を未回答に戻したので、選び直してから［保存する］を押してください。`, `Loaded the latest answer choices. ${cleared} date option(s) used a choice that no longer exists and are now unanswered. Choose again, then press [Save].`)
              : tr("最新の選択肢を読み込みました。入力した回答は残しています。内容を確かめて、もう一度［保存する］を押してください。", "Loaded the latest answer choices. Your answers were kept. Check them and press [Save] again."),
          );
          dialog.close();
          draw();
        },
      },
      tr("再読み込み", "Reload"),
    );
    dialog.append(
      h("h2", { id: "choices-changed-title", class: "modal-title" }, tr("回答の選択肢が変更されました", "The answer choices have changed")),
      h("p", {}, tr("入力している間に、主催者が回答の選択肢を変更したため、保存できませんでした。", "Your answers couldn't be saved because the organizer changed the answer choices while you were answering.")),
      h("p", {}, tr("［再読み込み］を押すと、最新の選択肢を読み込みます。入力した回答とひとことは残ります（なくなった選択肢を選んでいた候補だけ、選び直しが必要です）。", "Press [Reload] to load the latest choices. Your answers and comment are kept (only date options that used a removed choice need to be chosen again).")),
      status,
      h("div", { class: "row row-end" }, later, reloadBtn),
    );
    dialog.addEventListener("close", () => dialog.remove());
    document.body.appendChild(dialog);
    dialog.showModal();
    reloadBtn.focus();
  }

  // 保存しないまま離れようとしたら確かめる
  window.addEventListener("beforeunload", (e) => {
    if (leaving || !isDirty()) return;
    e.preventDefault();
    e.returnValue = "";
  });

  // パソコンの幅で、右に Google カレンダーを表示できるようにする（押すまでは何も表示しない。ui/gcal.ts）
  const gcal = mountGcalPanel(data.slots.length ? Math.min(...data.slots.map((s) => s.startAt)) : null);
  mountViewerTzSwitch(() => {
    draw();
    gcal.onTimeZoneChange();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void reload(message ?? undefined);
  });

  function draw(): void {
    const d = data;
    const tz = viewerTimeZone();
    setTitle(d.poll.title ?? tr("回答", "Answer"));
    const saved = d.answers.map((a) => ({ slotId: a.slotId, userId: a.userId, choiceId: a.choiceId }));
    const slots = d.slots.map((s) => ({ id: s.id, startAt: s.startAt }));
    const t = tally(slots, d.choices, saved);
    const answeredUsers = new Set(d.answers.map((a) => a.userId));
    const editable = canAnswer(d.poll.status);
    const first = d.choices[0];
    const last = d.choices[d.choices.length - 1];

    // 同じ日に候補が 2 つ以上ある調整だけ、同じ日付の候補を 1 つの枠で囲み、日付は枠の最初の行の時間帯の上にだけ書く（枠の中は区切り線を引かない）。
    // どの日も候補が 1 つなら、1 つの枠に区切り線で並べ、行に日付と時間帯を書く（日付は調整のタイムゾーンで決める。候補は日時の順に並んでいる）
    const dates = d.slots.map((s) => formatDate(s.startAt, d.poll.timezone));
    const slotStarts = d.slots.map((s) => s.startAt);
    const byDate = new Set(dates).size < dates.length;
    const list = h("div", { class: `answer-list${byDate ? " is-grouped" : ""}` });
    let day: HTMLElement | null = byDate ? null : list.appendChild(h("ol", { class: "answer-day" }));
    let dayLabel = "";
    d.slots.forEach((s, i) => {
      const st = slotText(s, d.poll.timezone, tz);
      const label = dates[i]!;
      const firstOfDay = byDate && (!day || label !== dayLabel);
      if (firstOfDay) {
        dayLabel = label;
        day = list.appendChild(h("ol", { class: "answer-day", aria: { label } }));
      }
      // 閲覧者のタイムゾーンが違うときだけ、略号（JST など）を付ける（slotText と同じ決まり）
      const time = byDate ? formatSlotTime(s, d.poll.timezone) + (st.sub ? ` ${zoneAbbr(s.startAt, d.poll.timezone)}` : "") : st.main;
      const tt = t.get(s.id)!;
      const isFixed = s.fixedAt !== null;
      const group = h("div", { class: "choice-group", role: "radiogroup", aria: { label: tr(`${st.main} の回答`, `Answer for ${st.main}`) } });
      for (const c of d.choices) {
        const selected = draft.get(s.id) === c.id;
        group.appendChild(
          h(
            "button",
            {
              type: "button",
              // 1 行に収めるため、ボタンには記号だけを出す。名前は読み上げとマウスを乗せたときの表示、表の上の凡例で伝える
              class: `choice-btn choice-btn-compact choice-${c.color}${selected ? " is-selected" : ""}`,
              role: "radio",
              title: c.label,
              aria: { checked: String(selected), label: `${c.symbol} ${c.label}` },
              data: { choiceKey: `${s.id}:${c.id}` },
              disabled: !editable,
              onClick: () => {
                draft.set(s.id, c.id);
                if (showMissing && d.slots.every((x) => draft.has(x.id))) showMissing = false;
                focusKey = `${s.id}:${c.id}`;
                draw();
              },
            },
            h("span", { class: "choice-symbol", aria: { hidden: "true" } }, c.symbol),
          ),
        );
      }
      // 1 件を 1 行にまとめる: 左に日時と集計（人数だけ）、右に選択ボタン。狭い画面でボタンが入らなければ、ボタンだけ次の行に回る
      day!.appendChild(
        h(
          "li",
          { class: `answer-row${isFixed ? " is-fixed" : ""}${showMissing && editable && !draft.has(s.id) ? " is-missing" : ""}` },
          h(
            "div",
            { class: "answer-when" },
            h(
              "div",
              { class: "slot-head" },
              // 日付は、その日の枠の最初の行にだけ、時間帯の上に書く（読み上げは一覧の名前で伝える）
              firstOfDay ? h("span", { class: "answer-date", aria: { hidden: "true" } }, label) : null,
              // 最有力候補（★）は回答画面には出さない（集計画面だけで出す）
              isFixed ? h("span", { class: "badge badge-fixed" }, tr("確定", "Confirmed")) : null,
              h("span", { class: "slot-main" }, time),
            ),
            st.sub ? h("span", { class: "slot-sub" }, st.sub) : null,
            h(
              "div",
              { class: "tally-line" },
              h("span", { class: "visually-hidden" }, tr("いまの回答: ", "Current answers: ")),
              ...d.choices.map((c) => h("span", { class: "tally-item" }, choiceMark(c, "mark-tiny"), String(tt.byChoice[c.id] ?? 0))),
              h("span", { class: "tally-item muted" }, tr(`未回答 ${d.participants.length - tt.answered}`, `No answer ${d.participants.length - tt.answered}`)),
            ),
          ),
          group,
        ),
      );
    });

    const commentInput = h("input", {
      id: "comment",
      type: "text",
      maxLength: 100,
      value: comment,
      disabled: !editable,
      autocomplete: "off",
      onInput: () => {
        comment = commentInput.value;
        // 入力のたびに描き直さず、未保存の知らせだけを切り替える
        dirtyNote.hidden = !isDirty();
      },
    });
    // 選んだだけでは保存されないことを、保存ボタンのそばで知らせる
    const dirtyNote = h("p", { class: "dirty-note small", role: "status" }, tr("未保存の変更があります。［保存する］を押すと回答が保存されます。", "You have unsaved changes. Press [Save] to save your answers."));
    dirtyNote.hidden = !editable || !isDirty();
    const saveBtn = h("button", { type: "submit", class: "btn btn-primary", disabled: !editable }, tr("保存する", "Save"));
    const form = h(
      "form",
      {
        class: "answer-form",
        onSubmit: async (e) => {
          e.preventDefault();
          // 選んでいない候補があれば、そのまま保存してよいか確かめる（選び忘れのまま「保存しました」にならないように）
          const missing = d.slots.filter((s) => !draft.has(s.id)).length;
          if (missing && !confirm(tr(`${missing} 件の候補がまだ未回答です。このまま保存しますか？\n（未回答の候補は、集計で「未回答」として数えられます）`, `${missing} date option(s) still have no answer. Save anyway?\n(They will be counted as "No answer" in the results.)`))) {
            showMissing = true;
            draw();
            document.querySelector(".answer-row.is-missing")?.scrollIntoView({ block: "center" });
            return;
          }
          saveBtn.disabled = true;
          saveError = null;
          try {
            await request("PUT", `/api/polls/${pollId}/answers/me`, {
              choicesVersion: d.poll.choicesVersion,
              answers: [...draft].map(([slotId, choiceId]) => ({ slotId, choiceId })),
              comment: comment.trim() ? comment.trim() : null,
            });
            // 回答の完了画面へ移る（広告の枠はこの画面にだけ出す。§6.4, §6.10.1）。
            // 調整の ID は # の後ろに置き、サーバーのログにも広告の枠にも送らない
            // 完了画面も画面の言語のページへ（英語版は /en/answered。§6.12）
            leaving = true;
            location.assign(`${staticHref("/answered", "/en/answered")}#p=${pollId}`);
          } catch (err) {
            saveBtn.disabled = false;
            // 選択肢が変わっていたら、ポップアップで再読み込みを促す（入力は残したまま読み込み直せるように）
            if (err instanceof ApiError && err.code === "choices_changed") {
              openChoicesChangedDialog();
              return;
            }
            // エラーは［保存する］のすぐ上に出す（画面の上に出しても、下のボタンを押した人には見えないため）
            saveError = notice("error", errorText(err, "answer", tr("保存できませんでした。", "Couldn't save.")));
            draw();
          }
        },
      },
      h(
        "p",
        { class: "choice-legend muted small" },
        ...d.choices.flatMap((c, i) => [i ? "　" : "", choiceMark(c, "mark-tiny"), ` ${c.label}`]),
      ),
      // 候補の行にはタイムゾーンを書かないので（閲覧者と同じとき）、ここで一度だけ書く
      h(
        "p",
        { class: "tz-note small" },
        // UTC からの差は、候補の日時の時点のもの（夏時間で変わるため）
        // 「あなたの時刻」は時刻のある候補にだけ出るので、終日の候補だけなら調整のタイムゾーンだけを書く
        ...(tz === d.poll.timezone || d.slots.every((s) => s.allDay)
          ? [tr("日時はすべて", "All times are shown in "), h("strong", {}, timeZoneLabel(d.poll.timezone, slotStarts)), tr("で表示しています。", ".")]
          : [tr("候補の日時は調整のタイムゾーンの", "Date options are shown in the poll's time zone, "), h("strong", {}, timeZoneLabel(d.poll.timezone, slotStarts)), tr("、「あなたの時刻」は", ", and \"Your time\" in "), h("strong", {}, timeZoneLabel(tz, slotStarts)), tr("で表示しています。", ".")]),
      ),
      // ［すべて○］［すべて×］は候補の一覧のすぐ上に置く（まとめて選んでから、いくつかを変える使い方のため）
      editable && first && last
        ? h(
            "div",
            { class: "row" },
            h("button", { type: "button", class: "btn btn-secondary btn-small", onClick: () => { for (const s of d.slots) draft.set(s.id, first.id); draw(); } }, tr(`すべて${first.symbol}`, `All ${first.symbol}`)),
            h("button", { type: "button", class: "btn btn-secondary btn-small", onClick: () => { for (const s of d.slots) draft.set(s.id, last.id); draw(); } }, tr(`すべて${last.symbol}`, `All ${last.symbol}`)),
          )
        : null,
      list,
      h("div", { class: "field" }, h("label", { for: "comment" }, tr("ひとこと（任意・100 文字まで）", "Comment (optional, up to 100 characters)")), commentInput),
      h("p", { class: "muted small" }, tr("あなたの回答とひとことは、この調整の参加者全員に表示されます。参加者以外には表示されません。", "Your answers and comment are shown to all participants in this poll. They are not shown to anyone else.")),
      // 保存ボタンは画面の下に固定する（候補が多いと、スマートフォンでは画面の外に出て気づけないため）
      h(
        "div",
        { class: "sticky-actions answer-actions" },
        saveError,
        dirtyNote,
        showMissing ? h("p", { class: "missing-hint small" }, tr("色の付いた行が未回答です。", "Highlighted rows have no answer yet.")) : null,
        h("div", { class: "row row-end" }, h("a", { class: "btn btn-secondary", href: `/p/${pollId}` }, tr("集計表を見る", "View results")), saveBtn),
      ),
    );

    render(
      document.getElementById("app")!,
      h(
        "section",
        { class: "page" },
        // まだ誰も回答を保存していないときは、最初の回答者だと分かるようにする（§6.4）
        editable && d.answers.length === 0 ? notice("info", tr("あなたが最初の入力者です。", "You are the first to answer.")) : null,
        h("h1", {}, d.poll.title ?? tr("日程調整", "Scheduling poll")),
        h(
          "p",
          { class: "meta" },
          d.poll.deadlineAt ? tr(`締切 ${dateTimeText(d.poll.deadlineAt, tz)}`, `Deadline ${dateTimeText(d.poll.deadlineAt, tz)}`) : "",
          h("span", { class: "sep" }, "／"),
          tr(`あなた: ${d.me.displayName ?? ""}`, `You: ${d.me.displayName ?? ""}`),
          h("span", { class: "sep" }, "／"),
          tr(`回答 ${answeredUsers.size}/${d.participants.length} 名`, `Answered ${answeredUsers.size}/${d.participants.length}`),
          " ",
          h("button", { type: "button", class: "btn btn-secondary btn-small", onClick: () => void reload() }, tr("↻ 更新", "↻ Refresh")),
        ),
        d.poll.description ? h("p", { class: "description" }, d.poll.description) : null,
        statusBanner(d),
        // 回答したあとに主催者が選択肢を変えていたら知らせる（§6.9.4）
        // ［確認しました］を押すまで表示する（ひとことだけの保存などでは消さない）
        d.me.needsChoicesAck && d.poll.choicesChangedAt
          ? notice(
              "warn",
              tr(`回答のあとで、主催者が選択肢を変更しました（${dateTimeText(d.poll.choicesChangedAt, tz)}）。あなたの回答の意味が変わっていないか確認してください。 `, `The organizer changed the answer choices after you answered (${dateTimeText(d.poll.choicesChangedAt, tz)}). Please check that your answers still mean what you intended. `),
              h(
                "button",
                {
                  type: "button",
                  class: "btn btn-secondary btn-small",
                  onClick: async () => {
                    try {
                      await request("POST", `/api/polls/${pollId}/choices-ack`, {});
                      await reload();
                    } catch (e) {
                      message = notice("error", errorText(e, "answer", tr("保存できませんでした。", "Couldn't save.")));
                      draw();
                    }
                  },
                },
                tr("確認しました", "Checked"),
              ),
            )
          : null,
        message,
        form,
        // 誰がどう答えたかは、行ごとではなく、いちばん下にまとめた表で見る（畳んでおく）
        d.answers.length ? memberMatrix(d, tz, tr("みんなの回答", "Everyone's answers"), whoOpen, (o) => (whoOpen = o)) : null,
      ),
    );
    if (focusKey) {
      const btn = Array.from(document.querySelectorAll<HTMLElement>("[data-choice-key]")).find((el) => el.dataset.choiceKey === focusKey);
      btn?.focus();
      focusKey = null;
    }
  }

  draw();
  void app;
}
