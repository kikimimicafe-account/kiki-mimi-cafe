/* =========================================================
 * POST /internal/next-slot-config
 * ---------------------------------------------------------
 * GitHub Actions（音声生成バッチ）専用。Bearer 認証必須。
 * 指定枠の生成に必要な「秘匿プロンプト・人格・音声パラメータ」を
 * D1 から取得して返す。プロンプトはリポジトリにもログにも出さない。
 *
 * `dryRun: true` は**デバッグ（収録用）の台本**を作るときの読み出し専用モード。
 * 本番の台帳（broadcast_logs の attempts・status）には**書かない**ので、
 * 何度呼んでも枠を消費しない。尺（durationSec）・人数（members）・お題（theme）
 * だけをデバッグ側の指定で差し替えて返す（デバッグの尺は 30 分に固定）。
 *
 * 本番（dryRun でない）の尺は**シナリオ次第**（`durationMode: 'scenario'`・
 * `minLines`・`maxDurationSec`）。30 分に固定せず、生成側が台本の行数と
 * TTS の実測から決める。配信は完全キュー型なので、再生位置
 * （`system_configs.broadcast_playhead`）が壁時計より先へ進んでいるときは、
 * 先読みの窓と「次の枠」をその枠から数える（尺の短い回を続けて消化しても
 * 在庫が尽きないように）。
 *
 * 生成しない枠（`skipGeneration: true`）は 3 種類。呼び出し側は
 * status / plan.kind を見て complete-slot を呼ぶかどうかを変える。
 *   - generation_paused … system_configs の生成停止（手動 paused / 自動 hold の期限内）
 *   - paused            … slot_plans.kind = 'rest'（その枠だけ休止）
 *   - sponsor           … sponsor_schedules（固定 MP3 を確定するだけ）
 *
 * 公開ページの停止（maintenance_mode）は**生成を止めない**。止めている間も
 * 台本と音声を用意しておき、解除したらすぐ開けられるようにする
 * （生成を止めるのは generation_paused / generation_hold_until だけ）。
 *
 * 生成は 1 本ずつ直列にする（`generationInProgress: true`）。枠を確保した回は
 * `broadcast_logs.status = 'pending'` のままなので、別の 1 本（台本＋音声）が
 * 進行中のときは新しい枠を確保しない（1 本の音声作成中は次のシナリオの台本を
 * 作らない）。判定は `_lib/generation-claim.ts`。枠を明示した要求（管理画面の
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
import { MAX_SCENARIO_DURATION_SEC, parsePlayhead } from '../_lib/playhead';
import { readPlayheadRow } from '../_lib/playhead-store';
import { readActiveGeneration } from '../_lib/generation-claim';
import { SFX_KEYS } from '../_lib/sfx';
import { stockScanWindow, summarizeStock, type StockSummary } from '../_lib/stock';
import { loadStockCandidates, readStockDepth } from '../_lib/stock-store';
import {
  isValidSlot,
  jstDateKey,
  nextSlot,
  seasonOf,
  slotEndMs,
  slotFromMs,
  slotStartMs,
  SLOT_DURATION_MS,
  timeOfDay,
} from '../_lib/time';
import type { BroadcastLogRow, CharacterRow, Env, SlotPlanRow, SponsorRow } from '../_lib/types';

interface NextSlotRequest {
  slot?: string;
  /** デバッグ（収録用）。true なら D1 へ書かず、尺・人数・お題だけ差し替える */
  dryRun?: unknown;
  /** dryRun のときの尺（秒）。60〜1800 に丸める */
  durationSec?: unknown;
  /** dryRun のときの人数（1〜4）。省略時は有効なキャスト全員 */
  members?: unknown;
  /** dryRun のときのお題（本番の slot_plans は読むだけ） */
  theme?: unknown;
  brief?: unknown;
}

/**
 * デバッグの尺の上限（30 分 = 本番の枠と同じ長さ）。
 *
 * 20 分（1200 秒）にしていたのは TTS と転送の時間を抑えるため。30 分まで広げたのは
 * 「30 分枠の目安（`density_target(1800)` = 310〜340 行・プロンプトは 1 行 5.5〜8.5 秒＝
 * 200〜240 行）を耳で確かめる」
 * ためで、本番の枠も 30 分（`SLOT_DURATION_MS`）になったので上限＝本番と同じ。
 */
