/* =========================================================
 * POST /internal/next-slot-config
 * ---------------------------------------------------------
 * GitHub Actions（音声生成バッチ）専用。Bearer 認証必須。
 * 指定枠の生成に必要な「秘匿プロンプト・人格・音声パラメータ」を
 * D1 から取得して返す。プロンプトはリポジトリにもログにも出さない。
 *
 * `dryRun: true` は**デバッグ（収録用）の台本**を作るときの読み出し専用モード。
 * 本番の台帳（broadcast_logs の attempts・status）には**書かない**ので、
 * 何度呼んでも回を消費しない。尺（durationSec）・人数（members）・お題（theme）
 * だけをデバッグ側の指定で差し替えて返す。
 *
 * 配信は 30 分の枠で区切らない（完全キュー型）。自動生成（slot の指定なし）では:
 *   - 新しい回の slot は**キューの積み上げから求めた予想配信開始時刻**
 *     （再生中の回＋再生できる回に実尺を足した末尾。`_lib/queue.ts`）
 *   - キューの行数（再生中の回＋再生できる回）が `stockDepth` 件（既定 12 行）
 *     に達していれば何も作らない（`alreadyGenerated: true`）
 *   - 予約（slot_plans のテーマ／台本／休止、sponsor_schedules）は
 *     **予約時刻を過ぎた最初に作る回**（予想配信開始時刻が予約時刻以降の
 *     最初の行）に 1 回だけ適用し、確定した slot へ `target_slot` を移す
 *   - テールに未確定の行（落ちた run の pending / 失敗した failed）があれば、
 *     その回を作り直す（予想配信開始時刻が過去なら現在の分へ移し替える）
 *
 * 本番（dryRun でない）の尺は**シナリオ次第**（`durationMode: 'scenario'`・
 * `minLines`・`maxDurationSec`）。固定の枠長に丸めず、生成側が台本の行数と
 * TTS の実測から決める。`durationSec` は下限行数から見積もった目安。
 *
 * 生成しない回（`skipGeneration: true`）は 3 種類。呼び出し側は
 * status / plan.kind を見て complete-slot を呼ぶかどうかを変える。
 *   - generation_paused … system_configs の生成停止（手動 paused / 自動 hold の期限内）
 *   - paused            … 休止（slot_plans.kind = 'rest'。キューの末尾へ確定する）
 *   - sponsor           … 案件（sponsor_schedules。固定 MP3 をキューの末尾へ確定する）
 *
 * 公開ページの停止（maintenance_mode）は**生成を止めない**。止めている間も
 * 台本と音声を用意しておき、解除したらすぐ開けられるようにする
 * （生成を止めるのは generation_paused / generation_hold_until だけ）。
 *
 * 生成は 1 本ずつ直列にする（`generationInProgress: true`）。回を確保した回は
 * `broadcast_logs.status = 'pending'` のままなので、別の 1 本（台本＋音声）が
 * 進行中のときは新しい回を確保しない（1 本の音声作成中は次のシナリオの台本を
 * 作らない）。判定は `_lib/generation-claim.ts`。slot を明示した要求（管理画面の
 * 「作成」）とデバッグ（dryRun）はこの直列化の対象外。
 * ========================================================= */

import { isAuthorized } from '../_lib/auth';
import { pickCastSize, selectCast, type CastSelection } from '../_lib/casting';
import {
  DEFAULT_REST_MESSAGE,
  normalizeMessage,
  readGeneration,
} from '../_lib/config';
import {
  errorResponse,
  jsonResponse,
  methodNotAllowed,
  NO_STORE,
  parseJsonBody,
  unauthorizedResponse,
} from '../_lib/http';
import { MAX_SCENARIO_DURATION_SEC } from '../_lib/playhead';
import { readActiveGeneration } from '../_lib/generation-claim';
import {
  REST_DURATION_MINUTES,
  SPONSOR_FALLBACK_DURATION_SEC,
} from '../_lib/queue';
import { NORMAL_SFX_KEYS, TRANSITION_SFX_KEYS } from '../_lib/sfx';
import { loadQueueSnapshot, readStockDepth, type QueueSnapshot } from '../_lib/stock-store';
import {
  isValidSlot,
  jstDateKey,
  seasonOf,
  slotFromMs,
  slotStartMs,
  timeOfDay,
} from '../_lib/time';
import type { BroadcastLogRow, CharacterRow, Env, SlotPlanRow, SponsorRow } from '../_lib/types';

interface NextSlotRequest {
  slot?: string;
  /** デバッグ（収録用）。true なら D1 へ書かず、尺・人数・お題だけ差し替える */
  dryRun?: unknown;
  /** dryRun のときの尺（秒）。60〜3 時間（MAX_SCENARIO_DURATION_SEC）に丸める */
  durationSec?: unknown;
  /** dryRun のときの人数（1〜4）。省略時は有効なキャスト全員 */
  members?: unknown;
  /**
   * dryRun のときのキャスト（話者 id の配列・1〜4 人）。
   * 指定した人だけを、この並び順で使う（`members` より優先）。
   * 知らない id・形の違う id が混ざっていたら 400 `invalid_cast`（黙って別人にしない）。
   */
  cast?: unknown;
  /** dryRun のときのお題（本番の slot_plans は読むだけ） */
  theme?: unknown;
  brief?: unknown;
}

/**
 * デバッグの尺の上限（秒）。
 * 収録は本番の台本（`maxDurationSec`）まで試せるようにする（固定の枠長は使わない）。
 */
const DEBUG_MAX_DURATION_SEC = MAX_SCENARIO_DURATION_SEC;
/** デバッグの人数の上限（プレイヤーの 2 行 2 列に合わせる） */
const DEBUG_MAX_MEMBERS = 4;
/** デバッグのキャスト指定（話者 id）の形。`characters.id` と同じ規則 */
const CAST_ID_PATTERN = /^[a-z0-9_]{1,40}$/;
/** dryRun のお題・補足の文字数上限 */
const DEBUG_MAX_THEME = 120;
const DEBUG_MAX_BRIEF = 400;

