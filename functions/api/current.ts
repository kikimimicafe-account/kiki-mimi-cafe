/* =========================================================
 * GET /api/current
 * ---------------------------------------------------------
 * プレイヤー向け公開 API。いま配信中の音声・字幕イベント・
 * PR 表記・キャスト（属性名のみ）を返す。
 * 秘匿情報（プロンプト・人格・VOICEVOX の話者割当）は返さない。
 *
 * 配信は**完全キュー型**（30 分の枠で区切らない）。どの枠をどの位置で
 * 流しているかは再生位置（`system_configs.broadcast_playhead`）から
 * 各枠の実尺（`duration_sec`。配信ログ＝mp3 の実測 → 台本の尺の順で補う）を
 * 積み上げて求める（`_lib/playhead.ts`）。
 *   - slotStartMs / slotEndMs … その回を実際に流し始めた時刻と終わる時刻
 *     （枠の頭ではない。尺は 30 分に丸めない）
 *   - elapsedSec / startOffsetSec … その回の冒頭からの経過秒
 *
 * status:
 *   live        … 配信中（audioUrl / events あり）
 *   pending     … 次に流せる回がまだ無い（プレイヤーは 60 秒ごとに再取得）
 *   maintenance … 公開ページの停止（system_configs.maintenance_mode = 'true'）。
 *                 生成は裏で続く（台本と音声は用意される）
 *   paused      … 休止（slot_plans.kind = 'rest'）の時間帯
 * テストモード（system_configs.test_mode = 'true'）の間も、公開へは同じ
 * status: "maintenance"（入店不可）を返す。ただし**生成も配信も通常どおり**で、
 * 再生位置は消さずに進め続ける（解除すればその時点で流れている回からそのまま
 * 入店できる）。停止（maintenance_mode）を押している間は停止が優先される。
 * maintenance / paused は audioUrl を返さず、message に店内アナウンスを入れる。
 * 再開の目処が立っている（＝再開後の枠の台本と音声が用意済み）ときは
 * resumeAt（枠）と resumeLabel（「2026年12月6日 19時00分より営業を再開いたします」）
 * を返す。フロントはこれをアナウンスの 2 行目に出す。
 * ただし**解除予定（maintenance_until）が無いときは resumeLabel を返さない**。
 * 公開を止めていても生成は続く（台本と音声は裏で用意される）ので、用意済みの枠を
 * そのまま「再開時刻」として出すと、決めていない再開を約束してしまう。
 * そのときフロントは「再開予定は未定です」と出す。
 *
 * generationPaused は「台本の自動生成を止めている」（system_configs.generation_paused /
 * generation_hold_until）。**配信の状態（status）は変えない**。生成バッチが VOICEVOX を
 * 起動する前に「いまは作らない」を判断するためだけに返す（プレイヤーは参照しない）。
 * 公開ページの停止（maintenance_mode）は生成の可否に影響しない。
 * ========================================================= */

import {
  DEFAULT_MAINTENANCE_MESSAGE,
  DEFAULT_REST_MESSAGE,
  GENERATION_KEYS,
  MAINTENANCE_KEYS,
  normalizeMessage,
  parseGeneration,
  parseMaintenance,
  parseTestMode,
  readSystemConfigs,
  TEST_MODE_KEYS,
} from '../_lib/config';
import { memo } from '../_lib/edge-cache';
import { buildPublicEvents } from '../_lib/events';
import { errorResponse, jsonResponse } from '../_lib/http';
import {
  elapsedSecInItem,
  parsePlayhead,
  PLAYHEAD_CONFIG_KEY,
  resolvePlayhead,
  type PlayheadState,
} from '../_lib/playhead';
import {
  clearPlayhead,
  clearQueueHead,
  loadAirCandidates,
  parseQueueHead,
  readQueueHead,
  recordAirStarted,
  writePlayhead,
  writeQueueHead,
  type AirItem,
} from '../_lib/playhead-store';
import { QUEUE_HEAD_CONFIG_KEY, type QueueHead } from '../_lib/queue';
import {
  jstDateTimeLabel,
  jstSlotLabel,
  slotFromMs,
  slotStartMs,
} from '../_lib/time';
import type {
  CharacterRow,
  Env,
  SlotMetaFile,
} from '../_lib/types';

