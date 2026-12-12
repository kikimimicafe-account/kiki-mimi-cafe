/* =========================================================
 * KIKI-MIMI — 停止・準備中の告知に出す「次に開く時刻」（notice-time.js）
 * ---------------------------------------------------------
 * 「* ただいま店内の準備をしております *」だけでは、いつ戻ればよいか
 * 分からない。プレイヤーは停止・準備中の告知に **次に開く時刻** と
 * 残り時間を出す。
 *
 * ここは DOM を触らない純粋関数だけを置き、app.js から使う
 * （scripts/check_notice.mjs が node から直接読み込んで検証する）。
 * JST は夏時間が無いので +9h 固定（functions/_lib/time.ts と同じ表記）。
 *
 * 本番の確認は **クエリ無しの `/js/notice-time.js`** で行うこと。デプロイ前に
 * `?v=…` 付きの URL を手で叩くと、その URL の古い内容が edge に載り（`/js/*` は
 * `Cache-Control: max-age=86400`）、新しい HTML が古い JS を読む状態が最大 1 日
 * 続く（2026-12-10 に実際に起きた）。`?v=` は内容ハッシュなので、内容を変えれば
 * URL ごと変わる。内容は LF 正規化した sha256 の先頭 8 桁で照合できる
 * （scripts/asset_versions.py と同じ計算）。
 * ========================================================= */