interface ConfigRow {
  config_key: string;
  config_value: string;
}

interface TtsSettings {
  format: string;
  bitrateKbps: number;
  channels: number;
}

interface RecentSceneRow {
  slot: string;
  scene_note: string | null;
}

/** 生成側へ渡す「直近の枠の空気感」（台本本文は渡さない） */
interface RecentScene {
  slot: string;
  sceneNote: string | null;
}

const DEFAULT_TTS: TtsSettings = { format: 'mp3', bitrateKbps: 64, channels: 1 };

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  if (!isAuthorized(request, env)) return unauthorizedResponse();
  if (!env || !env.DB) return errorResponse(503, 'database_not_configured');

  const body = (await parseJsonBody<NextSlotRequest>(request)) ?? {};
  const nowMs = Date.now();
  const wallSlot = slotFromMs(nowMs);
  // body.slot を明示されたか（キューから自動で作るのは「おまかせ」のときだけ）
  const askedSlot = typeof body.slot === 'string' && body.slot.trim() !== '';
  // デバッグ（収録用）の読み出し。本番の生成バッチはこのフラグを付けない
  const dryRun = body.dryRun === true;
  const requested = resolveSlot(body.slot, wallSlot);
  if (!requested) return errorResponse(400, 'invalid_slot');

  // キューから作る回を選ぶと変わるので再代入できるようにする
  let slot = requested;
  let slotStart = slotStartMs(slot);
  let stockDepth = await readStockDepth(env);

  try {
    // 0) 生成を止めるのは「自動生成の停止」だけ（公開ページの停止とは独立）。
    //    手動の generation_paused は期限なし、クォータ枯渇の自動停止は
    //    generation_hold_until の期限つき。どちらも配信・公開の状態は変えない。
    //    Gemini を呼ばない復元（--rebuild）とデバッグ（dryRun）は止めない。
    const generation = await readGeneration(env);
    if (generation.blocked && !dryRun) {
      return noStoreJson({
        ok: true,
        slot,
        status: 'generation_paused',
        skipGeneration: true,
        generationPaused: true,
        // 自動停止（クォータ枯渇）の解除予定。手動停止なら null。
        generationHoldUntil: generation.holdUntil,
      });
    }

    // 0.5) 生成の直列化: 1 本の音声作成中は次のシナリオの台本を作らない。
    //      回を確保した回は台帳（broadcast_logs）を status='pending' のままにする
    //      （下の確保で status と completed_at を更新し、complete-slot が done/failed に
    //      変える）。進行中の 1 本がある間は新しい回を確保しない（attempts も消費しない）。
    //      落ちた run の pending は TTL（60 分・workflow の timeout 45 分＋余白）で
    //      無効になる。slot を明示した要求（管理画面の「作成」）とデバッグ（dryRun）は
    //      対象外（作成は人が slot を指定できる・dryRun は台帳を読まない）。
    if (!askedSlot && !dryRun) {
      const active = await readActiveGeneration(env);
      if (active) {
        return noStoreJson({
          ok: true,
          slot: active.slot,
          alreadyGenerated: false,
          generationInProgress: true,
          activeSlot: active.slot,
        });
      }
    }

    // 0.7) キューから作る回を決める（slot の指定なし・本番のみ）。
    //      - 新しい回の slot は、再生中の回＋再生できる回に実尺を積み上げた
    //        末尾の予想配信開始時刻（30 分の枠ではない）
    //      - キューが stockDepth 行に達していれば何も作らない（alreadyGenerated）
    //      - テールに未確定の回（pending / failed）があればその回を作り直す。
    //        予想配信開始時刻が過去なら現在の分へ移し替える
    //      - 予約（テーマ／台本／休止／案件）は予約時刻を過ぎた最初に作る回へ
    //        1 回だけ適用し、確定した slot へ target_slot を移す
    //      デバッグ（dryRun）は指定の slot（未指定なら現在の分）のまま。
    let snapshot: QueueSnapshot | null = null;
    if (!askedSlot && !dryRun) {
      snapshot = await loadQueueSnapshot(env, { nowMs, depth: stockDepth });
      if (snapshot) {
        stockDepth = snapshot.depth;
        if (snapshot.action === 'full') {
          return noStoreJson({
            ok: true,
            slot: snapshot.predictedSlot,
            status: 'full',
            alreadyGenerated: true,
            stockDepth,
          });
        }
        slot = snapshot.nextSlot;
        slotStart = slotStartMs(slot);
        // 自動リトライ待ちで飛ばした枠（skipped）は動かさず、作り直しの
        // 対象にもしない（作るのはその先の枠）
        const tail = snapshot.tailRow && !snapshot.tailRow.skipped ? snapshot.tailRow : null;
        if (tail && snapshot.tailRow && snapshot.tailRow.rebase) {
          await rebaseTailRow(env, snapshot.tailRow.fromSlot, snapshot.tailRow.slot);
        }
        // 休止・案件はテールの未確定回を置き換えない（テールの retry を優先する）
        if (snapshot.plan && !(snapshot.plan.kind === 'rest' && tail)) {
          if (snapshot.plan.kind === 'rest') {
            return await materializeRest(env, slot, snapshot.plan, stockDepth);
          }
          await moveSlotPlan(env, snapshot.plan.target_slot, slot);
        } else if (snapshot.sponsor && !tail) {
          return await materializeSponsor(env, slot, snapshot.sponsor, stockDepth);
        }
      } else {
        // キューの読み取りに失敗した回は、現在の分の回として進める（生成を止めない）
        slot = wallSlot;
        slotStart = slotStartMs(slot);
      }
    }

    const existing = await env.DB.prepare(
      'SELECT slot, cast_ids, r2_mp3_key, r2_meta_key, r2_log_key, is_sponsor, status, attempts FROM broadcast_logs WHERE slot = ?'
    )
      .bind(slot)
      .first<BroadcastLogRow>();

    if (!dryRun && existing && existing.status === 'done') {
      return noStoreJson({ ok: true, slot, alreadyGenerated: true, status: 'done' });
    }

    // 枠プラン（テーマ／台本／休止）。1 枠 1 行・is_active=0 は予約キャンセル扱い。
    const plan = await env.DB.prepare(
      'SELECT target_slot, kind, theme, brief, script_text, message, pr_label, is_active ' +
        'FROM slot_plans WHERE target_slot = ? AND is_active = 1'
    )
      .bind(slot)
      .first<SlotPlanRow>();

    // デバッグ（dryRun）: お題を指定されたときだけ、D1 の予約の代わりに
    // この応答へ「テーマ枠」を差し込む（本番の slot_plans は読むだけ）。
    const debugTheme = dryRun ? normalizeDebugText(body.theme, DEBUG_MAX_THEME) : '';
    const debugBrief = dryRun ? normalizeDebugText(body.brief, DEBUG_MAX_BRIEF) : '';
    const effectivePlan: SlotPlanRow | null = debugTheme
      ? {
          target_slot: slot,
          kind: 'theme',
          theme: debugTheme,
          brief: debugBrief || null,
          script_text: null,
          message: null,
          pr_label: null,
          is_active: 1,
        }
      : plan;

    // 休止枠: 生成せず、プレイヤーへ出す一文だけ返す（broadcast_logs も作らない）
    if (plan && plan.kind === 'rest' && !dryRun) {
      return noStoreJson({
        ok: true,
        slot,
        status: 'paused',
        skipGeneration: true,
        generationPaused: false,
        message: normalizeMessage(plan.message, DEFAULT_REST_MESSAGE),
        plan: serializePlan(plan),
      });
    }

    // デバッグ（dryRun）は案件枠でも台本を作る（本番の案件は固定 MP3 のまま）
    const sponsor = dryRun
      ? null
      : await env.DB.prepare(
          'SELECT target_slot, r2_mp3_key, r2_json_key, pr_label FROM sponsor_schedules WHERE target_slot = ? AND is_active = 1'
        )
          .bind(slot)
          .first<SponsorRow>();

    // この回の後ろに案件の予約が控えているか（直前の回を「心穏やかなトーン」で
    // 締めるために使う）。予約は確定した時点で is_active=0 になるので、
    // 残っている予約のうち予約時刻がこの回以前のものが「次に来る案件」。
    const nextSponsor = await env.DB.prepare(
      'SELECT target_slot FROM sponsor_schedules WHERE is_active = 1 AND target_slot <= ? ORDER BY target_slot ASC LIMIT 1'
    )
      .bind(slot)
      .first<{ target_slot: string }>();

    // 生成開始を記録（二重実行・再実行の追跡用）
    // デバッグ（dryRun）は本番の台帳を汚さないよう、ここでは何も書かない。
    // status を pending に戻し、completed_at に確保時刻を入れる（生成の直列化の目印。
    // `_lib/generation-claim.ts` が「pending かつ確保から TTL 以内」を進行中とみなす）。
    // 完了・失敗は complete-slot が status と completed_at を上書きする。
    let attempts = 0;
    if (!dryRun) {
      await env.DB.prepare(
        "INSERT INTO broadcast_logs (slot, cast_ids, status, attempts, is_sponsor, completed_at) VALUES (?, '[]', 'pending', 1, ?, datetime('now')) " +
          'ON CONFLICT(slot) DO UPDATE SET attempts = broadcast_logs.attempts + 1, ' +
          "status = 'pending', completed_at = datetime('now')"
      )
        .bind(slot, sponsor ? 1 : 0)
        .run();

      const claim = await env.DB.prepare('SELECT attempts FROM broadcast_logs WHERE slot = ?')
        .bind(slot)
        .first<{ attempts: number }>();
      attempts = claim?.attempts ?? 1;
    }

    const previous = await env.DB.prepare(
      'SELECT cast_ids FROM broadcast_logs WHERE slot < ? ORDER BY slot DESC LIMIT 1'
    )
      .bind(slot)
      .first<{ cast_ids: string }>();

    // 直近の枠の空気感（sceneNote だけ）。生成側は「同じ関係・同じ話の切り口を
    // 繰り返さない」ための材料に使う。台本本文・プロンプトは返さない。
    // テーブル未作成や一時障害でも生成を止めない（空で続行する）。
    let recent: RecentScene[] = [];
    try {
      const rows = await env.DB.prepare(
        "SELECT slot, scene_note FROM slot_scripts WHERE slot < ? AND COALESCE(scene_note, '') <> '' ORDER BY slot DESC LIMIT 12"
      )
        .bind(slot)
        .all<RecentSceneRow>();
      recent = (rows.results ?? []).map((row) => ({ slot: row.slot, sceneNote: row.scene_note }));
    } catch {
      recent = [];
    }

    const characters = await env.DB.prepare(
      'SELECT id, display_name, gender, age_group, role_hint, attribute_hint, voicevox_speaker_id, voicevox_style_id, ' +
        'voicevox_credit_name, speed_scale, intonation_scale, volume_scale, persona_prompt ' +
        'FROM characters WHERE is_active = 1 ORDER BY sort_order'
    ).all<CharacterRow>();

    const configs = await env.DB.prepare('SELECT config_key, config_value FROM system_configs').all<ConfigRow>();
    const configMap = new Map((configs.results ?? []).map((row) => [row.config_key, row.config_value]));

    // 1 人枠を「電話」として出すか、出さないか（'off' で 2 人以上に固定）。
    // 既定は 'phone'（D1 実測で独り言の枠が分かりにくかったため、電話の形を強制する）。
    const soloMode = (configMap.get('solo_mode') ?? 'phone').trim().toLowerCase();
    const allowSolo = soloMode !== 'off';

    const pool = characters.results ?? [];
    // デバッグ（dryRun）のキャスト: `cast`（話者 id の指定）> `members`（人数）> 全員。
    // 指定が壊れているときは黙って別のキャストにせず 400 で止める。
    // **dryRun のときだけ**止める（本番は `dryRunCast` が必ず null になるので、
    // ここを `dryRunCast === null` だけで見ると本番の生成が毎回 invalid_cast で落ちる）。
    const dryRunCast = dryRun ? debugCast(pool, body.members, body.cast) : null;
    if (dryRun && dryRunCast === null) return errorResponse(400, 'invalid_cast');
    const selection: CastSelection = sponsor
      ? { cast: [], reusedIds: [] }
      : dryRun
        ? { cast: dryRunCast ?? [], reusedIds: [] }
        : selectCast(pool, pickCastSize(Math.random, allowSolo), parseIdList(previous?.cast_ids));

    const tts = parseTts(configMap.get('tts_settings'));
    const isSponsor = Boolean(sponsor);
    const minLines = dryRun ? null : scenarioMinLines(slot);
    // 尺は応答と metaContract の両方が使う。
    // 本番は台本の行数と TTS の実測で決まる（固定の枠長にしない）。ここでは
    // 下限行数 × 平均行間（`SCENARIO_ESTIMATE_LINE_SEC`）の目安だけを返す。
    const durationSec = dryRun
      ? debugDurationSec(body.durationSec)
      : scenarioEstimateSec(minLines ?? SCENARIO_MIN_LINES);

    return noStoreJson({
      ok: true,
      slot,
      // 次に流れる回の slot はキュー次第（固定の枠ではない）ので返さない
      nextSlot: null,
      slotStartMs: slotStart,
      slotStartUnix: Math.floor(slotStart / 1000),
      slotEndUnix: Math.floor((slotStart + durationSec * 1000) / 1000),
      durationSec,
      /*
       * 完全キュー型（本番）: 尺は**シナリオ次第**（固定の枠長にしない）。
       * 生成側（scripts/generate.py）はこの印を見て、秒数・タイムコードを書かせず
       * 行数だけを下限に 1 回で書き切る。尺は台本の量と TTS の実測で決まり、
       * そのまま配信の尺（duration_sec）になる。
       * `slot` はキューの積み上げから求めた予想配信開始時刻なので、
       * 内容（時間帯・季節）はその時刻に合わせる。
       * デバッグ（dryRun）は従来どおり指定の尺。
       */
      durationMode: dryRun ? 'fixed' : 'scenario',
      // 完全キュー型の下限行数（本番のみ。時間帯で変える）
      minLines,
      // 尺の安全上限（秒）。シナリオが長くなっても TTS と R2 を守る
      maxDurationSec: MAX_SCENARIO_DURATION_SEC,
      timeOfDay: timeOfDay(slot),
      // 季節感（月・行事）。生成側はプロンプトの {season_label} / {month}
      // （互換で {season} / {season_note}）へ差し込む（docs/SPEC.md §3.4）。
      season: seasonOf(slot),
      nextIsSponsor: Boolean(nextSponsor) && !sponsor,
      alreadyGenerated: false,
      attempts,
      // 先読みの深さ（何枠先まで作るか）。枠を明示したときも現在値を返す。
      stockDepth,
      skipGeneration: isSponsor,
      isSponsor,
      // ここへ来る時点で「自動生成の停止」は解除されている（上で早期 return 済み）
      generationPaused: false,
      // 枠プラン（テーマ／台本）。休止は上で早期 return 済みなのでここでは null か theme/script。
      plan: effectivePlan ? serializePlan(effectivePlan) : null,
      // デバッグ（収録用）の読み出しで、本番の台帳を書いていないことを示す
      dryRun,
      // 直近 12 枠の sceneNote（新しい順）。生成側は重複回避にだけ使う。
      recent,
      // 直近の本題の履歴（system_configs.topic_history の JSON 配列・新しい順）。
      // 生成側は種の id で「同じ本題を続けて出さない」を判定する（pick_topic）。
      // まだ無い環境・壊れた値でも生成は止めない（null を返し、生成側が空履歴で進む）。
      topicHistory: configMap.get('topic_history') ?? null,
      sponsor: sponsor
        ? { mp3Key: sponsor.r2_mp3_key, jsonKey: sponsor.r2_json_key, prLabel: sponsor.pr_label }
        : null,
      delivery: {
        mp3Key: sponsor ? sponsor.r2_mp3_key : `audio/${slot}.mp3`,
        metaKey: sponsor ? sponsor.r2_json_key : `meta/${slot}.json`,
        logKey: `logs/${jstDateKey(slotStart)}/${slot}.txt`,
      },
      peopleCount: selection.cast.length,
      reusedIds: selection.reusedIds,
      cast: selection.cast.map((character) => ({
        id: character.id,
        name: character.display_name,
        gender: character.gender,
        ageGroup: character.age_group,
        roleHint: character.role_hint,
        attributeHint: character.attribute_hint,
        voicevox: {
          speakerId: character.voicevox_speaker_id,
          styleId: character.voicevox_style_id,
          speedScale: character.speed_scale,
          intonationScale: character.intonation_scale,
          volumeScale: character.volume_scale,
        },
        persona: character.persona_prompt,
      })),
      // 案件枠は生成しないため、秘匿プロンプトは返さない（最小権限）
      config: isSponsor
        ? null
        : {
            basePrompt: configMap.get('base_prompt') ?? null,
            styleRules: configMap.get('style_rules') ?? null,
            ngWords: configMap.get('ng_words') ?? null,
            // 旧キー（seasonal_topics）も読めるようにしておく
            topicSeeds: configMap.get('topic_seeds') ?? configMap.get('seasonal_topics') ?? null,
            // VOICEVOX の読みの上書き（TTS へ渡す文字だけ。字幕は漢字のまま）
            readings: parseReadings(configMap.get('tts_readings')),
            // 枠プラン（テーマ／台本の差し込み）。無ければ null。
            theme: effectivePlan?.kind === 'theme' ? effectivePlan.theme ?? null : null,
            brief: effectivePlan?.kind === 'theme' ? effectivePlan.brief ?? null : null,
            scriptText: effectivePlan?.kind === 'script' ? effectivePlan.script_text ?? null : null,
            tts,
          },
      metaContract: buildMetaContract(
        slot,
        selection.cast,
        sponsor?.r2_json_key ?? undefined,
        effectivePlan,
        durationSec
      ),
    });
  } catch {
    return errorResponse(500, 'internal_error');
  }
};