const CACHE_CONTROL = 'public, max-age=15';
const NO_STORE = 'no-store';
const UNKNOWN_SPEAKER = '誰か';
/** メンテナンス中にプレイヤーへ再確認を促す間隔（秒） */
const REFRESH_HINT_SEC = 60;
/**
 * D1 / R2 の読み取り結果を isolate 内で使い回す時間（ms）。
 * 同時アクセスが集中しても読み取りは 5 秒に 1 回だけになる。
 * メンテナンス切り替えの反映遅れも最大 5 秒に収まる。
 */
const SNAPSHOT_TTL_MS = 5000;

/**
 * 再開予定（resumeLabel）の使い回し時間（ms）。
 * 60 秒ごとに 1 枠ずつ進むだけなので 30 秒で十分。D1 の読み取りを増やさない。
 */
const RESUME_TTL_MS = 30000;

/**
 * 再生中の枠の「実配信開始」（broadcast_logs.air_started_at）を書き戻す間隔（ms）。
 * 通常は枠が進むときに writePlayhead が書くが、列を足す前に始まっていた枠も
 * 取りこぼさないよう、同じ基準では 1 時間に 1 回だけ best effort で補う。
 */
const AIR_START_MEMO_MS = 60 * 60 * 1000;

interface AirSnapshot {
  characters: CharacterRow[];
  ambienceKey: string | null;
  maintenance: boolean;
  maintenanceMessage: string | null;
  /** 公開の再開予定（ISO8601 UTC）。手動停止・未設定は null＝再開予定は未定 */
  maintenanceUntil: string | null;
  /**
   * テストモード（system_configs.test_mode）。公開ページだけ入店不可にするが、
   * 生成・配信は通常どおり続ける（maintenance とは違い再生位置を消さない）。
   * maintenance が優先。
   */
  testMode: boolean;
  /** テストモード中に公開へ出す一文（停止と同じ店内アナウンス。未設定なら既定文） */
  testMessage: string | null;
  /**
   * 台本の自動生成を止めている（generation_paused または generation_hold_until の期限内）。
   * 公開ページの停止（maintenance）とは独立。
   */
  generationPaused: boolean;
  /** 再生中の枠の基準（どの枠を・いつ始めたか）。待機中は最後に消化した基準 */
  anchor: PlayheadState | null;
  /** いま流している枠（待機中・メンテナンス中は null） */
  item: AirItem | null;
  /** 再生中の枠の字幕契約（R2 の meta）。休止・待機・メンテナンスは null */
  meta: SlotMetaFile | null;
  /** 休止（rest）の次に流す用意済みの枠（再開告知用） */
  nextItem: AirItem | null;
  /** 待機中に「次に開く回」の slot（pending の slot） */
  waitingSlot: string | null;
  /** 停止（maintenance）で覚えておく、再開するキューの先頭。無ければ null */
  resumeHead: QueueHead | null;
}

/** 停止中に出す「再開の目処」（台本と音声が用意済みの枠だけを対象にする） */
interface ResumeInfo {
  /** その枠（YYYY-MM-DDTHH:00） */
  slot: string;
  /** 再開時刻（Unix ms） */
  atMs: number;
  /** 「2026年12月6日 19時00分より営業を再開いたします」 */
  label: string;
}

interface PublicCastMember {
  id: string;
  name: string;
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  const nowMs = Date.now();
  const wallSlot = slotFromMs(nowMs);

  let snapshot: AirSnapshot;
  try {
    // 同時アクセスが集中しても D1 読み取りは 5 秒に 1 回で済む（L2 防御）
    snapshot = await memo(`current:${wallSlot}`, SNAPSHOT_TTL_MS, () =>
      buildAirSnapshot(env, nowMs, wallSlot)
    );
  } catch {
    // 詳細はログに出さない（秘匿情報の漏洩防止）
    return errorResponse(500, 'database_error');
  }

  const credits = uniqueCredits(snapshot.characters);