const DEBUG_MAX_DURATION_SEC = 1800;
/** デバッグの人数の上限（プレイヤーの 2 行 2 列に合わせる） */
const DEBUG_MAX_MEMBERS = 4;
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
  const wallSlot = slotFromMs(Date.now());
  // body.slot を明示されたか（先読みで枠を進めてよいのは「おまかせ」のときだけ）
  const askedSlot = typeof body.slot === 'string' && body.slot.trim() !== '';
  // デバッグ（収録用）の読み出し。本番の生成バッチはこのフラグを付けない
  const dryRun = body.dryRun === true;
  // 完全キュー型: 尺が短い回を続けて消化すると、再生位置（broadcast_playhead）が
  // 壁時計の枠より先へ進む。先読みの窓と「次の枠」は壁時計の枠と再生位置の
  // 遅い方から数える（再生が先へ進んだぶんだけ次の枠を作り続けられるように）。
  let stockBaseSlot = wallSlot;
  if (!askedSlot && !dryRun) {
    const playhead = parsePlayhead(await readPlayheadRow(env));
    if (playhead && playhead.slot > stockBaseSlot) stockBaseSlot = playhead.slot;
  }
  const requested = resolveSlot(body.slot, stockBaseSlot);
  if (!requested) return errorResponse(400, 'invalid_slot');

  // 先読み（ストック）で枠を進めることがあるため再代入できるようにする
  let slot = requested;
  let slotStart = slotStartMs(slot);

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
    //      枠を確保した回は台帳（broadcast_logs）を status='pending' のままにする
    //      （下の確保で status と completed_at を更新し、complete-slot が done/failed に
    //      変える）。進行中の 1 本がある間は新しい枠を確保しない（attempts も消費しない）。
    //      落ちた run の pending は TTL（60 分・workflow の timeout 45 分＋余白）で
    //      無効になる。枠を明示した要求（管理画面の「作成」）とデバッグ（dryRun）は
    //      対象外（作成は人が枠を指定できる・dryRun は台帳を読まない）。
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

    // 0.7) 先読み（ストック）: 枠を明示されていないときだけ、対象を「窓のうち、
    //      まだ用意できていない一番早い枠」へ進める。1 枠先だけを作ると、生成が
    //      枠の頭をまたいだ時点でその枠が「準備中」のまま 30 分止まる。既定 6 件
    //      （＝再生中の枠＋5 枠先。配信キューの上限と同じ数え方）まで作っておけば、
    //      生成が遅れても放送は止まらない。生成の入口は 30 分枠あたり 2 回
    //      （:10/:25/:40/:55）に加え、generate-dispatch.yml が在庫の欠けを見て
    //      1 本ずつ起こす。埋まるまでは 30 分に 2 本以上を積み、満ちれば消費量
    //      （2 枠/時）まで戻る。深さは system_configs.generation_stock_slots（1〜6）。
    //      休止枠と生成済みの枠は飛ばすだけで、attempts も汚さない（読み取りのみ）。
    //      デバッグ（dryRun）は「次の枠」のまま（収録の対象を勝手に動かさない）。
    const stockDepth = await readStockDepth(env);
    if (!askedSlot && !dryRun) {
      // 窓は「いまの枠（再生中の枠）」から depth 枠で、先頭はその枠自身
      // （stockWindow() は fromSlot を含む）。requested（＝次の枠）を渡すと窓が
      // 1 枠ずれ、再生中の枠を 1 件として数えられない（キューが上限より 1 件増える）。
      // 「いまの枠」は壁時計の枠と再生位置（playhead）の遅い方（`stockBaseSlot`）。
      const stock = await stockSummaryForRequest(env, stockBaseSlot, stockDepth);
      if (stock.nextSlotToBuild && stock.nextSlotToBuild !== slot) {
        slot = stock.nextSlotToBuild;
        slotStart = slotStartMs(slot);
      } else if (!stock.nextSlotToBuild && stock.blockedSlots.includes(slot)) {
        // 窓の欠けが「quality_blocked の待ち時間中または試行回数上限」の枠だけのとき。
        // 同じ枠を作り直しても同じ検査で落ちるので、この回は何も作らない
        // （2026-12-14 の 20:00 は 1 時間に 3 回続けて同じ枠で落ちた）。
        // generate.py は retryBlocked を見て数秒で終わる。管理画面の「作成」は
        // 枠を明示する（askedSlot）ので、この待ち時間・上限は効かない。
        return noStoreJson({ ok: true, slot, alreadyGenerated: false, retryBlocked: true });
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

    // 次の枠が案件かどうか（直前の枠を「心穏やかなトーン」で締めるために使う）
    const followingSlot = nextSlot(slot);
    const nextSponsor = await env.DB.prepare(
      'SELECT target_slot FROM sponsor_schedules WHERE target_slot = ? AND is_active = 1'
    )
      .bind(followingSlot)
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
    const selection: CastSelection = sponsor
      ? { cast: [], reusedIds: [] }
      : dryRun
        ? { cast: debugCast(pool, body.members), reusedIds: [] }
        : selectCast(pool, pickCastSize(Math.random, allowSolo), parseIdList(previous?.cast_ids));

    const tts = parseTts(configMap.get('tts_settings'));
    const isSponsor = Boolean(sponsor);
    // 尺は応答と metaContract の両方が使う（30 分のデバッグ枠で se の個数を半分へ揃える）
    const durationSec = dryRun ? debugDurationSec(body.durationSec) : SLOT_DURATION_MS / 1000;

    return noStoreJson({
      ok: true,
      slot,
      nextSlot: followingSlot,
      slotStartMs: slotStart,
      slotStartUnix: Math.floor(slotStart / 1000),
      slotEndUnix: Math.floor(slotEndMs(slot) / 1000),
      durationSec,
      /*
       * 完全キュー型（本番）: 尺は**シナリオ次第**（30 分に固定しない）。
       * 生成側（scripts/generate.py）はこの印を見て、秒数・タイムコードを書かせず
       * 行数だけを下限に 1 回で書き切る。尺は台本の量と TTS の実測で決まり、
       * そのまま配信の尺（duration_sec）になる。
       * 内容は従来どおり `slot` / `timeOfDay` / `season` で枠の時刻に合わせる。
       * デバッグ（dryRun）は従来どおり固定尺（30 分）。
       */
      durationMode: dryRun ? 'fixed' : 'scenario',
      // 完全キュー型の下限行数（本番のみ。時間帯で変える）
      minLines: dryRun ? null : scenarioMinLines(slot),
      // 尺の安全上限（秒）。シナリオが長くなっても TTS と R2 を守る
      maxDurationSec: MAX_SCENARIO_DURATION_SEC,
      timeOfDay: timeOfDay(slot),
      // 季節感（月・行事）。生成側はプロンプトの {season_label} / {month}
      // （互換で {season} / {season_note}）へ差し込む（docs/SPEC.md §3.4）。
      season: seasonOf(slot),
      nextIsSponsor: Boolean(nextSponsor),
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

/** dryRun の尺（秒）。60〜1800 に丸める（指定が無ければ 15 分） */
function debugDurationSec(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 900;
  return Math.min(DEBUG_MAX_DURATION_SEC, Math.max(60, Math.round(num)));
}

/**
 * dryRun のキャスト。人数の指定があれば先頭から N 人（抽選しない＝同じ入力で
 * 同じ台本）、無ければ有効なキャスト全員を返す（誰を話させるかは台本側が決める）。
 */
function debugCast(pool: CharacterRow[], members: unknown): CharacterRow[] {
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

/** body の slot を検証。未指定なら「いまの枠（baseSlot）の次の枠」を返す */
function resolveSlot(value: unknown, baseSlot: string): string | null {
  if (value === undefined || value === null || value === '') {
    return nextSlot(baseSlot);
  }
  return isValidSlot(value) ? value : null;
}

/**
 * 完全キュー型（本番）の下限行数。
 *
 * 尺はシナリオ次第（行数と TTS の実測で決まり、30 分に固定しない）。
 * 下限だけは「薄い台本を配信しない」ために置く。深夜（quiet と同じ
 * 21:00〜04:59）は 1 行の間が長いので少なめにする。
 */
const SCENARIO_MIN_LINES = 200;
const SCENARIO_MIN_LINES_NIGHT = 160;

function scenarioMinLines(slot: string): number {
  return timeOfDay(slot) === 'night' ? SCENARIO_MIN_LINES_NIGHT : SCENARIO_MIN_LINES;
}

/**
 * 窓（`fromSlot`＝再生中の枠を含む depth 枠）のうち、生成が要る一番早い枠を返す。
 *
 * 深さ（`generation_stock_slots`。未設定は既定 6）は呼び出し側が
 * `_lib/stock-store.ts` の `readStockDepth` で読んで渡す。
 *
 * `fromSlot` は「いまの枠（再生中の枠）」を渡す（壁時計の枠と再生位置の遅い方）。
 * 窓は `fromSlot` を含む（`stockWindow` と同じ数え方＝配信キューの上限: 再生中＋
 * 再生できる回で depth 件）。再生中の枠が未生成なら、それが `nextSlotToBuild` になる
 * （まず再生中の枠を作る）。次の枠を渡すと窓が 1 枠ずれ、再生中の枠を数えられない。
 *
 * 返すのは集計そのもの（`nextSlotToBuild` と `blockedSlots`）。作る枠が無ければ
 * `nextSlotToBuild` は null で、そのとき呼び出し側は「次の枠」のまま進むので、
 * 生成バッチは alreadyGenerated で数秒で終わる（＝余計な生成をしない）。
 * `retryBlocked`（quality_blocked の待ち時間中または試行回数上限）の枠は窓の数に
 * 入れずに飛ばし、その先の枠で depth 枠ぶんを数える（窓を読み切っても埋められる枠が
 * 無いときだけ null）。読み取りに失敗したときも null（従来どおり 1 枠先で進める）。
 */
async function stockSummaryForRequest(
  env: Env,
  fromSlot: string,
  depth: number
): Promise<StockSummary> {
  const empty: StockSummary = { readyCount: 0, missingSlots: [], blockedSlots: [], nextSlotToBuild: null };
  const window = stockScanWindow(fromSlot, depth);
  if (!window.length) return empty;
  const candidates = await loadStockCandidates(env, window);
  if (!candidates) return empty;
  return summarizeStock(candidates, depth);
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
 * 本番（30 分）は 12〜20 個（1 時間あたり 20〜36 個の割合）。短い枠は**尺に比例**させる。
 * 20 分のデバッグ枠に「1 時間あたり 20〜36 個」を渡すと 1 時間換算で 40〜72 個になり、
 * 音が詰まって会話が聞き取りにくくなる（`validate_meta.py` は 1 時間あたり 20〜60 個で警告する）。
 * 上限は base_prompt と同じ数字（20 分 14・30 分 20・1 時間 36）に揃える。
 */
function seCountNote(durationSec: number): string {
  const base =
    '会話の合間（行間の短い無音）に置き、同じ効果音を短時間に連続で置かない。' +
    'セリフで音を話題にしたら、その直前か同時に鳴らす。';
  const full = SLOT_DURATION_MS / 1000;
  if (Math.round(Number(durationSec)) === full) {
    return `se は 30 分（${full} 秒）あたり 12〜20 個（1 時間あたり 20〜36 個の割合）。${base}`;
  }
  const span = Math.max(60, Math.round(Number(durationSec) || full));
  const scale = span / full;
  const low = Math.max(3, Math.round(12 * scale));
  const high = Math.max(low + 2, Math.round(20 * scale));
  return `se は ${span} 秒の枠で ${low}〜${high} 個（1 時間あたり 20〜36 個の割合）。${base}`;
}

/** 生成スクリプトとフロントの共通契約（meta/{slot}.json） */
function buildMetaContract(
  slot: string,
  cast: CharacterRow[],
  metaKey = `meta/${slot}.json`,
  plan: SlotPlanRow | null = null,
  durationSec = SLOT_DURATION_MS / 1000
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
    'sound は soundKeys のいずれか。未定義キーは無音スキップで字幕だけ出る。coffee_brew は「ミル → エスプレッソ」の合成キー（マスターが淹れている背景）。',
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
    soundKeys: [...SFX_KEYS],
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