/* ---------------------------------------------------------
 * 内部処理
 * ------------------------------------------------------- */

/** dryRun の尺（秒）。60〜`DEBUG_MAX_DURATION_SEC` に丸める（指定が無ければ 15 分） */
function debugDurationSec(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 900;
  return Math.min(DEBUG_MAX_DURATION_SEC, Math.max(60, Math.round(num)));
}

/**
 * dryRun のキャスト。
 *
 *   1. `cast`（話者 id の配列）があれば、**その人だけ**をその並び順で返す
 *      （デバッグ画面の「キャスト」で選んだ顔ぶれ。抽選しない）
 *   2. 無ければ `members`（人数）の先頭から N 人
 *   3. どちらも無ければ有効なキャスト全員（誰を話させるかは台本側が決める）
 *
 * `cast` が壊れている（配列でない・知らない id・5 人以上）ときは null を返し、
 * 呼び出し側が 400 `invalid_cast` にする（黙って別のキャストへ差し替えない）。
 */
export function debugCast(
  pool: CharacterRow[],
  members: unknown,
  cast?: unknown
): CharacterRow[] | null {
  if (Array.isArray(cast) && cast.length > 0) {
    if (cast.length > DEBUG_MAX_MEMBERS) return null;
    const byId = new Map(pool.map((character) => [character.id, character]));
    const picked: CharacterRow[] = [];
    for (const item of cast) {
      if (typeof item !== 'string') return null;
      const id = item.trim();
      if (!CAST_ID_PATTERN.test(id)) return null;
      const found = byId.get(id);
      if (!found) return null;
      if (!picked.includes(found)) picked.push(found);
    }
    return picked.length > 0 ? picked : null;
  }
  const num = Number(members);
  if (!Number.isFinite(num) || num < 1) return pool;
  return pool.slice(0, Math.min(DEBUG_MAX_MEMBERS, Math.round(num)));
}