  // ---------------------------------------------------------
  // 1) 公開ページの停止: 音声もイベントも返さない（生成は裏で続けている）
  //    再開したら壁時計の枠から始め直すので、再生位置は消しておく。
  // ---------------------------------------------------------
  if (snapshot.maintenance) {
    // 停止した時点の再生位置（流していた回 or 最後に流し終わった回）を
    // 「キューの先頭」として覚えてから、プレイヘッドを消す。再開したら
    // 止めた続き（その回の頭）から流す。予想配信開始時刻（slot）は
    // 識別子なので、停止中に時間が過ぎてもキューは消さない。
    await rememberQueueHeadForMaintenance(env, snapshot.resumeHead);
    await clearPlayheadForMaintenance(env);
    // 解除予定（maintenance_until）が無い＝再開予定は未定。生成は裏で続いているので
    // 「用意済みの枠」を再開時刻として出すと、決めていない再開を約束してしまう。
    const resume = snapshot.maintenanceUntil
      ? await resolveResume(env, wallSlot, nowMs, snapshot.maintenanceUntil)
      : null;
    return offlineResponse(
      'maintenance',
      wallSlot,
      nowMs,
      snapshot.maintenanceMessage,
      REFRESH_HINT_SEC,
      credits,
      resume,
      snapshot.maintenanceUntil,
      snapshot.generationPaused
    );
  }

  // ---------------------------------------------------------
  // 1b) テストモード: 表（公開ページ）は入店不可（status は停止と同じ）。
  //     ただし生成も配信も通常どおり続ける。buildAirSnapshot が通常どおり
  //     再生位置を進めて D1 へ書き戻しているので、解除すればその続きから開く
  //     （maintenance と違い playhead は消さない）。
  // ---------------------------------------------------------
  if (snapshot.testMode) {
    return offlineResponse(
      'maintenance',
      wallSlot,
      nowMs,
      snapshot.testMessage,
      REFRESH_HINT_SEC,
      credits,
      null,
      null,
      snapshot.generationPaused
    );
  }

  const mediaBase = resolveMediaBase(env, request);
  const nameById = new Map(
    snapshot.characters.map((character) => [character.id, character.display_name])
  );

  // ---------------------------------------------------------
  // 2) 休止（slot_plans.kind = 'rest'）: その時間帯だけ静かにする
  //    休止は再生しない予約なので、時間だけ枠の長さ（30 分）を使う。
  // ---------------------------------------------------------
  if (snapshot.anchor && snapshot.item && snapshot.item.kind === 'rest') {
    const item = snapshot.item;
    const anchor = snapshot.anchor;
    const endAtMs = anchor.startedAtMs + item.durationMs;
    const untilEnd = Math.max(60, Math.ceil((endAtMs - nowMs) / 1000));
    const nextItem = snapshot.nextItem;
    const resume: ResumeInfo | null = nextItem
      ? {
          slot: nextItem.slot,
          atMs: endAtMs,
          label: `${jstSlotLabel(nextItem.slot)}より営業を再開いたします`,
        }
      : null;
    return offlineResponse(
      'paused',
      item.slot,
      nowMs,
      normalizeMessage(item.message, DEFAULT_REST_MESSAGE),
      untilEnd,
      credits,
      resume,
      null,
      snapshot.generationPaused,
      { startMs: anchor.startedAtMs, endMs: endAtMs, elapsedSec: elapsedSecInItem(anchor, item.durationMs, nowMs) }
    );
  }