(function (global) {
  'use strict';

  const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

  /** 枠（`YYYY-MM-DDTHH:00` / `HH:30`）の形式。functions/_lib/time.ts と同じ */
  const SLOT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):(00|30)$/;

  /**
   * 告知を出す status（`app.js` の `NOTICE_STATUSES` と同じ並び＋`live`）。
   * `live` は「配信中だが音声がまだ無い枠」で、告知と同じ扱いをする。
   */
  const NOTICE_STATUSES = ['maintenance', 'paused', 'pending', 'live'];

  const pad2 = (value) => String(value).padStart(2, '0');

  /**
   * 枠（`YYYY-MM-DDTHH:00` / `HH:30`）→ 枠の開始時刻（epoch ms）。
   * 読めない値は 0（呼び出し側は「時刻が分からない」として扱う）。
   */
  function slotStartMs(slot) {
    const matched = SLOT_PATTERN.exec(String(slot == null ? '' : slot));
    if (!matched) return 0;
    const [, year, month, day, hour, minute] = matched;
    return (
      Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute)) -
      JST_OFFSET_MS
    );
  }

  /** 枠 → 「2026年12月7日 19時30分」（JST）。読めなければ空文字 */
  function jstSlotLabel(slot) {
    const matched = SLOT_PATTERN.exec(String(slot == null ? '' : slot));
    if (!matched) return '';
    const [, year, month, day, hour, minute] = matched;
    return `${Number(year)}年${Number(month)}月${Number(day)}日 ${pad2(Number(hour))}時${pad2(Number(minute))}分`;
  }

  /** 任意の瞬間（epoch ms）→ 「2026年12月7日 19時05分」（JST） */
  function jstDateTimeLabel(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value <= 0) return '';
    const jst = new Date(value + JST_OFFSET_MS);
    return [
      jst.getUTCFullYear(),
      '年',
      jst.getUTCMonth() + 1,
      '月',
      jst.getUTCDate(),
      '日 ',
      pad2(jst.getUTCHours()),
      '時',
      pad2(jst.getUTCMinutes()),
      '分',
    ].join('');
  }

  /**
   * 残り時間 → 「あと 12 分」表記。
   * 30 秒を切ったら「まもなく開店します」（0 未満も同じ）。
   */
  function countdownLabel(remainingMs) {
    const sec = Math.max(0, Math.round(Number(remainingMs) / 1000));
    if (sec <= 30) return 'まもなく開店します';
    const totalMin = Math.ceil(sec / 60);
    if (totalMin < 60) return `あと ${totalMin} 分`;
    const hours = Math.floor(totalMin / 60);
    const minutes = totalMin % 60;
    return minutes ? `あと ${hours} 時間 ${minutes} 分` : `あと ${hours} 時間`;
  }

  /**
   * 停止・準備中の告知に出す「次に開く時刻」を決める。
   *
   *   1. API の resumeLabel（台本と音声が用意できた枠）→ そのまま使う（確定）
   *   2. メンテナンスの解除予定（maintenanceUntil）→ その時刻
   *   3. 公開を止めていて再開予定が無い（未定）→ 時刻は出さず「未定」と伝える
   *      公開を止めている間も生成は続くので「用意済みの枠」はあるが、それを再開時刻
   *      として出すと決めていない再開を約束してしまう（API も resumeLabel を返さない）。
   *   4. 生成待ち（pending）・枠休止（paused）→ 次の枠（nextSlot）の頭
   *      pending だけは「その時刻までに開店します」（上限）と伝える。生成が
   *      この枠の途中で終われば、告知した時刻より**早く**開くため（§ 3 の説明）。
   *      同じ理由で pending は残り時間を出さない（`atIsUpperBound`）。
   *   5. 告知した時刻を過ぎても開店していない（pending / paused / live）→
   *      「まもなく開店します」＋「この画面は自動で更新されます」（リロード不要）
   *
   * @param payload /api/current のレスポンス（status / message / resumeAt /
   *                resumeLabel / maintenanceUntil / nextSlot）
   * @param nowMs 現在時刻（サーバ時刻に合わせた値）
   * @returns {{label:string, atMs:number, confirmed:boolean, note:string,
   *            atIsUpperBound?:boolean}|null}
   *          告知に出す 2 行目。出せないときは null。
   *          `atIsUpperBound` が true のとき atMs は「までに」の上限なので、
   *          残り時間（あと 1 時間…）は出さない
   */
  function resumePlan(payload, nowMs) {
    if (!payload || typeof payload !== 'object') return null;
    const now = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();

    // 1) 用意済みの枠が決まっている（API が「営業を再開いたします」を返した）
    if (typeof payload.resumeLabel === 'string' && payload.resumeLabel.trim()) {
      return {
        label: payload.resumeLabel.trim(),
        atMs: slotStartMs(payload.resumeAt),
        confirmed: true,
        note: 'このままお待ちください（この画面は自動で更新されます）',
      };
    }

    // 2) 自動停止の解除予定（分単位で告知できる）
    const untilMs = payload.maintenanceUntil ? Date.parse(payload.maintenanceUntil) : Number.NaN;
    if (payload.status === 'maintenance' && Number.isFinite(untilMs) && untilMs > now) {
      return {
        label: `${jstDateTimeLabel(untilMs)}に再開を予定しています`,
        atMs: untilMs,
        confirmed: false,
        // 3 行目は出さない（「予定」で足りる。入店は本人が「席に着く」を押す）
        note: '',
      };
    }

    // 3) 公開を止めているが再開予定が無い（管理画面で「未定」を選んだ）。
    //    生成は止めていないので用意済みの枠はあるが、その時刻を出すと
    //    決めていない再開を約束してしまう。日時が入れば 1) / 2) が拾う。
    if (payload.status === 'maintenance') {
      return {
        label: '再開予定は未定です（決まり次第この画面でお知らせします）',
        atMs: 0,
        confirmed: false,
        note: 'この画面は自動で更新されます',
      };
    }

    // 4) 生成待ち（この枠の台本・音声がまだ無い）／枠休止（rest）→ 次の枠の頭
    const nextStartMs = slotStartMs(payload.nextSlot);
    if (nextStartMs > now) {
      // 生成待ちは「準備ができ次第開店する」＝告知した時刻より**早く**開く。
      // 「次の配信予定」と書くと「その時刻ちょうどに開く」約束に見え、
      // 早く開いたときに告知と食い違う（2026-12 の継続観察）。
      // `live` でも音声がまだ無い枠（生成直後・R2 反映待ち）は同じ扱いにする。
      // 休止枠（rest）は予定どおり明けるので「次の配信予定」と書く。
      // 残り時間も同じ理由で出さない（「あと 1 時間」と出して 11 分で開いた、
      // 2026-12-08 07:00 の枠）。`atIsUpperBound` を見た画面側が伏せる。
      //
      // 補足（3 行目）は出さない。「までに」で足りるうえ、「自動で開店します」は
      // **入店まで自動**だと読める（席に着くのは本人の操作で、音もタップ起点で
      // しか鳴らせない。自動入店は入店前画面のトグルで明示的に選んだときだけ）。
      // 開店したことは入店前画面のアラート
      // 「開店しました → 下の「席に着く」からお入りください」で伝える。
      const opensEarly = payload.status === 'pending' || payload.status === 'live';
      const label = opensEarly
        ? `${jstSlotLabel(payload.nextSlot)}までに開店します`
        : `次の配信予定: ${jstSlotLabel(payload.nextSlot)}`;
      return {
        label,
        atMs: nextStartMs,
        confirmed: false,
        note: '',
        atIsUpperBound: opensEarly,
      };
    }

    // 5) 告知した時刻を過ぎても開店していない（枠の変わり目をまたいだ・生成の遅れ）
    //    `nextSlot` の頭を過ぎると 4) の分岐から外れ、店内アナウンス 1 行だけの
    //    告知になる。来店者は「いつ入れるのか」が分からず、リロードして確かめる
    //    ことになる（2026-12-11 08:00 の枠が 09:00 まで準備中のままで、
    //    09:00 の枠から配信が戻った例）。時刻を出し直す代わりに「まもなく」と
    //    伝え、**画面は自動で更新される**ことを明示する（リロードは要らない）。
    //    入店は本人の操作（「席に着く」）なので「自動で入店」とは書かない。
    if (NOTICE_STATUSES.includes(payload.status)) {
      return {
        label: 'まもなく開店します',
        atMs: 0,
        confirmed: false,
        note: 'この画面は自動で更新されます（お入りは「席に着く」から）',
      };
    }

    return null;
  }

  global.cafeNoticeTime = {
    JST_OFFSET_MS,
    slotStartMs,
    jstSlotLabel,
    jstDateTimeLabel,
    countdownLabel,
    resumePlan,
  };
})(typeof window !== 'undefined' ? window : globalThis);