/** dryRun のお題・補足（空白を 1 つに畳んで長さを切る） */
function normalizeDebugText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

function noStoreJson(payload: unknown): Response {
  return jsonResponse(payload, 200, { 'cache-control': NO_STORE });
}

/** body の slot を検証。未指定なら `fallback`（いまの分）を返す */
function resolveSlot(value: unknown, fallback: string): string | null {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  return isValidSlot(value) ? value : null;
}

/**
 * 完全キュー型（本番）の下限行数（= 1 ブロックの目安）。
 *
 * 尺はシナリオ次第（行数と TTS の実測で決まり、固定の枠長にしない）。
 * 1 回の生成は約 100 行（11〜12 分）の短いブロックとして書き、配信の尺は
 * ブロックを繋いで足していく（`broadcast_playhead` が各回の尺を積む）。
 * 1 回で 200 行を書き切らせると息切れ・水増しが起きるため、昼夜とも 100 行。
 * 下限だけは「薄い台本を配信しない」ために置く。
 */
const SCENARIO_MIN_LINES = 100;
const SCENARIO_MIN_LINES_NIGHT = 100;

function scenarioMinLines(slot: string): number {
  return timeOfDay(slot) === 'night' ? SCENARIO_MIN_LINES_NIGHT : SCENARIO_MIN_LINES;
}