  // ---------------------------------------------------------
  // 3) 配信中: 再生位置（基準）から経過秒を出し、その位置の字幕を返す
  // ---------------------------------------------------------
  if (snapshot.anchor && snapshot.item) {
    const item = snapshot.item;
    const anchor = snapshot.anchor;
    const meta = snapshot.meta;
    // 枠ごとの属性名（生成側が決める）。無ければ display_name を既定値として使う。
    const attributeById = resolveAttributes(meta);
    const sceneNote = resolveSceneNote(meta);
    const fromSec = elapsedSecInItem(anchor, item.durationMs, nowMs);
    const castIds = resolveCastIds(meta, item.castIds);
    const cast: PublicCastMember[] = castIds
      .map((id) => ({ id, name: attributeById.get(id) ?? nameById.get(id) ?? UNKNOWN_SPEAKER }))
      .filter((member) => member.id.length > 0);

    return jsonResponse(
      {
        status: 'live',
        channel: 'cafe-mary',
        slot: item.slot,
        serverNowMs: nowMs,
        // 枠の頭ではなく「その回を実際に流し始めた時刻」と「尺のぶん先の終わり」
        slotStartMs: anchor.startedAtMs,
        slotEndMs: anchor.startedAtMs + item.durationMs,
        durationSec: Math.round(item.durationMs / 1000),
        nextSlot: null,
        elapsedSec: fromSec,
        startOffsetSec: fromSec,
        audioUrl: item.mp3Key ? `${mediaBase}/${item.mp3Key}` : null,
        metaUrl: item.metaKey ? `${mediaBase}/${item.metaKey}` : null,
        ambienceUrl: resolveAmbienceUrl(snapshot.ambienceKey),
        isSponsor: item.kind === 'sponsor',
        prLabel: normalizeMessage(item.prLabel, null),
        cast,
        credits,
        sceneNote,
        // 休止・メンテナンス以外は追加情報なし（プレイヤーはキーの有無だけ見る）
        message: null,
        resumeAt: null,
        resumeLabel: null,
        // 台本の自動生成を止めているか（配信の状態は変えない。生成バッチだけが見る）
        generationPaused: snapshot.generationPaused,
        retryAfterSec: REFRESH_HINT_SEC,
        events: buildPublicEvents(meta, nameById, attributeById, fromSec),
      },
      200,
      { 'cache-control': CACHE_CONTROL }
    );
  }

  // ---------------------------------------------------------
  // 4) 準備中: 次に流せる回がまだ無い（生成待ち）。
  //    キューに回が積まれたら始まる（固定の枠時刻は無い）。告知は
  //    「まもなく開店します」になるよう、slot はいまの分にする。
  // ---------------------------------------------------------
  const waitingSlot = snapshot.waitingSlot ?? wallSlot;
  const waitingStartMs = slotStartMs(waitingSlot);
  return jsonResponse(
    {
      status: 'pending',
      channel: 'cafe-mary',
      slot: waitingSlot,
      serverNowMs: nowMs,
      slotStartMs: waitingStartMs,
      slotEndMs: waitingStartMs + REFRESH_HINT_SEC * 1000,
      nextSlot: waitingSlot,
      elapsedSec: 0,
      startOffsetSec: 0,
      audioUrl: null,
      metaUrl: null,
      ambienceUrl: null,
      isSponsor: false,
      prLabel: null,
      cast: [],
      credits,
      sceneNote: null,
      message: null,
      resumeAt: null,
      resumeLabel: null,
      generationPaused: snapshot.generationPaused,
      retryAfterSec: REFRESH_HINT_SEC,
      events: [],
    },
    200,
    { 'cache-control': CACHE_CONTROL }
  );
};

/** メンテナンス中の再生位置の削除（同じ isolate では 5 秒に 1 回だけ書く） */
async function clearPlayheadForMaintenance(env: Env): Promise<void> {
  await memo('current:clear-playhead', SNAPSHOT_TTL_MS, async () => {
    await clearPlayhead(env);
    return true;
  });
}

/**
 * 停止した時点の「キューの先頭」を覚える（同じ isolate では 5 秒に 1 回だけ書く）。
 * 再開したら、流していた回はその頭から・待機中だったら最後に流し終わった回の
 * 次から流す。既に覚えてあれば（プレイヘッドは消えている）何もしない。
 */
async function rememberQueueHeadForMaintenance(
  env: Env,
  head: QueueHead | null
): Promise<void> {
  if (!head) return;
  await memo('current:queue-head', SNAPSHOT_TTL_MS, async () => {
    await writeQueueHead(env, head);
    return true;
  });
}

/**
 * メンテナンス／休止中のレスポンス。
 * 通常時と同じキー構成のまま音声・イベントを空にし、
 * `message` に店内アナウンス用の一文を入れる（キャッシュは必ず no-store）。
 * `resumeLabel` は「台本と音声が用意済みの回」があるときだけ入る。
 */
function offlineResponse(
  status: 'maintenance' | 'paused',
  slot: string,
  nowMs: number,
  message: string | null,
  retryAfterSec: number,
  credits: string[],
  resume: ResumeInfo | null = null,
  maintenanceUntil: string | null = null,
  generationPaused = false,
  /** 再生位置の窓（休止は実際の開始・終了を渡す）。省略時は slot の分の頭から */
  timing: { startMs: number; endMs: number; elapsedSec: number } | null = null
): Response {
  const startMs = timing ? timing.startMs : slotStartMs(slot);
  const endMs = timing ? timing.endMs : startMs + REFRESH_HINT_SEC * 1000;
  const elapsedSec = timing
    ? timing.elapsedSec
    : Math.max(0, Math.floor((nowMs - startMs) / 1000));
  return jsonResponse(
    {
      status,
      channel: 'cafe-mary',
      slot,
      serverNowMs: nowMs,
      slotStartMs: startMs,
      slotEndMs: endMs,
      nextSlot: null,
      elapsedSec,
      startOffsetSec: 0,
      audioUrl: null,
      metaUrl: null,
      ambienceUrl: null,
      isSponsor: false,
      prLabel: null,
      cast: [],
      credits,
      sceneNote: null,
      message,
      /** 再開予定の枠（無ければ null）。プレイヤーは表示にだけ使う */
      resumeAt: resume ? resume.slot : null,
      resumeLabel: resume ? resume.label : null,
      /** 解除予定（ISO8601 UTC）。生成バッチが「再開準備の枠か」を判断するのに使う */
      maintenanceUntil,
      /** 台本の自動生成を止めているか（生成バッチだけが見る。プレイヤーは参照しない） */
      generationPaused,
      retryAfterSec,
      events: [],
    },
    200,
    { 'cache-control': NO_STORE }
  );
}

/**
 * 「いつ営業を再開できるか」を、再開するキューの先頭が用意済みかで決める。
 *
 * 配信は 30 分の枠で区切らないので、再開は「解除予定の時刻ちょうど」に、
 * キューの先頭（停止した時点で流していた回）から始める。告知は分単位で出す。
 * 台本・音声が無い回は「再開」できないため対象にしない（準備中とだけ出す）。
 * 読み取り失敗はアナウンスを壊さないよう null（＝目処なし）に倒す。
 */
async function resolveResume(
  env: Env,
  slot: string,
  nowMs: number,
  maintenanceUntil: string | null
): Promise<ResumeInfo | null> {
  return memo(`resume:${slot}:${maintenanceUntil ?? ''}`, RESUME_TTL_MS, async () => {
    const untilMs = maintenanceUntil ? Date.parse(maintenanceUntil) : Number.NaN;
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) return null;
    try {
      const head = (await readQueueHead(env)) ?? { slot, inclusive: true };
      const row = await env.DB.prepare(
        "SELECT slot FROM broadcast_logs WHERE status = 'done' AND slot " +
          (head.inclusive ? '>=' : '>') +
          ' ? ORDER BY slot ASC LIMIT 1'
      )
        .bind(head.slot)
        .first<{ slot: string }>();
      if (!row) return null;
      return {
        slot: row.slot,
        atMs: untilMs,
        label: `${jstDateTimeLabel(untilMs)}より営業を再開いたします`,
      };
    } catch {
      return null;
    }
  });
}

/* ---------------------------------------------------------
 * 内部処理
 * ------------------------------------------------------- */

/**
 * 配信の材料をまとめて読む（`memo` 経由で 5 秒だけ使い回す）。
 *
 * 再生位置（`broadcast_playhead`）から「いまどの回を流しているか」を決め、
 * 進んでいれば保存し直す（進んだときだけ D1 に書く）。
 * 尺は配信ログ（mp3 の実測）→ 台本の尺の順で補い、固定の枠長には丸めない。
 * 休止（rest）は音声を持たない回として尺（`REST_DURATION_MS`）だけを使う。
 */