/**
 * 尺の目安を出すときの 1 行あたりの秒数（プロンプトの平均行間 7.5 秒と揃える）。
 * 下限行数 × この値が「だいたい何秒の回になるか」の見積もり。
 * 実際の尺は台本の行数と TTS の実測（`duration_sec`）で決まる。
 */
const SCENARIO_ESTIMATE_LINE_SEC = 7.5;

function scenarioEstimateSec(minLines: number): number {
  const lines = Math.max(20, Math.round(Number(minLines) || SCENARIO_MIN_LINES));
  return Math.round(lines * SCENARIO_ESTIMATE_LINE_SEC);
}

/**
 * テールの未確定行（pending / failed）の slot を現在の分へ移し替える（rebase）。
 * attempts・失敗の履歴はそのまま引き継ぐ（同じ回の作り直しとして数える）。
 */
async function rebaseTailRow(env: Env, fromSlot: string, toSlot: string): Promise<void> {
  if (!fromSlot || !toSlot || fromSlot === toSlot) return;
  try {
    const conflict = await env.DB.prepare('SELECT slot FROM broadcast_logs WHERE slot = ?')
      .bind(toSlot)
      .first<{ slot: string }>();
    if (conflict) return;
    await env.DB.prepare('UPDATE broadcast_logs SET slot = ? WHERE slot = ?')
      .bind(toSlot, fromSlot)
      .run();
  } catch {
    /* 移せなくても生成は続ける（元の slot のまま作り直す） */
  }
}