async function buildAirSnapshot(
  env: Env,
  nowMs: number,
  wallSlot: string
): Promise<AirSnapshot> {
  const [charactersResult, configs] = await Promise.all([
    env.DB.prepare(
      'SELECT id, display_name, voicevox_credit_name FROM characters WHERE is_active = 1 ORDER BY sort_order'
    ).all<CharacterRow>(),
    readSystemConfigs(env, [
      'ambience_key',
      ...MAINTENANCE_KEYS,
      ...GENERATION_KEYS,
      ...TEST_MODE_KEYS,
      PLAYHEAD_CONFIG_KEY,
      QUEUE_HEAD_CONFIG_KEY,
    ]),
  ]);

  const maintenanceState = parseMaintenance(configs, nowMs);
  const generationState = parseGeneration(configs);
  const testModeState = parseTestMode(configs);
  const base = {
    characters: charactersResult.results ?? [],
    ambienceKey: configs.get('ambience_key') ?? null,
    generationPaused: generationState.blocked,
    testMode: testModeState.active,
    // テストモードで公開へ出す一文（停止と同じ店内アナウンス。未設定なら既定文）
    testMessage: normalizeMessage(maintenanceState.message, DEFAULT_MAINTENANCE_MESSAGE),
  };

  if (maintenanceState.active) {
    // 停止した時点で流していた回（または最後まで流し終わった回）を、
    // 再開するキューの先頭として覚える。
    let resumeHead: QueueHead | null = null;
    const stopping = parsePlayhead(configs.get(PLAYHEAD_CONFIG_KEY));
    if (stopping) {
      const stoppingCandidates = await loadAirCandidates(env, stopping.slot);
      const stoppingResolution = resolvePlayhead({
        nowMs,
        anchor: stopping,
        candidates: stoppingCandidates,
        baseSlot: stopping.slot,
      });
      if (stoppingResolution.item) {
        resumeHead = { slot: stoppingResolution.item.slot, inclusive: true };
      } else if (stoppingResolution.anchor) {
        resumeHead = { slot: stoppingResolution.anchor.slot, inclusive: false };
      }
    }
    return {
      ...base,
      maintenance: true,
      maintenanceMessage: maintenanceState.message,
      maintenanceUntil: maintenanceState.until,
      anchor: null,
      item: null,
      meta: null,
      nextItem: null,
      waitingSlot: null,
      resumeHead,
    };
  }

  // 再生位置（どの回を・いつ始めたか）。無ければ「キューの先頭」
  // （停止で覚えた再開位置 → 無ければいまの分）から始める。
  const saved = parsePlayhead(configs.get(PLAYHEAD_CONFIG_KEY));
  const storedHead = saved ? null : parseQueueHead(configs.get(QUEUE_HEAD_CONFIG_KEY));
  const head: QueueHead = saved
    ? { slot: saved.slot, inclusive: true }
    : (storedHead ?? { slot: wallSlot, inclusive: true });
  const loaded = await loadAirCandidates(env, head.slot);
  const candidates = loaded.filter((candidate) =>
    head.inclusive ? candidate.slot >= head.slot : candidate.slot > head.slot
  );
  const resolution = resolvePlayhead({
    nowMs,
    anchor: saved,
    candidates,
    baseSlot: head.slot,
    afterSlot: head.inclusive ? null : head.slot,
  });
  if (resolution.next) {
    await writePlayhead(env, resolution.next);
    // 停止で覚えた先頭は、再生を再開したら不要
    if (storedHead) await clearQueueHead(env);
  }

  const anchor = resolution.anchor;
  const item = resolution.item;
  // 再生中の枠の実際の開始時刻を配信ログへ残す（既存の基準の補完も兼ねる）。
  // 同じ基準では isolate 内で 1 回だけ書き、古い DB でも配信は止めない。
  if (anchor) {
    const airStartState = anchor;
    await memo(
      `air-start:${airStartState.slot}:${airStartState.startedAtMs}`,
      AIR_START_MEMO_MS,
      async () => {
        await recordAirStarted(env, airStartState);
        return true;
      }
    );
  }
  if (!anchor || !item) {
    // 待機中（次に流せる回がまだ無い）: キューに回が積まれたら始まる
    return {
      ...base,
      maintenance: false,
      maintenanceMessage: null,
      maintenanceUntil: null,
      anchor,
      item: null,
      meta: null,
      nextItem: null,
      waitingSlot: null,
      resumeHead: null,
    };
  }

  const nextItem = candidates.find((candidate) => candidate.slot > item.slot) ?? null;
  if (item.kind === 'rest') {
    return {
      ...base,
      maintenance: false,
      maintenanceMessage: null,
      maintenanceUntil: null,
      anchor,
      item,
      meta: null,
      nextItem,
      waitingSlot: null,
      resumeHead: null,
    };
  }

  const meta =
    item.metaKey
      ? await memo(`meta:${item.metaKey}`, SNAPSHOT_TTL_MS, () => loadMeta(env, item.metaKey as string))
      : null;
  return {
    ...base,
    maintenance: false,
    maintenanceMessage: null,
    maintenanceUntil: null,
    anchor,
    item,
    meta,
    nextItem,
    waitingSlot: null,
    resumeHead: null,
  };
}

async function loadMeta(env: Env, key: string): Promise<SlotMetaFile | null> {
  if (!env.BUCKET) return null;
  try {
    const object = await env.BUCKET.get(key);
    if (!object) return null;
    const parsed = JSON.parse(await object.text()) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as SlotMetaFile) : null;
  } catch {
    return null;
  }
}

function resolveCastIds(meta: SlotMetaFile | null, castIds: string | null): string[] {
  if (meta && Array.isArray(meta.cast)) {
    const ids = meta.cast.filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (ids.length > 0) return ids;
  }
  return parseIdList(castIds);
}

function parseIdList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
  } catch {
    return [];
  }
}

function uniqueCredits(characters: CharacterRow[]): string[] {
  const names = characters
    .map((character) => character.voicevox_credit_name)
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
  return Array.from(new Set(names));
}

/** meta.attributes（speaker_id → 属性名）を安全に取り出す */
function resolveAttributes(meta: SlotMetaFile | null): Map<string, string> {
  const map = new Map<string, string>();
  const raw = meta?.attributes;
  if (!raw || typeof raw !== 'object') return map;
  for (const [id, label] of Object.entries(raw)) {
    if (typeof label !== 'string') continue;
    const trimmed = label.trim();
    if (id && trimmed) map.set(id, trimmed.slice(0, 40));
  }
  return map;
}

/** 入店時の脚注に出す「その枠の空気感」1行（長すぎる場合は切り詰める） */
function resolveSceneNote(meta: SlotMetaFile | null): string | null {
  const raw = typeof meta?.sceneNote === 'string' ? meta.sceneNote.trim() : '';
  return raw ? raw.slice(0, 120) : null;
}

function resolveMediaBase(env: Env, request: Request): string {
  const configured = (env.MEDIA_BASE_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  return `${new URL(request.url).origin}/api/media`;
}

/**
 * 環境音の指定（system_configs.ambience_key）を URL へ解決する。
 * 空なら null（フロントは既定の cafe-ambience ＝ 店内のざわめきを使う）。
 *  - `rain-ambience.mp3` のような相対名 → `/sounds/rain-ambience.mp3`（同一オリジン）
 *  - `sounds/rain-ambience.mp3` → 同上
 *  - `/...` または絶対 URL（R2 カスタムドメイン等） → そのまま
 * 既定の `cafe-ambience` は AAC（`cafe-ambience.m4a`）で配信する。旧名
 * `cafe-ambience.mp3` が入っていても、フロント（audio-engine.js の
 * `AMBIENCE_ALIASES`）が今の配信ファイルへ読み替える。
 */
function resolveAmbienceUrl(value: string | null | undefined): string | null {
  const raw = (value ?? '').trim();
  if (!raw) return null;
  if (/^(https?:)?\/\//i.test(raw) || raw.startsWith('/')) return raw;
  return `/sounds/${raw.replace(/^sounds\//, '')}`;
}