/**
 * 予約（テーマ／台本）を確定した slot へ移す。
 * 移した先で予約の内容が読めるようにするため（再試行でも同じ内容になる）。
 * 移せない（同じ slot に別の予約がある）ときは元の予約を外す。
 */
async function moveSlotPlan(env: Env, fromSlot: string, toSlot: string): Promise<void> {
  if (!fromSlot || !toSlot || fromSlot === toSlot) return;
  try {
    await env.DB.prepare(
      "UPDATE slot_plans SET target_slot = ?, updated_at = datetime('now') WHERE target_slot = ? AND is_active = 1"
    )
      .bind(toSlot, fromSlot)
      .run();
  } catch {
    try {
      await env.DB.prepare('UPDATE slot_plans SET is_active = 0 WHERE target_slot = ?')
        .bind(fromSlot)
        .run();
    } catch {
      /* 外せなくても生成は止めない */
    }
  }
}

/**
 * 休止の予約をキューの末尾へ確定する（音声を持たない回）。
 * broadcast_logs に done（mp3 なし・尺あり）の行を作り、slot_plans は
 * 確定した slot へ移して使用済み（is_active=0）にする。
 */
async function materializeRest(
  env: Env,
  slot: string,
  plan: SlotPlanRow,
  stockDepth: number
): Promise<Response> {
  await moveSlotPlan(env, plan.target_slot, slot);
  try {
    await env.DB.prepare('UPDATE slot_plans SET is_active = 0 WHERE target_slot = ?')
      .bind(slot)
      .run();
  } catch {
    /* 使用済みにできなくても下の回は作る */
  }
  try {
    await env.DB.prepare(
      'INSERT INTO broadcast_logs ' +
        '(slot, cast_ids, r2_mp3_key, r2_meta_key, r2_log_key, is_sponsor, status, duration_sec, completed_at) ' +
        "VALUES (?, '[]', NULL, NULL, NULL, 0, 'done', ?, datetime('now')) " +
        "ON CONFLICT(slot) DO UPDATE SET cast_ids = '[]', is_sponsor = 0, status = 'done', " +
        'r2_mp3_key = NULL, r2_meta_key = NULL, r2_log_key = NULL, duration_sec = excluded.duration_sec, ' +
        "error_code = NULL, error_detail = NULL, completed_at = datetime('now')"
    )
      .bind(slot, REST_DURATION_MINUTES * 60)
      .run();
  } catch {
    return errorResponse(500, 'internal_error');
  }
  return noStoreJson({
    ok: true,
    slot,
    status: 'paused',
    skipGeneration: true,
    generationPaused: false,
    message: normalizeMessage(plan.message, DEFAULT_REST_MESSAGE),
    plan: serializePlan(plan),
    stockDepth,
  });
}

/**
 * 案件の予約をキューの末尾へ確定する（固定 MP3 の回）。
 * 尺は案件の meta JSON（`durationSec`）→ 読めなければ控え（60 秒）。
 * broadcast_logs に done の行を作り、sponsor_schedules は確定した slot へ
 * 移して使用済み（is_active=0）にする。
 */
async function materializeSponsor(
  env: Env,
  slot: string,
  sponsor: SponsorRow,
  stockDepth: number
): Promise<Response> {
  const durationSec = await sponsorDurationSec(env, sponsor);
  if (sponsor.target_slot !== slot) {
    try {
      await env.DB.prepare('UPDATE sponsor_schedules SET target_slot = ? WHERE target_slot = ?')
        .bind(slot, sponsor.target_slot)
        .run();
    } catch {
      /* 移せなくても回は作る（文言は slot 一致で引けなくなるが配信は止めない） */
    }
  }
  try {
    await env.DB.prepare('UPDATE sponsor_schedules SET is_active = 0 WHERE target_slot = ?')
      .bind(slot)
      .run();
  } catch {
    /* 使用済みにできなくても下の回は作る */
  }
  try {
    await env.DB.prepare(
      'INSERT INTO broadcast_logs ' +
        '(slot, cast_ids, r2_mp3_key, r2_meta_key, r2_log_key, is_sponsor, status, duration_sec, completed_at) ' +
        "VALUES (?, '[]', ?, ?, NULL, 1, 'done', ?, datetime('now')) " +
        "ON CONFLICT(slot) DO UPDATE SET is_sponsor = 1, status = 'done', " +
        'r2_mp3_key = excluded.r2_mp3_key, r2_meta_key = excluded.r2_meta_key, ' +
        'duration_sec = excluded.duration_sec, error_code = NULL, error_detail = NULL, ' +
        "completed_at = datetime('now')"
    )
      .bind(slot, sponsor.r2_mp3_key, sponsor.r2_json_key, durationSec)
      .run();
  } catch {
    return errorResponse(500, 'internal_error');
  }
  const slotStart = slotStartMs(slot);
  return noStoreJson({
    ok: true,
    slot,
    nextSlot: null,
    slotStartMs: slotStart,
    slotStartUnix: Math.floor(slotStart / 1000),
    slotEndUnix: Math.floor((slotStart + durationSec * 1000) / 1000),
    durationSec,
    durationMode: 'scenario',
    minLines: null,
    maxDurationSec: MAX_SCENARIO_DURATION_SEC,
    timeOfDay: timeOfDay(slot),
    season: seasonOf(slot),
    nextIsSponsor: false,
    alreadyGenerated: false,
    attempts: 0,
    stockDepth,
    skipGeneration: true,
    isSponsor: true,
    generationPaused: false,
    plan: null,
    dryRun: false,
    recent: [],
    topicHistory: null,
    sponsor: {
      mp3Key: sponsor.r2_mp3_key,
      jsonKey: sponsor.r2_json_key,
      prLabel: sponsor.pr_label,
    },
    delivery: {
      mp3Key: sponsor.r2_mp3_key,
      metaKey: sponsor.r2_json_key,
      logKey: `logs/${jstDateKey(slotStart)}/${slot}.txt`,
    },
    peopleCount: 0,
    reusedIds: [],
    cast: [],
    config: null,
    metaContract: null,
  });
}

/** 案件の MP3 の尺（秒）。meta JSON の durationSec → 読めなければ控え */
async function sponsorDurationSec(env: Env, sponsor: SponsorRow): Promise<number> {
  const key = sponsor.r2_json_key;
  if (key && env.BUCKET) {
    try {
      const object = await env.BUCKET.get(key);
      if (object) {
        const parsed = JSON.parse(await object.text()) as { durationSec?: unknown };
        const num = Number(parsed?.durationSec);
        if (Number.isFinite(num) && num > 0) return Math.round(num);
      }
    } catch {
      /* 読めなければ控えを使う */
    }
  }
  return SPONSOR_FALLBACK_DURATION_SEC;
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

function parseTts(raw: string | undefined): TtsSettings {
  if (!raw) return DEFAULT_TTS;
  try {
    const parsed = JSON.parse(raw) as Partial<TtsSettings>;
    return {
      format: typeof parsed.format === 'string' && parsed.format ? parsed.format : DEFAULT_TTS.format,
      bitrateKbps: Number.isFinite(parsed.bitrateKbps)
        ? Number(parsed.bitrateKbps)
        : DEFAULT_TTS.bitrateKbps,
      channels: Number.isFinite(parsed.channels) ? Number(parsed.channels) : DEFAULT_TTS.channels,
    };
  } catch {
    return DEFAULT_TTS;
  }
}

const READINGS_LIMIT = 500;
const KATAKANA_PATTERN = /^[ァ-ヶー・]+$/;

/**
 * VOICEVOX の読みの上書き（D1 `system_configs.tts_readings`）。
 *
 * `{"珈琲":"コーヒー","焙煎":"バイセン"}` の形。字幕は漢字のまま、TTS に渡す
 * 文字だけを置き換える。1 文字キー・カタカナ以外の値は捨てる（誤爆防止）。
 * 既定辞書は scripts/scenario_quality.py が持つ（ここは上書きだけを返す）。
 */
function parseReadings(raw: string | null | undefined): Record<string, string> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const readings: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (Object.keys(readings).length >= READINGS_LIMIT) break;
      const word = String(key ?? '').trim();
      if (word.length < 2) continue;
      if (typeof value !== 'string') continue;
      // ひらがなはカタカナへ寄せる（運用側が読みを書きやすいように）
      const reading = value
        .trim()
        .replace(/[\u3041-\u3096]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0x60));
      if (!reading || !KATAKANA_PATTERN.test(reading)) continue;
      readings[word] = reading;
    }
    return Object.keys(readings).length ? readings : null;
  } catch {
    return null;
  }
}

/** public/js/audio-engine.js の SFX_FILES と一致（未定義の sound は無音スキップ） */

/**
 * se（効果音）の個数の指示。
 *
 * 基準は「1 時間あたり 20〜36 個の割合」（`validate_meta.py` は 1 時間あたり
 * 20〜60 個で警告する）。固定の枠長は使わず、回の尺の目安に比例させる。
 */
function seCountNote(durationSec: number): string {
  const base =
    '会話の合間（行間の短い無音）に置き、同じ効果音を短時間に連続で置かない。' +
    'セリフで音を話題にしたら、その直前か同時に鳴らす。';
  const fallback = scenarioEstimateSec(SCENARIO_MIN_LINES);
  const span = Math.max(60, Math.round(Number(durationSec) || fallback));
  const low = Math.max(3, Math.round((span / 3600) * 20));
  const high = Math.max(low + 2, Math.round((span / 3600) * 36));
  return `se は ${span} 秒の回で ${low}〜${high} 個（1 時間あたり 20〜36 個の割合）。${base}`;
}

/** 生成スクリプトとフロントの共通契約（meta/{slot}.json） */
function buildMetaContract(
  slot: string,
  cast: CharacterRow[],
  metaKey = `meta/${slot}.json`,
  plan: SlotPlanRow | null = null,
  durationSec = scenarioEstimateSec(SCENARIO_MIN_LINES)
) {
  const season = seasonOf(slot);
  const firstSpeaker = cast[0]?.id ?? 'young_man';
  const attributeExample = cast[0]?.display_name ?? '若い男性';
  const notes = [
    'sceneNote は 30〜50 文字の1文。入店時に「* 隣の席の気配に耳を澄ませています *」の直後に脚注として流れる（あらすじ・ネタバレ不要）。',
    'attributes は cast 全員分を用意し、枠内では変更しない（途中入店でも誰が話しているか分かるように）。属性は固定せず、その枠の設定と声質に合うものを選ぶ。',
    '属性名は人物の性別・年齢層と矛盾させない（男性キャラに「女子高生」「主婦」、女性キャラに「男子学生」「お父さん」を付けない）。',
    '人数は固定しない。全員を必ず登場させなくてよく、途中参加・途中退席も可。`lines[].present` に、その行の時点で席に居る cast の id を入れ、人数が変わった最初の行だけ更新する（最大 4 名）。',
    '舞台は店内の同じ席。店外・帰り道・歩きながらの会話は書かない。退店・会計・別れの挨拶は書かない（場面転換のドアの開閉とドアベルは機械側が枠の冒頭と枠末に自動で置く）。枠の終わり方は base_prompt の【終わり方（場面転換）】に従い、動作の効果音と間で締める。退店した組を同じ枠で再入店させない（出て行った組がまた会話を始めると「退店したのに話している」になる）。',
    `lines[].t / se[].t は枠内の絶対秒（0〜${Math.round(Number(durationSec))}）。1 行は 15〜30 文字。会話の間隔（1 行の頭から次の行の頭まで）は 5.5〜8.5 秒（平均 7.5 秒）を目安に、5.5〜10 秒の範囲でテンポよくばらつかせる（1 行の発話が 2〜5 秒あるので、無言は 2〜6 秒）。10 秒を超える無言は作らない。6 秒以上空くときは、se の総数上限を超えない範囲で間に効果音を 1 つ置く。`,
    'speaker_id は characters.id（属性スラッグ）。字幕に出るのは attributes の値（無ければ characters.display_name）。',
    'sound は soundKeys のいずれか。未定義キーは無音スキップで字幕だけ出る。coffee_brew は「ミル → エスプレッソ」の合成キー（マスターが淹れている背景）。door_bell / exit_sequence は場面転換専用（transitionSoundKeys）で通常の効果音には含めない。機械側がブロックの境界に置くので出力しない。',
    seCountNote(durationSec),
    '店内 BGM・有線・流れている曲は話題にしない（実際には流していない）。音の話はドアベル・カップ・足音など実際に鳴る音にする。',
    '客の動作音（cup_put / page_turn / typing / phone_tap / ice_glass など）は偏らせず、場面に合えば 1 枠で 1 回は使う。スマホ操作は phone_tap、PC のキーボードは typing（スマホに typing を使わない）。布は cloth_rustle（座り直す・上着を直す）と cloth_fall（上着を脱いで膝に置く）。手元の動作には専用の音がある（物を置く put_item・鞄を開ける bag_open / 置く bag_put・ファスナー zipper・スプーンで混ぜる cup_stir・紙を広げる paper_rustle・ペンで書く/サインする pen_write・ペンを置く pen_click・会計のレジ register_open）。音源の無い動作（食事をする・腕を伸ばすだけ）は効果音を置かない（無音でよい。typing や page_turn で代用しない）。背景の淹れる音は coffee_brew を 1 時間あたり 3〜6 回の割合で、鳴ったことに誰も触れなくてよい。',
    '構成はグループ制。1 グループ 5〜25 分で、話す話題は 1 グループ 1 本（最低 8 往復）に絞り、小さな脱線を挟む。隣り合うグループは関係・話題・終わり方の型を変える。大逆転や強いギャグは使わない。数分の無言を作らない。枠の最後を「……」だけの行で終えない（残り時間を記号や情景の呟きで埋めない）。',
    'lines[].cue は 10 文字以内の調子・動き（例「小声で」「窓の外を見る」）。TTS では読み上げず、字幕にだけ添える。感情や意図が変わる所だけ、全体の 1 割まで。',
    '1人（電話）の枠は冒頭 3 行以内に「もしもし」を入れ、相手の返答待ちの間を入れる。オチは「勘違いに気づいて照れる」等の穏やかな着地か、オチなしの余韻で終える。',
    '次の枠が案件（nextIsSponsor = true）の場合は、枠の後半から心穏やかなトーンにして余韻で締める。',
    `季節感（${season.label}・${season.month}月）は背景として 2 つまで（窓の外・服装・飲み物）。季節の話題は 15 分に 1 回までにし、残りは時期を問わない話題にする。`,
    '「寒い」「温かい飲み物」「マフラー」を会話の中心にしない。天気・気温の話は冒頭の 1 往復まで。',
    'sceneNote は「静かなカフェで」「温かい飲み物を片手に」「冬の朝」「年の瀬」「ぼんやり」「穏やかな」「窓際」を使わず、関係・用事・場所の変化で書く（直近の枠と書き出しを変える）。',
    '季節や気温を説明口調で語らない。作中の年月日・西暦は明示しない（「今年の冬は…」程度の言い回しにとどめる）。',
  ];
  if (season.event) {
    notes.push(
      `この時期の行事「${season.event}」に自然に触れてよい（${season.eventNote ?? '控えめに'}）。行事の説明や解説はしない。`
    );
  }

  if (plan?.kind === 'theme' && plan.theme) {
    notes.push(
      'この枠はお題の指定あり。お題には自然に触れ、説明・講義口調にはしない。お題から外れた日常の雑談を挟んでもよい。'
    );
  }
  if (plan?.kind === 'script' && plan.script_text) {
    notes.push('この枠は台本の指定あり。台本の内容・順序を変えず、話者と間（ま）だけ自然に整える。');
  }

  return {
    version: 1,
    key: metaKey,
    example: {
      slot,
      durationSec: Math.round(Number(durationSec)),
      sceneNote: '夕方の窓際で、若い男性と女子高生が帰り道のことをぼんやり話しています',
      cast: cast.map((character) => character.id),
      attributes: { [firstSpeaker]: attributeExample },
      lines: [
        {
          t: 12.5,
          speaker_id: firstSpeaker,
          present: cast.slice(0, 4).map((character) => character.id),
          text: '……ここ、静かでいいですね。',
          cue: '小声で',
        },
      ],
      se: [{ t: 30.2, sound: 'cup_put', label: 'カップを置く音' }],
    },
    // 通常の店内効果音だけを渡す。場面転換専用の door_bell / exit_sequence は
    // transitionSoundKeys に分け、モデルには出力させない（境界は機械側が置く）。
    soundKeys: [...NORMAL_SFX_KEYS],
    transitionSoundKeys: [...TRANSITION_SFX_KEYS],
    notes,
  };
}

/** 枠プランのうち生成バッチへ渡してよい項目だけを返す（note は出さない） */
function serializePlan(plan: SlotPlanRow) {
  return {
    kind: plan.kind,
    theme: plan.theme,
    brief: plan.brief,
    scriptText: plan.kind === 'script' ? plan.script_text : null,
    prLabel: plan.pr_label,
  };
}
