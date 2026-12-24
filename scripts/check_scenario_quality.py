#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""読み辞書・季節語・sceneNote 類似度のセルフテスト（CI 用）。

    python scripts/check_scenario_quality.py
"""

from __future__ import annotations

import sys

from scenario_quality import (
    AMBIENCE_SFX,
    DEFAULT_READINGS,
    LAST_LINE_MIN_TAIL_SEC,
    LINE_GAP_WARN_SEC,
    MEAL_MIN_GAP_SEC,
    NEAR_DUPLICATE_RATIO,
    QUIET_END_HOUR,
    QUIET_START_HOUR,
    REAL_BRAND_NAMES,
    REAL_BRAND_REPLACEMENTS,
    SAME_SPEAKER_RUN_BLOCK_LINES,
    apply_readings,
    align_scene_note_cast,
    align_scene_note_premises,
    autofix_lines,
    autofix_text,
    bgm_topic_findings,
    brand_name_findings,
    contact_findings,
    cycle_findings,
    door_pair_findings,
    ensure_group_swap_cues,
    ensure_switch_pauses,
    exit_departure_findings,
    exit_door_findings,
    exit_linger_findings,
    exit_resume_findings,
    exit_tail_trailing_findings,
    farewell_cluster_findings,
    farewell_greeting_findings,
    farewell_loop_findings,
    farewell_resume_findings,
    farewell_tail_term,
    farewell_term,
    first_appearance_cue_findings,
    fix_ascii_period_text,
    fix_wording_text,
    group_blocks,
    group_segment_findings,
    group_swap_findings,
    is_pause_text,
    katakana_only_readings,
    last_line_allowed_ratio,
    last_line_ratio_findings,
    long_gap_findings,
    long_sentence_findings,
    meal_pacing_findings,
    merge_readings,
    missing_sfx_label_findings,
    monologue_findings,
    motif_repeat_findings,
    most_similar_scene_note,
    is_narration_style_text,
    narration_findings,
    narration_style_findings,
    natural_sfx_label,
    near_duplicate_findings,
    normalize_scene_profile,
    off_topic_errand_findings,
    outdoor_scene_findings,
    parse_readings,
    pause_silence_sec,
    premises_findings,
    promise_conflict_findings,
    proofread_issues,
    repeated_line_findings,
    repeated_scene_phrases,
    rough_tone_term,
    same_speaker_near_duplicate_findings,
    same_speaker_run_findings,
    sanitize_brand_text,
    scene_ambience,
    scene_brew_per_hour,
    scene_coverage_min,
    scene_note_cast_count,
    scene_note_similarity,
    scene_pace_interval,
    scene_pace_line_sec,
    scene_pace_mean,
    scene_profile,
    scene_sfx_per_hour,
    scene_thin_floor_ratio,
    season_mismatch_findings,
    season_term_count,
    self_answer_findings,
    sentence_count,
    sfx_cue,
    sfx_fit_finding,
    sfx_label_findings,
    solo_address_findings,
    speaker_not_in_present_findings,
    starts_with_pause_lead,
    stray_door_bell_findings,
    switch_pause_findings,
    switch_term_in_head,
    tail_pause_findings,
    text_anomaly_findings,
    text_anomaly_terms,
    tokugaki_findings,
    tone_findings,
    tone_polite_ratio,
    topic_concentration,
    topic_pingpong_findings,
    topic_scatter_findings,
    topic_slot_findings,
    topic_switch_findings,
    trim_tail_pauses,
)
from validate_meta import sfx_per_hour_warning

failed = 0


def check(label: str, actual: object, expected: object) -> None:
    global failed
    if actual == expected:
        print(f"[OK] {label} = {actual}")
        return
    failed += 1
    print(f"[NG] {label}: actual={actual!r} expected={expected!r}")


# 1. 店の語は TTS 入力だけ置き換わる
check(
    "readings coffee",
    apply_readings("珈琲を焙煎して淹れる", DEFAULT_READINGS),
    "コーヒーをバイセンしてイレル",
)

# 2. 長い語から一致する（珈琲店 > 珈琲）
check(
    "readings longest match",
    apply_readings("珈琲店の看板", DEFAULT_READINGS),
    "コーヒーテンの看板",
)

# 2b. 「行」の活用形（VOICEVOX が「行」を「くだり」と読む誤読の修正）
check(
    "readings 行こっか",
    apply_readings("そろそろ行こっか", DEFAULT_READINGS),
    "そろそろイコッカ",
)
check(
    "readings 行こう",
    apply_readings("じゃあ、行こうか", DEFAULT_READINGS),
    "じゃあ、イコウカ",
)
check(
    "readings 行こ（単独）",
    apply_readings("もう行こ", DEFAULT_READINGS),
    "もうイコ",
)
# 「銀行」「流行」など、他の読みの「行」を巻き込まない
check(
    "readings 行（他の語）",
    apply_readings("銀行に寄ってから流行の店へ", DEFAULT_READINGS),
    "銀行に寄ってから流行の店へ",
)

# 2c. 辞書の全語が「その語だけ」で必ず置換される（`readings:fix` が足した語の回帰）。
#     1 語ずつ check するとログが埋まるので、外れた語だけをまとめて出す。
check(
    "readings dict self-apply",
    {
        word: apply_readings(word, DEFAULT_READINGS)
        for word in DEFAULT_READINGS
        if apply_readings(word, DEFAULT_READINGS) != DEFAULT_READINGS[word]
    },
    {},
)

# 2b-2. 2026-12-09 の試聴（12-09T06:00 の枠）で確認した誤読
#   行こう→エコオ／動き始める→オゴキハジメル／持ち心地→モチココチ／
#   持ち手→モチシュ／飲み頃→ノミコロ。
check(
    "readings 行こう（文末）",
    apply_readings("そうだった。気をつけて行こう。", DEFAULT_READINGS),
    "そうだった。気をつけてイコオ。",
)
check(
    "readings 動き始める",
    apply_readings("そろそろ、街も動き始める時間でしょうか。", DEFAULT_READINGS),
    "そろそろ、街もウゴキハジメル時間でしょうか。",
)
check(
    "readings 持ち心地",
    apply_readings("そう。持ち心地って意外と重要だよね。", DEFAULT_READINGS),
    "そう。モチゴコチって意外と重要だよね。",
)
check(
    "readings 持ち手",
    apply_readings("結局持ち手だけ見て忘れてしまった", DEFAULT_READINGS),
    "結局モチテだけ見て忘れてしまった",
)
check(
    "readings 飲み頃",
    apply_readings("……コーヒー、そろそろ飲み頃じゃないですか。", DEFAULT_READINGS),
    "……コーヒー、そろそろノミゴロじゃないですか。",
)
# 1 文字の「動き」「手」「頃」は登録しない（正しく読める語を壊さない）
check(
    "readings 動き（他の語）",
    apply_readings("体の動きが鈍い", DEFAULT_READINGS),
    "体の動きが鈍い",
)
check(
    "readings 手（他の語）",
    apply_readings("持ち帰りでお願いします", DEFAULT_READINGS),
    "持ち帰りでお願いします",
)
check(
    "readings 頃（他の語）",
    apply_readings("頃合いを見て頼むよ", DEFAULT_READINGS),
    "頃合いを見て頼むよ",
)

# 2c. 2026-12-07 の試聴で確認した誤読（得→エ／歩き出そう→アルキデソウ／空いて→アイテ）
check(
    "readings 得した",
    apply_readings("得した気分", DEFAULT_READINGS),
    "トクシタ気分",
)
check(
    "readings 歩き出そう",
    apply_readings("歩き出そうか", DEFAULT_READINGS),
    "アルキダソうか",
)
check(
    "readings 空いて（席）",
    apply_readings("空いてますか", DEFAULT_READINGS),
    "スイテますか",
)
# 「得る（エル）」「開いて（アイテ）」は巻き込まない（漢字・送り仮名が違う）
check(
    "readings 得る／開いて（他の語）",
    apply_readings("得るものがある。窓が開いていた", DEFAULT_READINGS),
    "得るものがある。窓が開いていた",
)

# 2d. 2026-12-07 の継続観察で確認した誤読（気取り→ケドリ／はは、→ワワ）
check(
    "readings 気取りすぎ",
    apply_readings("気取りすぎましたかー", DEFAULT_READINGS),
    "キドリスギましたかー",
)
check(
    "readings 気取って（活用形）",
    apply_readings("気取って見える", DEFAULT_READINGS),
    "キドッテ見える",
)
check(
    "readings はは、（笑い）",
    apply_readings("はは、そうですね。", DEFAULT_READINGS),
    "ハハ、そうですね。",
)
check(
    "readings あはは（笑い）",
    apply_readings("あはは、すっきりした。", DEFAULT_READINGS),
    "アハハ、すっきりした。",
)
# 助詞の「は」＋語頭の「は」は巻き込まない（母は話す／空気取り入れ）
check(
    "readings 母は話す（助詞の は）",
    apply_readings("母は話していた", DEFAULT_READINGS),
    "母は話していた",
)
check(
    "readings 空気取り入れ（気取 を含む語）",
    apply_readings("空気取り入れ口の話", DEFAULT_READINGS),
    "空気取り入れ口の話",
)

# 2b. 2026-12-08 の聞き取りで見つかった誤読
# 「隣の方」は トナリノホウ、「お腹」は オハラ、「秋の分」は アキノワカ、
# 「歩こっか」は フコッカ、「入ろっか」は ニュウロッカ と読まれていた。
check(
    "readings 隣の方",
    apply_readings("隣の方が席を立った。", DEFAULT_READINGS),
    "トナリノカタが席を立った。",
)
# 「方」を方向の意味で使う「この方向」は巻き込まない（安全側に倒す）
check(
    "readings この方向（方向の 方）",
    apply_readings("この方向で合ってる？", DEFAULT_READINGS),
    "この方向で合ってる？",
)
check(
    "readings お腹",
    apply_readings("お腹すいたね。", DEFAULT_READINGS),
    "オナカすいたね。",
)
check(
    "readings 秋の分",
    apply_readings("秋の分の豆、まだある？", DEFAULT_READINGS),
    "アキノブンの豆、まだある？",
)
check(
    "readings 歩こっか",
    apply_readings("そろそろ歩こっか。", DEFAULT_READINGS),
    "そろそろアルコッカ。",
)
check(
    "readings 入ろっか",
    apply_readings("あの店、入ろっか。", DEFAULT_READINGS),
    "あの店、ハイロッカ。",
)
# 「歩こう」「入ろう」は正しく読めるので固定しない（濁点・促音を巻き込まない）
check(
    "readings 歩こう（固定しない）",
    apply_readings("駅まで歩こう", DEFAULT_READINGS),
    "駅まで歩こう",
)

# 2c. 2026-12-07 の試聴で見つかった誤読（空→ソラ／楽みたい→タノシみたい）
check(
    "readings カップも空",
    apply_readings("そろそろカップも空になりそうかな。", DEFAULT_READINGS),
    "そろそろカップモカラになりそうかな。",
)
check(
    "readings 空っぽ",
    apply_readings("カップ、空っぽだよ。", DEFAULT_READINGS),
    "カップ、カラッポだよ。",
)
# 「空（そら）に浮かぶ」は巻き込まない（固定するのは「空にな」と器が空く形だけ）
check(
    "readings 空に浮かぶ（そら）",
    apply_readings("空に浮かぶ雲を見た", DEFAULT_READINGS),
    "空に浮かぶ雲を見た",
)
check(
    "readings 楽みたい",
    apply_readings("一番楽みたいだね。", DEFAULT_READINGS),
    "イチバンラクミタイだね。",
)
# 「楽しい」「楽しそう」は巻き込まない（語幹だけの形のみ固定する）
check(
    "readings 楽しい（他の語）",
    apply_readings("イチバン楽しいみたい。楽しそうだね", DEFAULT_READINGS),
    "イチバン楽しいみたい。楽しそうだね",
)

# 2d. 2026-12-08 の第 2 回試聴で見つかった誤読
# 「宝物」は ホウモツ、「お家」は オイエ、「オレンジ色」は オレンジショク、
# 「盛り上がる」は ジョウリアガル、「お腹空いちゃった」は オハラアイチャッタ。
check(
    "readings 宝物",
    apply_readings("宝物みたいな話だね。", DEFAULT_READINGS),
    "タカラモノみたいな話だね。",
)
check(
    "readings お家",
    apply_readings("お家に帰ったら寝るだけ。", DEFAULT_READINGS),
    "オウチに帰ったら寝るだけ。",
)
check(
    "readings オレンジ色",
    apply_readings("オレンジ色の夕焼けだった。", DEFAULT_READINGS),
    "オレンジイロの夕焼けだった。",
)
check(
    "readings 盛り上がる",
    apply_readings("昨日の話、盛り上がったね。", DEFAULT_READINGS),
    "昨日の話、モリアガッたね。",
)
check(
    "readings お腹空いちゃった",
    apply_readings("なんか、お腹空いちゃった。", DEFAULT_READINGS),
    "なんか、オナカスイチャッタ。",
)
# 「空いちゃった」は席が空く意味（アいちゃった）が正しいので単独では置換しない
check(
    "readings 席が空いちゃった（空く）",
    apply_readings("席が空いちゃったね。", DEFAULT_READINGS),
    "席が空いちゃったね。",
)
# 「ごちそうさました」は縮約形（ごちそうさまでした）。読みが揺れるので形ごと固定する。
check(
    "readings ごちそうさました",
    apply_readings("ごちそうさました、美味しかったね。", DEFAULT_READINGS),
    "ゴチソウサマシタ、美味しかったね。",
)

# 2-2. 誤読の再発防止（2026-12-08 の第 3 回試聴で確認した語）
# 語頭の「イ／ウ」が「エ／オ」に寄る・促音と濁音が落ちる・漢語読みに引っ張られる、
# の 3 種類。1 文字の漢字は置かず、送り仮名・複合語まで含めた形で固定する。
check(
    "readings 一緒",
    apply_readings("その場の空気まで一緒に移ってる気がしちゃうから", DEFAULT_READINGS),
    "その場の空気までイッショに移ってる気がしちゃうから",
)
check(
    "readings 一番",
    apply_readings("それが一番困るよね", DEFAULT_READINGS),
    "それがイチバン困るよね",
)
check(
    "readings 一瞬",
    apply_readings("入口で一瞬ぼうっとしてたみたい", DEFAULT_READINGS),
    "入口でイッシュンぼうっとしてたみたい",
)
check(
    "readings 一気",
    apply_readings("パンパンになるまで一気に詰めてます", DEFAULT_READINGS),
    "パンパンになるまでイッキに詰めてます",
)
check(
    "readings 受け取っ",
    apply_readings("じゃあ、その温かいの受け取ったら少しゆっくり飲みましょうか", DEFAULT_READINGS),
    "じゃあ、その温かいのウケトッたら少しゆっくり飲みましょうか",
)
check(
    "readings 嬉し",
    apply_readings("そうぞうしただけでちょっと嬉しくなってきた", DEFAULT_READINGS),
    "そうぞうしただけでちょっとウレシくなってきた",
)
check(
    "readings 夜中",
    apply_readings("夜中ってこんなに音が響くんだね", DEFAULT_READINGS),
    "ヨナカってこんなに音が響くんだね",
)
check(
    "readings 夜風",
    apply_readings("夜風が少し強くなってきたみたい", DEFAULT_READINGS),
    "ヨカゼが少し強くなってきたみたい",
)
check(
    "readings 打ち合わせ",
    apply_readings("来週の打ち合わせの場所、いつもの会議室だっけ", DEFAULT_READINGS),
    "来週のウチアワセの場所、いつもの会議室だっけ",
)
check(
    "readings いざという時",
    apply_readings("ほんと、それ、いざという時に取れなくなるのが一番困る", DEFAULT_READINGS),
    "ほんと、それ、イザトイウトキに取れなくなるのがイチバン困る",
)
check(
    "readings 埋める",
    apply_readings("空白を埋める作業が目的になってない", DEFAULT_READINGS),
    "空白をウメル作業が目的になってない",
)
check(
    "readings 椅子",
    apply_readings("ねえ、椅子の高さってちょうどいい感じですか", DEFAULT_READINGS),
    "ねえ、イスの高さってちょうどいい感じですか",
)
check(
    "readings 何色",
    apply_readings("学生のころは色ペンを何色も持ってましたよ", DEFAULT_READINGS),
    "学生のころは色ペンをナニイロも持ってましたよ",
)
check(
    "readings 上着",
    apply_readings("あそこの上着、そこに落ちてるよ", DEFAULT_READINGS),
    "あそこのウワギ、そこに落ちてるよ",
)
check(
    "readings 動かし",
    apply_readings("いや、なんとなくペンをも動かしてただけで", DEFAULT_READINGS),
    "いや、なんとなくペンをもウゴカシてただけで",
)
check(
    "readings 小人",
    apply_readings("小人でも住んでるのかもね", DEFAULT_READINGS),
    "コビトでも住んでるのかもね",
)
check(
    "readings 意味",
    apply_readings("結局よふかししちゃって意味がない日もあります", DEFAULT_READINGS),
    "結局よふかししちゃってイミがない日もあります",
)
check(
    "readings 意地",
    apply_readings("デザインが気に入ってて意地で駅歩いたりしてました", DEFAULT_READINGS),
    "デザインが気に入っててイジで駅歩いたりしてました",
)
check(
    "readings 意識",
    apply_readings("不思議なもので、意識しはじめると何度もほどける", DEFAULT_READINGS),
    "不思議なもので、イシキしはじめると何度もほどける",
)
check(
    "readings 羨まし",
    apply_readings("あんなに集中できるの、ちょっと羨ましいな", DEFAULT_READINGS),
    "あんなに集中できるの、ちょっとウラヤマシいな",
)
check(
    "readings 最近",
    apply_readings("そういえば最近道で猫を見かけたの", DEFAULT_READINGS),
    "そういえばサイキン道で猫を見かけたの",
)
check(
    "readings 街中",
    apply_readings("街中のイルミネーションが見えてるんだけど", DEFAULT_READINGS),
    "マチジュウのイルミネーションが見えてるんだけど",
)
check(
    "readings 時間帯",
    apply_readings("夜のこの時間帯って車のライトがやけに眩しく見えたりしない", DEFAULT_READINGS),
    "夜のこのジカンタイって車のライトがやけに眩しく見えたりしない",
)
check(
    "readings 入店",
    apply_readings("入店したときね、あの瞬間少しだけ目が覚める感じがする", DEFAULT_READINGS),
    "ニュウテンしたときね、あの瞬間少しだけ目が覚める感じがする",
)
check(
    "readings 日暮らし",
    apply_readings("私はその日暮らしだから損得されるようなものじゃないなあ", DEFAULT_READINGS),
    "私はそのヒグラシだから損得されるようなものじゃないなあ",
)
check(
    "readings 朝型",
    apply_readings("朝型になったんだ", DEFAULT_READINGS),
    "アサガタになったんだ",
)
check(
    "readings 調べ物",
    apply_readings("調べ物とかつい、つい", DEFAULT_READINGS),
    "シラベモノとかつい、つい",
)
check(
    "readings 埋まり",
    apply_readings("そういえば来週の予定でもう埋まりました", DEFAULT_READINGS),
    "そういえば来週の予定でもうウマリました",
)
check(
    "readings 埋まら",
    apply_readings("まだ何も、とりあえず机が埋まらなくて", DEFAULT_READINGS),
    "まだ何も、とりあえず机がウマラなくて",
)
check(
    "readings 目覚まし時計",
    apply_readings("私はやっぱり目覚まし時計の音で十分かなあ", DEFAULT_READINGS),
    "私はやっぱりメザマシドケエの音で十分かなあ",
)
# 「十分」は時間（ジュップン）と衝突するので、意味が分かる形だけを固定する
check(
    "readings 十分（足りている）",
    apply_readings("それだけで十分の良い一日になりそうです", DEFAULT_READINGS),
    "それだけでジュウブンノ良い一日になりそうです",
)
check(
    "readings 十分（10 分）は壊さない",
    apply_readings("十分待ってからイレてください", DEFAULT_READINGS),
    "十分待ってからイレてください",
)
# 「意」「一」の 1 文字は置かない（意見・一般を巻き込まない）
check(
    "readings 意見は壊さない",
    apply_readings("意見が分かれるところだね", DEFAULT_READINGS),
    "意見が分かれるところだね",
)
check(
    "readings 一般は壊さない",
    apply_readings("一般のご家庭でも買えますよ", DEFAULT_READINGS),
    "一般のご家庭でも買えますよ",
)

# 2d. 2026-12-08 の第 4 回試聴（12-07T01:00 の枠）で確認した誤読
check(
    "readings 大掃除",
    apply_readings("明日は大掃除の日だからね", DEFAULT_READINGS),
    "明日はオオソオジの日だからね",
)
check(
    "readings 包める",
    apply_readings("うまく包めるかが問題だね", DEFAULT_READINGS),
    "うまくツツメルかが問題だね",
)
check(
    "readings 包め（他の語）は壊さない",
    apply_readings("包帯を巻いてもらった", DEFAULT_READINGS),
    "包帯を巻いてもらった",
)
check(
    "readings 植え込み",
    apply_readings("角の植え込みで見かけたんだ", DEFAULT_READINGS),
    "角のウエコミで見かけたんだ",
)
check(
    "readings 植え（他の語）は壊さない",
    apply_readings("植木鉢を植え替えた", DEFAULT_READINGS),
    "植木鉢を植え替えた",
)
check(
    "readings 精一杯",
    apply_readings("今は精一杯生きてるだけ", DEFAULT_READINGS),
    "今はセエイッパイ生きてるだけ",
)
check(
    "readings 精いっぱい（ひらがな）",
    apply_readings("精いっぱいやるしかない", DEFAULT_READINGS),
    "セエイッパイやるしかない",
)
check(
    "readings 精（他の語）は壊さない",
    apply_readings("精米したてのお米", DEFAULT_READINGS),
    "精米したてのお米",
)
check(
    "readings 呼んでこよう",
    apply_readings("店員さん呼んでこようか", DEFAULT_READINGS),
    "店員さんヨンデコヨウか",
)
# 2e. 2026-12-08 の第 5 回試聴で確認した誤読（そういう風→ソウイウカゼ／何する→ナンスル）
check(
    "readings そういう風",
    apply_readings("そういう風に座ると落ち着く", DEFAULT_READINGS),
    "ソウイウフウに座ると落ち着く",
)
check(
    "readings 風（他の語）は壊さない",
    apply_readings("風が強い日の風邪はつらい", DEFAULT_READINGS),
    "風が強い日の風邪はつらい",
)
check(
    "readings 何する",
    apply_readings("何する？何してるの？", DEFAULT_READINGS),
    "ナニスル？ナニシテルの？",
)
check(
    "readings 何色はナニイロのまま",
    apply_readings("何色がいい？", DEFAULT_READINGS),
    "ナニイロがいい？",
)

# 3. 置換の連鎖をしない（A→B, B→C で A が C にならない）
check(
    "readings no cascade",
    apply_readings("AとB", {"A": "B", "B": "C"}),
    "BとC",
)

# 4. D1 上書きはカタカナ以外・1 文字キーを捨てる（誤爆防止）
parsed = parse_readings('{"淹れる":"いれる","珈琲":"コーヒー","あ":"ア","数字":"123"}')
check("parse readings", parsed, {"淹れる": "イレル", "珈琲": "コーヒー"})

# 5. 既定＋上書きの優先順位
merged = merge_readings({"淹れる": "イレ"})
check("merge readings override", merged.get("淹れる"), "イレ")

# 6. 季節語の密度
check("season count", season_term_count("冬の朝は寒い。マフラーを巻いた。"), 3)

# 7. sceneNote の類似度（同文は 1、無関係は低い）
same = "冬の朝の静かなカフェで、温かい飲み物を片手に話しています"
check("similarity identical", round(scene_note_similarity(same, same), 3), 1.0)
other = "駅のホームで、傘を忘れた帰り道の話をしています"
if scene_note_similarity(same, other) >= 0.62:
    failed += 1
    print("[NG] similarity unrelated too high")
else:
    print(f"[OK] similarity unrelated low = {scene_note_similarity(same, other):.3f}")

best, _ = most_similar_scene_note(
    "冬の朝の静かなカフェで、温かい飲み物を片手に話しています",
    [other, same],
)
check("most similar", round(best, 3), 1.0)

# 8. 定番の言い回しを検出する
check(
    "repeated scene phrases",
    repeated_scene_phrases(same),
    ["静かなカフェ", "温かい飲み物", "冬の朝"],
)

# 8f. 同じ話題の引き延ばし（内容語の偏り）
same_topic = [{"t": index * 60.0, "text": "アルバムの話をしています。"} for index in range(9)]
check("topic 同じ語の偏りを拾う", [item["word"] for item in topic_concentration(same_topic)], ["アルバム"])
check(
    "topic ばらけた話題は拾わない",
    topic_concentration(
        [
            {"t": 0.0, "text": "アルバムを見ています。"},
            {"t": 60.0, "text": "スープが温かいです。"},
            {"t": 120.0, "text": "鞄の底にレシート。"},
        ]
    ),
    [],
)
# 15 分窓に散らばった「1 時間ずっと同じ話」も枠全体で拾う（20/40 行）
spread = [
    {"t": index * 80.0, "text": "アルバムの写真を見ています。" if index % 2 == 0 else "そうですね。"}
    for index in range(40)
]
check(
    "topic 枠全体の繰り返しを拾う",
    sorted(item["word"] for item in topic_slot_findings(spread)),
    ["アルバム", "写真"],
)
long_slot = [
    {"t": index * 45.0, "text": "アルバムの話です。" if index < 6 else "そうですね、なんとなく。"}
    for index in range(80)
]
check("topic 長い枠の少数は拾わない", topic_slot_findings(long_slot), [])
# A→B→A の話題ピンポン（2 行前の話題へ戻り、1 行前とは別の話題）。
pingpong_lines = [
    {"t": 0.0, "text": "水彩の話をしよう。"},
    {"t": 10.0, "text": "掃除の話はどう。"},
    {"t": 20.0, "text": "水彩の筆がね。"},
    {"t": 30.0, "text": "掃除の道具は。"},
    {"t": 40.0, "text": "水彩の紙が。"},
    {"t": 50.0, "text": "掃除の雑巾は。"},
]
check(
    "topic_pingpong A→B→A を拾う",
    [(item["t"], item["lines"]) for item in topic_pingpong_findings(pingpong_lines)],
    [(0.0, 4)],
)
check(
    "topic_pingpong 同じ話題の深掘りは拾わない",
    topic_pingpong_findings(
        [
            {"t": 0.0, "text": "水彩の話をしよう。"},
            {"t": 10.0, "text": "水彩の筆がね。"},
            {"t": 20.0, "text": "水彩の紙が。"},
            {"t": 30.0, "text": "水彩の色は。"},
            {"t": 40.0, "text": "水彩の乾きは。"},
        ]
    ),
    [],
)
# 語彙が一致しない型（毎行、隣と別の話題）。実測 06:30 の 20 行を縮めた形。
scatter_lines = [
    {"t": float(index * 10), "text": f"{word}の話をしています。"}
    for index, word in enumerate(
        ["水彩", "掃除", "料理", "旅行", "写真", "音楽", "読書", "映画", "庭仕事"]
    )
]
check(
    "topic_scatter 隣とつながらない 8 行を拾う",
    [(item["t"], item["lines"]) for item in topic_scatter_findings(scatter_lines)],
    [(0.0, 8)],
)
check(
    "topic_scatter 話題がつながる並びは拾わない",
    topic_scatter_findings(
        [
            {"t": float(index * 10), "text": f"水彩の{word}の話。"}
            for index, word in enumerate(
                ["筆", "紙", "色", "乾き", "道具", "作品", "教室", "仲間", "予定"]
            )
        ]
    ),
    [],
)


check("sfx 手書きは pen_write", sfx_cue("ノートに書き込む音"), ("ノートに書", ("pen_write",)))
check("sfx スマホは phone_tap", sfx_cue("スマートフォンを操作する音"), ("スマートフォン", ("phone_tap",)))
fit = sfx_fit_finding("typing", "ノートに書き込む音")
check("sfx 手書きの typing は pen_write へ", (fit or {}).get("verdict"), "replace")
check("sfx 手書きの差し替え先は pen_write", (fit or {}).get("expected"), ("pen_write",))
check("sfx 合っている音は None", sfx_fit_finding("typing", "キーボードを叩く音"), None)
check("sfx ペンで書く音はそのまま", sfx_fit_finding("pen_write", "ペンで書く音"), None)
check(
    "sfx ペンを置くは pen_click",
    (sfx_fit_finding("put_item", "ペンを置く音") or {}).get("verdict"),
    "replace",
)
check(
    "sfx ペンを置くの差し替え先は pen_click",
    (sfx_fit_finding("put_item", "ペンを置く音") or {}).get("expected"),
    ("pen_click",),
)
check(
    "sfx レジは register_open",
    (sfx_fit_finding("put_item", "レジを開ける音") or {}).get("expected"),
    ("register_open",),
)
# ドアのノックをペンのクリックと取り違えない
check("sfx ドアのノックは巻き込まない", sfx_fit_finding("door_open", "ドアをノックする音"), None)
check("sfx 手がかり語: レジ", sfx_cue("レジを開ける音"), ("レジ", ("register_open",)))
check("sfx 手がかり語: ペンを置く", sfx_cue("ペンを置く音"), ("ペンを置", ("pen_click",)))
check("sfx 手がかり語: サイン", sfx_cue("サインをする音"), ("サインを", ("pen_write",)))
check("sfx 手がかり語: デザインは拾わない", sfx_cue("デザインの話し声"), ("", ()))
check(
    "sfx 布は cloth",
    (sfx_fit_finding("cloth_rustle", "衣擦れの音") is None),
    True,
)
# label が無いときは、前後のセリフの手がかり（取り違えが起きた動作だけ）を見る
check(
    "sfx label 無しでもスマホは phone_tap",
    (sfx_fit_finding("typing", "", "スマホを操作しています") or {}).get("verdict"),
    "replace",
)
check(
    "sfx 別の動作の音は巻き込まない",
    sfx_fit_finding("typing", "", "コートを膝に掛けました"),
    None,
)
# スマホを「置く」は put_item（2026-12 に音源を追加）。「伏せる・しまう」は音を置かない
check(
    "sfx スマホを置くは put_item",
    (sfx_fit_finding("cup_put_table", "スマートフォンをテーブルに置く音") or {}).get("verdict"),
    "replace",
)
check(
    "sfx スマホを置くの差し替え先は put_item",
    (sfx_fit_finding("cup_put_table", "スマートフォンをテーブルに置く音") or {}).get("expected"),
    ("put_item",),
)
check(
    "sfx スマホを伏せるは無音",
    (sfx_fit_finding("typing", "スマホを伏せる音") or {}).get("verdict"),
    "drop",
)
# 2026-12 追加の手元の動作（鞄・ファスナー・紙・スプーン）
check(
    "sfx 鞄を開けるは bag_open",
    (sfx_fit_finding("cloth_rustle", "鞄を開ける音") or {}).get("expected"),
    ("bag_open",),
)
check(
    "sfx ファスナーは zipper",
    (sfx_fit_finding("cloth_rustle", "上着のファスナーを下ろす音") or {}).get("expected"),
    ("zipper",),
)
check(
    "sfx 包みを開けるは paper_rustle",
    (sfx_fit_finding("page_turn", "包みを開ける音") or {}).get("expected"),
    ("paper_rustle",),
)
check(
    "sfx スプーンで混ぜるは cup_stir",
    (sfx_fit_finding("cup_put", "スプーンでかき混ぜる音") or {}).get("expected"),
    ("cup_stir",),
)
check(
    "sfx 上着を膝に置くは cloth_fall のまま",
    sfx_fit_finding("cloth_fall", "上着を膝に置く音"),
    None,
)
# グラスを置く音は「氷」の音ではない（判断しない）
check(
    "sfx グラスを置くは判断しない",
    sfx_fit_finding("cup_put_table", "グラスを置く音"),
    None,
)

# 8c. 校正（誤字脱字の疑い）
check("proofread 語の二重", [item["kind"] for item in proofread_issues("今日は今日は寒い。")], ["dup_phrase"])
check("proofread 句読点の連続", [item["kind"] for item in proofread_issues("そうですね、、そう。")], ["dup_punct"])
check("proofread 文末の読点", [item["kind"] for item in proofread_issues("また来ます、")], ["trailing_comma"])
check("proofread 助詞の重複", [item["kind"] for item in proofread_issues("それを見をを直した。")], ["particle"])
check("proofread 括弧の不一致", [item["kind"] for item in proofread_issues("「積読ってやつですね。")], ["brackets"])
# 文法の崩れ（2026-12-08 の聞き取り）: 接続の重なり・無生物の「が忘れ」
check(
    "proofread だけど の重なり",
    [item["kind"] for item in proofread_issues("気のせいかもしれないだけど。")],
    ["grammar"],
)
check(
    "proofread 無生物の が忘れ",
    [item["kind"] for item in proofread_issues("ペースが忘れたって。")],
    ["grammar"],
)
# 「ごちそうさましたかった」は縮約形に「かった」を足した崩れ（2026-12-08 の試聴で実出）。
# 縮約形そのもの（ごちそうさました）は話し言葉として成立するので拾わない。
check(
    "proofread ごちそうさましたかった",
    [item["kind"] for item in proofread_issues("はい、ごちそうさましたかったですね。")],
    ["grammar"],
)
check(
    "proofread ごちそうさましたは拾わない",
    proofread_issues("ごちそうさました、美味しかったね。"),
    [],
)
# 畳語・実在する語は拾わない（誤検知しない）
for ok_text in (
    "いろいろあります。",
    "ますます寒くなる。",
    "のの字を書いた。",
    "ととのえて飲む。",
    "言ったけど、寒いね。",
    "約束を忘れた。",
):
    if proofread_issues(ok_text):
        failed += 1
        print(f"[NG] proofread false positive: {ok_text} -> {proofread_issues(ok_text)}")
    else:
        print(f"[OK] proofread false positive none = {ok_text}")

# 8c-2. AI を使わない自動修正（既定の `PROOFREAD_MODE=rules` が使う）
# 直したあとに疑いが残らないこと・同じ入力なら同じ結果（冪等）であることを固定する。
for raw_text, expected in (
    ("そうですね、、そう。", "そうですね、そう。"),
    ("また来ます、", "また来ます。"),
    ("それを見をを直した。", "それを見を直した。"),
    ("「積読ってやつですね。", "「積読ってやつですね」。"),
    ("今日は今日は寒い。", "今日は寒い。"),
    ("一番楽みたいだね。", "一番楽しいみたいだね。"),
    ("気のせいかもしれないだけど。", "気のせいかもしれないけど。"),
    ("ペースが忘れたって。", "ペースを忘れたって。"),
    ("はい、ごちそうさましたかったですね。", "はい、ごちそうさまでしたかったですね。"),
    ("オレンジの香りのつちついたペンだった。", "オレンジの香りのついたペンだった。"),
    ("勇気はいりるけれど、やってみようと思う。", "勇気はいるけれど、やってみようと思う。"),
    ("ちょっといびきが効いた形に見えそう。", "ちょっといびつな形に見えそう。"),
    ("最近は少なくなりました.", "最近は少なくなりました。"),
):
    fixed_text, kinds = autofix_text(raw_text)
    check(
        f"autofix 直して疑いが残らない（{raw_text}）",
        (fixed_text, proofread_issues(fixed_text)),
        (expected, []),
    )
    check(f"autofix 種類を返す（{raw_text}）", bool(kinds), True)
    check(f"autofix 冪等（{raw_text}）", autofix_text(fixed_text)[0], fixed_text)

# 直す必要が無い文は触らない（言い直し・畳語・閉じた括弧）
for keep_text in ("いろいろあります。", "あのね、あのね、聞いて。", "「そう」と言った。"):
    check(f"autofix 正しい文は触らない（{keep_text}）", autofix_text(keep_text)[0], keep_text)

autofix_rows = [
    {"t": 5.0, "speaker_id": "a", "text": "そうですね、、そう。"},
    {"t": 9.0, "speaker_id": "b", "text": "いいですね。"},
]
autofix_rows, autofix_stats = autofix_lines(autofix_rows)
check("autofix は直した行だけ数える", autofix_stats, {"dup_punct": 1})
check("autofix は t を変えない", autofix_rows[0]["t"], 5.0)
check("autofix は話者を変えない", autofix_rows[0]["speaker_id"], "a")
check("autofix は直さない行を触らない", autofix_rows[1]["text"], "いいですね。")

# 8d. 枠の終わりの「……」埋め
tail_lines = [
    {"t": 100.0, "text": "また来ます。"},
    {"t": 3550.0, "text": "……"},
    {"t": 3590.0, "text": "……。"},
]
check(
    "tail_pause 終盤を拾う",
    len(tail_pause_findings(tail_lines, 3600.0)),
    2,
)
trimmed, trimmed_count = trim_tail_pauses(tail_lines, 3600.0)
check("tail_pause は落とす", [line["text"] for line in trimmed], ["また来ます。"])
check("tail_pause 落とした件数", trimmed_count, 2)

# 8e. 退店 → 同じ組が再開（present で入店と区別する）
resume_lines = [
    {"t": 100.0, "present": ["a", "b"], "text": "それじゃ、お会計にしましょう。"},
    {"t": 110.0, "present": ["a", "b"], "text": "また来ます。"},
    {"t": 160.0, "present": ["a", "b"], "text": "さっきの話だけど。"},
    {"t": 170.0, "present": ["a", "b"], "text": "うん、なんだっけ。"},
]
resume_se = [
    {"t": 112.0, "sound": "door_open"},
    {"t": 114.0, "sound": "door_close"},
]
check("exit_resume を検出", len(exit_resume_findings(resume_lines, resume_se, 600.0)), 1)
# 新しい客が入って別人が話すなら「再開」ではない
check(
    "exit_resume は入店を除く",
    exit_resume_findings(
        resume_lines[:2]
        + [
            {"t": 160.0, "present": ["c", "d"], "text": "こんにちは。"},
            {"t": 170.0, "present": ["c", "d"], "text": "空いてますね。"},
        ],
        resume_se,
        600.0,
    ),
    [],
)

# 8e-2. 席の組の入れ替わり（唐突な交代）
# 組は `group_blocks()` が「喋っている顔ぶれ」で切るため、塊は 4 行以上にする
# （つなぎの一言だけの区間は組とみなさない）。
swap_lines = [
    {"t": 0.0, "present": ["a", "b"], "speaker_id": "a", "text": "今日は寒いね。"},
    {"t": 20.0, "present": ["a", "b"], "speaker_id": "b", "text": "手が冷たいね。"},
    {"t": 40.0, "present": ["a", "b"], "speaker_id": "a", "text": "コートを出そう。"},
    {"t": 60.0, "present": ["a", "b"], "speaker_id": "b", "text": "そろそろ出そう。"},
    {"t": 300.0, "present": ["c", "d"], "speaker_id": "c", "text": "こんばんは。"},
    {"t": 320.0, "present": ["c", "d"], "speaker_id": "d", "text": "空いてますね。"},
    {"t": 340.0, "present": ["c", "d"], "speaker_id": "c", "text": "窓際にしよう。"},
    {"t": 360.0, "present": ["c", "d"], "speaker_id": "d", "text": "静かでいいね。"},
]
swap_found = group_swap_findings(swap_lines, [])
check(
    "group_swap 音なしの全員入れ替えを検出",
    [(item["swap"], item["added"], item["removed"]) for item in swap_found],
    [(True, 2, 2)],
)
# 入店のベルが直前にあるなら OK
check(
    "group_swap 入店の音があれば OK",
    group_swap_findings(swap_lines, [{"t": 298.0, "sound": "door_open"}]),
    [],
)
# 椅子だけの全員入れ替えは「別の組が来た」と分からないので拾う
check(
    "group_swap 全員入れ替えは椅子だけでは足りない",
    len(group_swap_findings(swap_lines, [{"t": 298.0, "sound": "chair_pull"}])),
    1,
)
# 1 人が加わるだけなら椅子の音でよい
join_lines = [
    {"t": 0.0, "present": ["a"], "speaker_id": "a", "text": "こんばんは。"},
    {"t": 20.0, "present": ["a"], "speaker_id": "a", "text": "窓際にしよう。"},
    {"t": 40.0, "present": ["a"], "speaker_id": "a", "text": "静かでいい。"},
    {"t": 60.0, "present": ["a"], "speaker_id": "a", "text": "本を読もう。"},
    {"t": 120.0, "present": ["a", "b"], "speaker_id": "b", "text": "待った？"},
    {"t": 140.0, "present": ["a", "b"], "speaker_id": "a", "text": "ちょうど今来た。"},
    {"t": 160.0, "present": ["a", "b"], "speaker_id": "b", "text": "よかった。"},
    {"t": 180.0, "present": ["a", "b"], "speaker_id": "a", "text": "座って。"},
]
check(
    "group_swap 途中参加は椅子で OK",
    group_swap_findings(join_lines, [{"t": 119.0, "sound": "chair_pull"}]),
    [],
)
# `present` が無い台本（テキストから戻した台本）でも、喋るペアが変われば拾う。
# 実測 2026-12-12 のデバッグ 2 本（021806 の 236.8 秒・022101 の 438.3 秒）は
# この経路で `present` が落ちており、入れ替わりが見えていなかった。
pair_lines = [
    {"t": 0.0, "speaker_id": "a", "text": "今日は寒いね。"},
    {"t": 20.0, "speaker_id": "b", "text": "手が冷たいね。"},
    {"t": 40.0, "speaker_id": "a", "text": "コートを出そう。"},
    {"t": 60.0, "speaker_id": "b", "text": "そろそろ出そう。"},
    {"t": 300.0, "speaker_id": "c", "text": "こんばんは。"},
    {"t": 320.0, "speaker_id": "d", "text": "空いてますね。"},
    {"t": 340.0, "speaker_id": "c", "text": "窓際にしよう。"},
    {"t": 360.0, "speaker_id": "d", "text": "静かでいいね。"},
]
check(
    "group_swap present が無くてもペアの変化で拾う",
    [(item["t"], item["swap"]) for item in group_swap_findings(pair_lines, [])],
    [(300.0, True)],
)
check(
    "group_swap present が無くても合図の音があれば OK",
    group_swap_findings(pair_lines, [{"t": 298.0, "sound": "door_open"}]),
    [],
)
# 1 行だけの台本は組を推定しない（誤検知を出さない）
check(
    "group_swap 1 行だけなら判定しない",
    group_swap_findings([{"t": 0.0, "text": "こんばんは。"}], []),
    [],
)
# 8e-2b. 合図の無い全員入れ替えへの入店の音の差し込み（決定的な修復）
# 実測 2026-12-13 の 30 分デバッグ smoke-32 は、範囲の指示で本編の組を名指し
# してもショートの範囲が入店の合図を置かず `group_swap=2`（t=456.9 / 1095.4）。
fixed_se, fixed_count = ensure_group_swap_cues(swap_lines, [], 600.0)
check("group_swap 修復は入店の音を 1 つ足す", (fixed_count, len(fixed_se)), (1, 1))
check(
    "group_swap 修復は入店の音（door_open。door_bell は場面転換専用）",
    [item.get("sound") for item in fixed_se],
    ["door_open"],
)
check("group_swap 修復で警告が消える", group_swap_findings(swap_lines, fixed_se), [])
check(
    "group_swap 修復は新しい組の直前",
    round(float(fixed_se[0]["t"]), 1) if fixed_se else None,
    298.5,
)
# 2 回かけても増えない（`--from-meta` の作り直しで二重にならない）
check(
    "group_swap 修復は二度かけても増えない",
    ensure_group_swap_cues(swap_lines, fixed_se, 600.0),
    (fixed_se, 0),
)
# 1 人が加わるだけ（椅子で足りる）は、入店のベルではなく椅子の音を足す。
# 2026-12-14T08:30 は 24:08 に 1 人が加わったのに合図が無く、`group_swap=1`
# のまま公開された（`present` の変化は検出できていた）。
join_se, join_count = ensure_group_swap_cues(join_lines, [], 600.0)
check(
    "group_swap 修復は途中参加に椅子を足す",
    (join_count, [item.get("sound") for item in join_se]),
    (1, ["chair_pull"]),
)
check(
    "group_swap 修復は途中参加の警告を消す",
    group_swap_findings(join_lines, join_se),
    [],
)
# 途中退席は**前の組の最後の台詞の側**に足音を置く（次の組まで間が空く枠）。
leave_lines = [
    {"t": 0.0, "present": ["a", "b"], "speaker_id": "a", "text": "今日は寒いね。"},
    {"t": 20.0, "present": ["a", "b"], "speaker_id": "b", "text": "手が冷たいね。"},
    {"t": 40.0, "present": ["a", "b"], "speaker_id": "a", "text": "コートを出そう。"},
    {"t": 60.0, "present": ["a", "b"], "speaker_id": "b", "text": "そろそろ出そう。"},
    {"t": 300.0, "present": ["a"], "speaker_id": "a", "text": "静かになったね。"},
    {"t": 320.0, "present": ["a"], "speaker_id": "a", "text": "本を読もう。"},
    {"t": 340.0, "present": ["a"], "speaker_id": "a", "text": "窓際は暖かい。"},
    {"t": 360.0, "present": ["a"], "speaker_id": "a", "text": "もう少し居よう。"},
]
leave_se, leave_count = ensure_group_swap_cues(leave_lines, [], 600.0)
check(
    "group_swap 修復は途中退席に足音を足す",
    (leave_count, [item.get("sound") for item in leave_se]),
    (1, ["footsteps"]),
)
check(
    "group_swap 修復は退席の音を前の組の側へ置く",
    round(float(leave_se[0]["t"]), 1) if leave_se else None,
    61.0,
)
check(
    "group_swap 修復は途中退席の警告を消す",
    group_swap_findings(leave_lines, leave_se),
    [],
)
# 既存の音と重なるときは前へずらす（同じ秒に鳴らさない）
busy_se = [{"t": 298.5, "sound": "cup_put"}, {"t": 297.0, "sound": "cup_stir"}]
shifted_se, shifted_count = ensure_group_swap_cues(swap_lines, busy_se, 600.0)
check("group_swap 修復は重ならない位置へずらす", shifted_count, 1)
check(
    "group_swap 修復は既存の音から 1.5 秒以上離す",
    [
        round(float(item["t"]), 1)
        for item in shifted_se
        if str(item.get("sound") or "") == "door_open"
    ],
    [295.5],
)
# 枠の外（尺より後ろ）には置かない（`duration` を渡したときの防御）
check(
    "group_swap 修復は尺の外に置かない",
    ensure_group_swap_cues(swap_lines, [], 10.0)[1],
    0,
)
# 8e-3. 組の区切り（`group_blocks`）
check(
    "group_blocks 顔ぶれが変わるところで切る",
    [
        (round(float(block["start"])), sorted(block["members"]))
        for block in group_blocks(swap_lines)
    ],
    [(0, ["a", "b"]), (300, ["c", "d"])],
)
check(
    "group_blocks 4 行未満の塊は組にしない",
    group_blocks(swap_lines, min_rows=5),
    [],
)
check(
    "group_blocks 1 組だけなら 1 つ",
    len(group_blocks(swap_lines[:4])),
    1,
)

# 8e-4. 同じモチーフを別の組でもう一度やっていないか
motif_lines = [
    {"t": 0.0, "present": ["a", "b"], "speaker_id": "a", "text": "引き出しの整理をしたよ。"},
    {"t": 20.0, "present": ["a", "b"], "speaker_id": "b", "text": "片付けると気持ちいいね。"},
    {"t": 40.0, "present": ["a", "b"], "speaker_id": "a", "text": "小物も一軍だけ残した。"},
    {"t": 60.0, "present": ["a", "b"], "speaker_id": "b", "text": "それは進んだね。"},
    {"t": 600.0, "present": ["c", "d"], "speaker_id": "c", "text": "今日は片付けの話をしたよ。"},
    {"t": 620.0, "present": ["c", "d"], "speaker_id": "d", "text": "整理は大事だよね。"},
    {"t": 640.0, "present": ["c", "d"], "speaker_id": "c", "text": "引き出しも見直した。"},
    {"t": 660.0, "present": ["c", "d"], "speaker_id": "d", "text": "うちもやろうかな。"},
]
check(
    "motif 別の組で同じ話をやり直したら返す",
    [(item["motif"], item["blocks"]) for item in motif_repeat_findings(motif_lines)],
    [("片付け・整理", 2)],
)
# 1 つの組の中で繰り返すだけなら `topic_*` の担当（ここでは見ない）
check(
    "motif 同じ組の中の繰り返しは見ない",
    motif_repeat_findings(motif_lines[:4]),
    [],
)
check(
    "motif 話題が違えば返さない",
    motif_repeat_findings(
        motif_lines[:4]
        + [
            {"t": 600.0, "present": ["c", "d"], "speaker_id": "c", "text": "看板の字体が変わったね。"},
            {"t": 620.0, "present": ["c", "d"], "speaker_id": "d", "text": "フォントが丸くなった。"},
            {"t": 640.0, "present": ["c", "d"], "speaker_id": "c", "text": "店構えも明るい。"},
            {"t": 660.0, "present": ["c", "d"], "speaker_id": "d", "text": "入りやすそう。"},
        ]
    ),
    [],
)

# 8f. 「……」だけの行は合成せず無音を置く（記号を読ませない）
check("pause 「……」の無音", pause_silence_sec("……"), 1.9)
check("pause 「……。」の無音", pause_silence_sec("……。"), 2.2)
check("pause 記号だけなら上限で頭打ち", pause_silence_sec("……………………"), 3.2)
check("pause 普通の行は無音にしない", pause_silence_sec("今日は寒いですね。"), 0.0)

# 8g. 同じ一文の繰り返し（別れの挨拶ループ）
loop_lines = [{"t": index * 30.0, "text": "お疲れ様でした。"} for index in range(18)]
loop_found = repeated_line_findings(loop_lines)
check(
    "repeat 同じ一文を拾う",
    (len(loop_found), int(loop_found[0]["count"]), loop_found[0]["first_t"], loop_found[0]["last_t"]),
    (1, 18, 0.0, 510.0),
)
check(
    "repeat 2 回までは拾わない",
    repeated_line_findings(
        [{"t": 0.0, "text": "また来ます。"}, {"t": 30.0, "text": "また来ます。"}]
    ),
    [],
)
check(
    "repeat 短い相槌は拾わない",
    repeated_line_findings([{"t": index * 10.0, "text": "うん"} for index in range(6)]),
    [],
)
check(
    "repeat 「……」は拾わない",
    repeated_line_findings([{"t": index * 10.0, "text": "……"} for index in range(6)]),
    [],
)
check(
    "repeat 記号の違いは同じに見る",
    len(
        repeated_line_findings(
            [
                {"t": 0.0, "text": "おやすみなさい。"},
                {"t": 10.0, "text": "おやすみなさい"},
                {"t": 20.0, "text": "おやすみなさい……"},
            ]
        )
    ),
    1,
)

# 8h. 別れの挨拶の使い回し（1 人が 1 回ずつなら警告しない）
normal_exit = [
    {"t": 100.0, "text": "それじゃあ、お会計お願いします。"},
    {"t": 110.0, "text": "お疲れ様でした。"},
    {"t": 120.0, "text": "おやすみなさい。"},
    {"t": 130.0, "text": "またね。"},
]
check("farewell 普通の退出は警告しない", farewell_greeting_findings(normal_exit, 3600.0), [])
check(
    "farewell 3 人ぶんは自然",
    farewell_greeting_findings(
        [{"t": index * 5.0, "text": "お疲れ様でした。"} for index in range(3)], 3600.0
    ),
    [],
)
check(
    "farewell 使い回しを拾う",
    [item["term"] for item in farewell_greeting_findings(loop_lines, 3600.0)],
    ["お疲れ様"],
)
# 短い台本に別々の挨拶を並べた型（8 分枠で 2 回）。同じ語の連呼ではないので
# `term` だけでは「「お気をつけて」を 1 回使っている」としか読めなかった。
# 合計（total）と上限（limit・1 時間換算）も返す（2026-12-16）。
short_diff_farewell = [
    {"t": 400.0, "text": "それでは、お気をつけて。"},
    {"t": 470.0, "text": "また来ますね。"},
]
check(
    "farewell 短い台本の別々の挨拶は合計と上限を返す",
    sorted(
        (
            str(item["term"]),
            int(item["lines"]),
            int(item.get("total") or 0),
            round(float(item.get("limit") or 0.0), 2),
        )
        for item in farewell_greeting_findings(short_diff_farewell, 480.0)
    ),
    [("お気をつけて", 1, 2, 1.67), ("また来ます", 1, 2, 1.67)],
)

# 8h2. 枠の終わりだけの別れの挨拶ループ（合計の per_hour では薄まる型）
tail_loop = [
    {"t": 3450.0, "text": "お疲れ様でした。"},
    {"t": 3470.0, "text": "お疲れ様でした。"},
    {"t": 3490.0, "text": "お疲れ様でした。"},
    {"t": 3510.0, "text": "また来ます。"},
]
check(
    "farewell_loop 締めの同じ一文を拾う",
    [(item["lines"], item["same"]) for item in farewell_loop_findings(tail_loop, 3600.0)],
    [(4, 3)],
)
check(
    "farewell_loop 3 人が 1 回ずつなら拾わない",
    farewell_loop_findings(
        [
            {"t": 3450.0, "text": "お疲れ様でした。"},
            {"t": 3470.0, "text": "おやすみなさい。"},
            {"t": 3490.0, "text": "またね。"},
        ],
        3600.0,
    ),
    [],
)
check(
    "farewell_loop 締めの外は見ない",
    farewell_loop_findings(
        [
            {"t": 10.0, "text": "お疲れ様でした。"},
            {"t": 20.0, "text": "お疲れ様でした。"},
            {"t": 30.0, "text": "お疲れ様でした。"},
        ],
        3600.0,
    ),
    [],
)
check(
    "farewell_loop 挨拶だけ 6 行続いたら拾う",
    [
        item["lines"]
        for item in farewell_loop_findings(
            [
                {"t": 3450.0, "text": "お疲れ様でした。"},
                {"t": 3460.0, "text": "おやすみなさい。"},
                {"t": 3470.0, "text": "またね。"},
                {"t": 3480.0, "text": "また来ます。"},
                {"t": 3490.0, "text": "失礼します。"},
                {"t": 3500.0, "text": "良い夜を。"},
            ],
            3600.0,
        )
    ],
    [6],
)

# 8i. 話題の切り替え定型句の多用
switch_spam = [
    {"t": index * 120.0, "text": "……そういえば、今日の話なんですけど。"} for index in range(10)
]
check(
    "topic_switch 多用を拾う",
    [(item["term"], int(item["lines"])) for item in topic_switch_findings(switch_spam, 3600.0)],
    [("そういえば", 10)],
)
check(
    "topic_switch 少なければ拾わない",
    topic_switch_findings(
        [{"t": index * 120.0, "text": "そういえば、そうですね。"} for index in range(3)], 3600.0
    ),
    [],
)
# 文中の「そういえば」は相槌で、切り替えの合図ではない（実測 728 行中 573 行が文中）
check(
    "topic_switch 文中の定型句は数えない",
    topic_switch_findings(
        [{"t": index * 60.0, "text": "今日は寒いね、そういえば。"} for index in range(10)],
        3600.0,
    ),
    [],
)
# 行頭の見方（実測 2026-12-11 のデバッグ台本は「……そういえば、さっき…」の形）
check("switch 行頭は「……」を飛ばす", switch_term_in_head("……そういえば、さっきね。"), "そういえば")
check("switch 行頭は呼びかけのあとも見る", switch_term_in_head("ねえ、ところでさ。"), "ところで")
check("switch 文中は行頭ではない", switch_term_in_head("今日は寒いね、そういえば。"), "")
# v4 は「枠全体で 3 回まで」。機械側は 60 分枠で 1 行の余裕を見る（5 行目から警告）
check(
    "topic_switch 60 分枠の 4 行は警告しない",
    topic_switch_findings(
        [{"t": index * 600.0, "text": "そういえば、話があるんだ。"} for index in range(4)],
        3600.0,
    ),
    [],
)
check(
    "topic_switch 60 分枠の 5 行で警告",
    [
        (item["term"], int(item["lines"]))
        for item in topic_switch_findings(
            [{"t": index * 600.0, "text": "そういえば、話があるんだ。"} for index in range(5)],
            3600.0,
        )
    ],
    [("そういえば", 5)],
)
# 30 分枠はレート換算だと 2 行になるが、「1 枠 3 行」は枠の長さに対する指図なので許す
check(
    "topic_switch 30 分枠の 3 行は警告しない",
    topic_switch_findings(
        [{"t": index * 500.0, "text": "そういえば、話があるんだ。"} for index in range(3)],
        1800.0,
    ),
    [],
)
check(
    "topic_switch 30 分枠の 4 行で警告",
    len(
        topic_switch_findings(
            [{"t": index * 400.0, "text": "そういえば、話があるんだ。"} for index in range(4)],
            1800.0,
        )
    ),
    1,
)

# 8j. 行間（無言）が長すぎる（94 秒間隔の枠と、6 秒間隔の枠）
sparse_lines = [{"t": index * 94.0, "text": "静かですね。"} for index in range(38)]
sparse_gaps = long_gap_findings(sparse_lines)
check("long_gap 等間隔の無言を拾う", (len(sparse_gaps), sparse_gaps[0]["gap_sec"]), (5, 94.0))
check(
    "long_gap 詰まっていれば拾わない",
    long_gap_findings([{"t": index * 6.0, "text": "静かですね。"} for index in range(600)]),
    [],
)
# 上限は `GAP_SEC_MAX`（30 秒）に合わせてある（セリフ同士は 3〜8 秒・最大 10 秒が目安）
check(
    "long_gap 30 秒超は拾う",
    len(long_gap_findings([{"t": index * 40.0, "text": "静かですね。"} for index in range(60)])),
    5,
)
check("long_gap 既定の上限", LINE_GAP_WARN_SEC, 30.0)


# 9. TTS へ渡す文字だけが置き換わる（字幕の漢字は変えない）
try:
    import pathlib
    import tempfile
    from urllib.parse import unquote

    import generate

    captured: dict[str, str] = {}

    def fake_http_json(url: str, **kwargs: object) -> dict:
        captured["url"] = url
        return {"accent_phrases": []}

    def fake_http_request(url: str, **kwargs: object) -> bytes:
        return b"RIFF" + b"\x00" * 100

    generate.http_json = fake_http_json
    generate.http_request = fake_http_request
    with tempfile.TemporaryDirectory() as directory:
        generate.synth_line(
            "http://engine",
            "珈琲を淹れる",
            {"speakerId": 1},
            24000,
            pathlib.Path(directory),
            merge_readings({"淹れる": "イレル"}),
        )
    spoken = unquote(captured.get("url", ""))
    check("TTS は読みを置き換える", ("コーヒー" in spoken and "イレル" in spoken), True)
    check("TTS は元の漢字を送らない", "珈琲" in spoken, False)
except ImportError as err:  # pragma: no cover - 依存関係の欠如はスキップ
    print(f"[SKIP] TTS 経路の確認（{err}）")

# 10. 校正は AI を使わない（機械で直せる型だけを決定的に直す）
try:
    import argparse

    import generate

    def never_call(*_args, **_kwargs):
        raise AssertionError("AI 校正の経路は持たない（Gemini は生成だけ）")

    original_call = generate.call_gemini
    generate.call_gemini = never_call
    proof_meta = {"lines": [{"t": 1.0, "speaker_id": "a", "text": "今日は今日は寒いですね。"}]}
    proof_out, proof_fixed = generate.autofix_proofread(
        proof_meta, argparse.Namespace(no_proofread=False)
    )
    check("proofread は text を直す", proof_out["lines"][0]["text"], "今日は寒いですね。")
    check("proofread の件数", proof_fixed, 1)
    check("proofread は t を変えない", proof_out["lines"][0]["t"], 1.0)
    # 同じ入力なら同じ結果（決定的）で、2 回目は直すものが無い
    again_meta = {"lines": [{"t": 1.0, "speaker_id": "a", "text": "今日は今日は寒いですね。"}]}
    again_out, again_fixed = generate.autofix_proofread(
        again_meta, argparse.Namespace(no_proofread=False)
    )
    check("proofread は冪等（文）", again_out["lines"][0]["text"], "今日は寒いですね。")
    check("proofread は冪等（件数）", again_fixed, 1)
    # `--no-proofread` は機械修正もしない
    off_meta = {"lines": [{"t": 1.0, "speaker_id": "a", "text": "今日は今日は寒いですね。"}]}
    off_out, off_fixed = generate.autofix_proofread(
        off_meta, argparse.Namespace(no_proofread=True)
    )
    check("--no-proofread は直さない", (off_out["lines"][0]["text"], off_fixed), ("今日は今日は寒いですね。", 0))
    generate.call_gemini = original_call
    check("AI 校正の関数は無い", hasattr(generate, "proofread_meta"), False)
except ImportError as err:  # pragma: no cover - 依存関係の欠如はスキップ
    print(f"[SKIP] 校正パスの確認（{err}）")


# 隙間を埋める「店内の気配」は、状態を変えない音だけを使う
check(
    "隙間埋めに使う音は状態を変えない",
    ("door_open" in AMBIENCE_SFX, "chair_pull" in AMBIENCE_SFX, "footsteps" in AMBIENCE_SFX),
    (False, False, False),
)
# ドアの開閉が同じ秒に鳴っていないか（13:00 の 12:27 / 18:00 の 01:55 で発生）
check(
    "ドアの開閉が同時に鳴る",
    door_pair_findings(
        [
            {"t": 747.0, "sound": "door_open"},
            {"t": 747.5, "sound": "door_close"},
        ]
    ),
    [{"t": 747.0, "sounds": "door_open+door_close"}],
)
check(
    "開閉が離れていれば警告しない",
    door_pair_findings(
        [
            {"t": 747.0, "sound": "door_open"},
            {"t": 752.0, "sound": "door_close"},
        ]
    ),
    [],
)
check(
    "開閉が正しく並ぶ（開 → 閉 → 開）",
    door_pair_findings(
        [
            {"t": 10.0, "sound": "door_open"},
            {"t": 14.0, "sound": "door_close"},
            {"t": 120.0, "sound": "door_open"},
            {"t": 126.0, "sound": "door_close"},
        ]
    ),
    [],
)

# 9. 誤読の再発防止（2026-12-07 の第 2 回試聴で確認した 3 語）
check(
    "readings 角は指示語つきで固定",
    apply_readings("あそこの角を曲がると", DEFAULT_READINGS),
    "アソコノカドを曲がると",
)
check("readings 出たはデタ", apply_readings("店を出た", DEFAULT_READINGS), "店をデタ")
check(
    "readings 同じ人はオナジヒト",
    apply_readings("同じ人に会った", DEFAULT_READINGS),
    "オナジヒトに会った",
)
# 「角砂糖」はカクザトウのまま（角の固定が漢語を壊さない）
check(
    "readings 角砂糖は壊さない",
    apply_readings("角砂糖をひとつ", DEFAULT_READINGS),
    "カクザトウをひとつ",
)

# 10. 「帰る宣言」のあと退店せずに会話が続く（引き延ばし）
linger_lines = [{"t": 100.0, "text": "そろそろ出ようか。"}]
linger_lines += [
    {"t": 100.0 + 30.0 * step, "text": "そういえばさ、", "present": ["a", "b"]}
    for step in range(1, 8)
]
linger_found = exit_linger_findings(linger_lines, [], 3600.0)
check(
    "exit_linger 引き延ばしを拾う",
    [(item["term"], item["lines"]) for item in linger_found],
    [("出ようか", 7)],
)
# 宣言のあとすぐ退店するなら拾わない
check(
    "exit_linger すぐ退店なら拾わない",
    exit_linger_findings(
        linger_lines[:3],
        [{"t": 130.0, "sound": "door_open"}, {"t": 133.0, "sound": "door_close"}],
        3600.0,
    ),
    [],
)
# 宣言が無ければ拾わない
check(
    "exit_linger 宣言なしは拾わない",
    exit_linger_findings(
        [{"t": index * 30.0, "text": "それでね、" * 6} for index in range(8)], [], 3600.0
    ),
    [],
)

# 11. 店内の枠に屋外の情景（信号・横断歩道など）
check(
    "outdoor 信号を拾う",
    outdoor_scene_findings(
        [
            {"t": 10.0, "text": "店内は静かですね。"},
            {"t": 20.0, "text": "さっき信号が変わったよね。"},
            {"t": 30.0, "text": "横断歩道で待ってた。"},
        ]
    ),
    [{"t": 20.0, "term": "信号"}, {"t": 30.0, "term": "横断歩道"}],
)
check(
    "outdoor 屋内の話は拾わない",
    outdoor_scene_findings([{"t": 10.0, "text": "窓の外は雨の音だけ。"}]),
    [],
)
# 2026-12-07 の追加分（駅前・街路樹・窓の外を眺める、など）
check(
    "outdoor 駅前・街路樹を拾う",
    outdoor_scene_findings(
        [
            {"t": 10.0, "text": "駅前を歩いてきたんですけど。"},
            {"t": 20.0, "text": "窓の外の街路樹、すっかり葉が落ちて。"},
        ]
    ),
    [{"t": 10.0, "term": "駅前"}, {"t": 20.0, "term": "街路樹"}],
)

# 15. 地の文（情景の描写）がセリフに混ざる
narration_rows = narration_findings(
    [
        {"t": 10.0, "text": "冷たい空気が入ってくる。"},
        {"t": 20.0, "text": "遠くで電車の音がかすかに聞こえる。"},
        {"t": 30.0, "text": "外の空気が入ってくるね。"},
        {"t": 40.0, "text": "私の番が近づいてくる。"},
    ]
)
check("narration 情景の描写を拾う（t）", [row["t"] for row in narration_rows], [10.0, 20.0])
check("narration 抜粋は 6 文字まで", [len(str(row["tail"])) for row in narration_rows], [6, 6])
check(
    "narration 終助詞付きの会話は拾わない",
    narration_findings([{"t": 1.0, "text": "外の空気が入ってくるね。"}]),
    [],
)
check(
    "narration 一人称の感想は拾わない",
    narration_findings([{"t": 2.0, "text": "私の番が近づいてくる。"}]),
    [],
)

# 15b. ト書き（動作の説明）がセリフに混ざる
tokugaki_rows = tokugaki_findings(
    [
        {"t": 10.0, "text": "今夜は冷えますね。"},
        {"t": 20.0, "text": "カップを丁寧に受け皿へと戻す。"},
        {"t": 30.0, "text": "伝票を端に寄せる。"},
        {"t": 40.0, "text": "そろそろ行きましょうか。"},
    ]
)
check("tokugaki 動作の説明を拾う（t）", [row["t"] for row in tokugaki_rows], [20.0, 30.0])
check("tokugaki 抜粋は 6 文字まで", [len(str(row["tail"])) for row in tokugaki_rows], [6, 6])
check(
    "tokugaki 終助詞付きの会話は拾わない",
    tokugaki_findings([{"t": 1.0, "text": "カップを戻すね。"}]),
    [],
)
check(
    "tokugaki 口語（助詞の無い動作）は拾わない",
    tokugaki_findings([{"t": 2.0, "text": "コーヒー注ぐ。"}]),
    [],
)
check(
    "tokugaki 「〜てしまう」の会話は拾わない",
    tokugaki_findings([{"t": 3.0, "text": "机の上がもので埋まってしまう。"}]),
    [],
)

# 15b2. ナレーション調（丁寧形の三人称描写）がセリフに混ざる
# 2026-12-20T15:29 の末尾 25 行（「〜の音が静かに響いています」「〜を眺め直します」）。
style_rows = narration_style_findings(
    [
        {"t": 10.0, "text": "お皿の上のフォークの音が、静かな店内に小さく響いています"},
        {"t": 20.0, "text": "カップをテーブルに置くときの乾いた音が、次の話題への合図のようです"},
        {"t": 30.0, "text": "窓ガラスの向こう側を通り過ぎる人の影をぼんやりと目で追っています"},
        {"t": 40.0, "text": "テーブルの上のスプーンをソーサーの上に静かに載せ直します"},
    ]
)
check(
    "narration_style 丁寧形の三人称描写を拾う（t）",
    [row["t"] for row in style_rows],
    [10.0, 20.0, 30.0, 40.0],
)
check("narration_style 抜粋は 6 文字まで", [len(str(row["tail"])) for row in style_rows], [6, 6, 6, 6])
check(
    "narration_style 終助詞付きの丁寧な会話は拾わない",
    narration_style_findings([{"t": 1.0, "text": "その予定を確認しますね。"}]),
    [],
)
check(
    "narration_style 一人称の会話は拾わない",
    narration_style_findings([{"t": 1.0, "text": "僕がその予定を確認します。"}]),
    [],
)
check(
    "narration_style 助詞の無い丁寧な発話は拾わない",
    narration_style_findings([{"t": 1.0, "text": "明日は早めに起きることにします。"}]),
    [],
)
check(
    "narration_style 会話の書き出し（それでは）は拾わない",
    narration_style_findings(
        [
            {
                "t": 1.0,
                "text": "それでは最後のひと切れを味わって、カップのコーヒーも綺麗に飲み干すことにします",
            }
        ]
    ),
    [],
)
check(
    "narration_style 直前が会話なら普通の丁寧な説明は候補になる（塊で扱う前提）",
    is_narration_style_text("薬味のネギや生姜の香りだけでも、台所の雰囲気が一気に冬らしくなって気分が変わります"),
    True,
)

# 15c. 1 人枠で「居ない相手」に話しかける
solo_rows = solo_address_findings(
    [
        {"t": 10.0, "text": "夜が明けるのは早いな。"},
        {"t": 20.0, "text": "ねえ、先輩はそういう時どうしてるの？"},
        {"t": 30.0, "text": "先輩のアドバイスのおかげだな。"},
        {"t": 40.0, "text": "田中さん、ありがとう。"},
        {"t": 50.0, "text": "お客さんが少ないな。"},
    ]
)
check("solo_address 呼びかけを拾う（t）", [row["t"] for row in solo_rows], [20.0, 30.0, 40.0])
check(
    "solo_address 三人称は拾わない",
    solo_address_findings([{"t": 1.0, "text": "お客さんが少ないな。"}]),
    [],
)
check(
    "solo_address 「ねえ」以外の間投詞は拾わない",
    solo_address_findings([{"t": 2.0, "text": "ふう、少し休もう。"}]),
    [],
)

# 16. 身体接触（べたべたした退店）
check(
    "contact 肩を叩く",
    contact_findings([{"t": 5.0, "text": "肩を叩いて、じゃあね。"}]),
    [{"t": 5.0, "term": "肩を叩"}],
)
check(
    "contact 普通の別れは拾わない",
    contact_findings([{"t": 5.0, "text": "じゃあ、またね。"}]),
    [],
)

# 17. 約束の時期の食い違い（週末 → 来週）
check(
    "promise 週末→来週は食い違い",
    promise_conflict_findings(
        [
            {"t": 100.0, "text": "週末にまた来ようか。"},
            {"t": 260.0, "text": "来週も来ようかな。"},
        ]
    ),
    [{"t": 100.0, "a": "週末", "b": "来週", "gap": 160.0}],
)
check(
    "promise 同じ時期なら言わない",
    promise_conflict_findings(
        [
            {"t": 100.0, "text": "週末にまた来ようか。"},
            {"t": 260.0, "text": "いいね、週末に来よう。"},
        ]
    ),
    [],
)
check(
    "promise 離れた約束は言わない",
    promise_conflict_findings(
        [
            {"t": 0.0, "text": "週末にまた来ようか。"},
            {"t": 900.0, "text": "来週も来ようかな。"},
        ]
    ),
    [],
)

# 18. 効果音の説明（字幕に出る）は短い「〜音」にする
check(
    "sfx label 背景音を拾う",
    sfx_label_findings(
        [{"t": 30.0, "sound": "coffee_brew", "label": "コーヒーを淹れる背景音"}]
    ),
    [{"t": 30.0, "sound": "coffee_brew", "label": "コーヒーを淹れる背景音"}],
)
check(
    "sfx label 自然な説明はそのまま",
    natural_sfx_label("coffee_brew", "コーヒーを淹れる音"),
    "コーヒーを淹れる音",
)
check(
    "sfx label 背景音はキーの既定文へ",
    natural_sfx_label("coffee_brew", "コーヒーを淹れる背景音"),
    "コーヒーを淹れる音",
)
check("sfx label 空なら空（既定の字幕に任せる）", natural_sfx_label("cup_put", ""), "")

# 19. 形容詞の語幹だけの形（楽みたい）は wording で拾う
check(
    "proofread 楽みたい を拾う",
    [item["kind"] for item in proofread_issues("一番楽みたいだね。")],
    ["wording"],
)
check("proofread 楽しいは拾わない", proofread_issues("一番楽しいみたい。"), [])

# 20. 実在の企業・サービス名（2026-12-08 に「クックパッド」が出た）
check(
    "brand 実在の社名を拾う",
    brand_name_findings(
        [
            {"t": 0.0, "text": "それ、クックパッドで見たやつだ。"},
            {"t": 40.0, "text": "そのあとAmazonで買った。"},
        ]
    ),
    [{"t": 0.0, "name": "クックパッド"}, {"t": 40.0, "name": "Amazon"}],
)
# 同じ社名は 1 回だけ（件数を水増ししない）
check(
    "brand 同じ社名は 1 回",
    len(
        brand_name_findings(
            [
                {"t": 0.0, "text": "クックパッドのレシピ。"},
                {"t": 30.0, "text": "クックパッド、便利だよね。"},
            ]
        )
    ),
    1,
)
# 英字は大文字小文字を区別する（普通名詞の line / uber を巻き込まない）
check(
    "brand 英字の普通名詞は拾わない",
    brand_name_findings(
        [
            {"t": 0.0, "text": "この line の先に席がある。"},
            {"t": 10.0, "text": "uber っぽい移動だった。"},
        ]
    ),
    [],
)
check(
    "brand 架空の店名は拾わない",
    brand_name_findings([{"t": 0.0, "text": "隣の喫茶店、レシピアプリの話だった。"}]),
    [],
)
# 2026-12-23 のアーカイブで「Suica」「無印」が出た。カタカナ・漢字の実名も拾い、
# 英字は語の途中に埋もれた一致（LINE ⊂ ONLINE）を拾わない。
check(
    "brand 交通系IC・略称の実名も拾う",
    brand_name_findings(
        [
            {"t": 0.0, "text": "駅の改札でSuicaが反応しない時くらい焦ります。"},
            {"t": 15.0, "text": "無印の小さなブラシがあると便利ですよ。"},
        ]
    ),
    [{"t": 0.0, "name": "Suica"}, {"t": 15.0, "name": "無印"}],
)
check(
    "brand 英字は語の境界だけ（ONLINE の LINE を拾わない）",
    brand_name_findings([{"t": 0.0, "text": "ONLINE で注文した。"}]),
    [],
)
check(
    "brand 長い名前を優先（Amazonプライムは 1 件）",
    brand_name_findings([{"t": 0.0, "text": "Amazonプライムで見た。"}]),
    [{"t": 0.0, "name": "Amazonプライム"}],
)
check(
    "brand 一般語の中の実名は拾わない（インスタント・楽天的）",
    brand_name_findings(
        [
            {"t": 0.0, "text": "インスタントで我慢した夜があったの。"},
            {"t": 10.0, "text": "楽天的な性格だね。"},
        ]
    ),
    [],
)
check(
    "brand すべての実名に言い換え先がある",
    all(bool(REAL_BRAND_REPLACEMENTS[name].strip()) for name in REAL_BRAND_NAMES),
    True,
)
check(
    "brand 言い換え Suica → 交通系ICカード",
    sanitize_brand_text("駅の改札でSuicaが反応しない時くらい焦ります。"),
    ("駅の改札で交通系ICカードが反応しない時くらい焦ります。", ["Suica"]),
)
check(
    "brand 言い換え 無印 → 雑貨店",
    sanitize_brand_text("無印の小さなブラシがあると便利ですよ。"),
    ("雑貨店の小さなブラシがあると便利ですよ。", ["無印"]),
)
check(
    "brand 一般語・人名の中の実名は拾わない（王将戦・松屋さん）",
    brand_name_findings(
        [
            {"t": 0.0, "text": "王将戦のニュースを見た。"},
            {"t": 10.0, "text": "松屋さんに聞いてみたら。"},
        ]
    ),
    [],
)
check(
    "brand 言い換え 長い名前から（Amazonプライム → 動画配信）",
    sanitize_brand_text("Amazonプライムで見た。"),
    ("動画配信で見た。", ["Amazonプライム"]),
)
check(
    "brand 言い換え 一般語は変えない",
    sanitize_brand_text(
        "駅の改札でICカードが反応しない。インスタントコーヒーを飲む。"
    ),
    ("駅の改札でICカードが反応しない。インスタントコーヒーを飲む。", []),
)

# 21. 話題・席の組が変わるところの「間」（2026-12-08 の試聴: 同じ組のまま話題が
#     いきなり変わると唐突。切り替えの前に「……。」を 2〜3 行置く）
switch_plain = [
    {"t": 0.0, "text": "今日は寒いね。"},
    {"t": 6.0, "text": "手袋してきた。"},
    {"t": 11.9, "text": "そういえば、昨日さ。"},
]
check(
    "switch_pause 間の無い話題転換を拾う",
    [(item["kind"], item["pauses"]) for item in switch_pause_findings(switch_plain)],
    [("topic", 0)],
)
# 実測（2026-12-11 のデバッグ台本）の切り替えは「……そういえば、さっき…」の形。
# 記号を落として見ないと切り替えを素通りしていた（話題の切り替えとして拾えない）。
switch_ellipsis = [
    {"t": 0.0, "text": "今日は寒いね。"},
    {"t": 6.0, "text": "手袋してきた。"},
    {"t": 11.9, "text": "……そういえば、さっきね。"},
]
check(
    "switch_pause 行頭「……」は間の目印として警告しない",
    [(item["kind"], item["pauses"]) for item in switch_pause_findings(switch_ellipsis)],
    [],
)
switch_paused = [
    {"t": 0.0, "text": "今日は寒いね。"},
    {"t": 6.0, "text": "……。"},
    {"t": 8.0, "text": "……。"},
    {"t": 10.0, "text": "そういえば、昨日さ。"},
]
check("switch_pause 間があれば警告しない", switch_pause_findings(switch_paused), [])
check(
    "switch_pause 1 行だけでは足りない",
    len(
        switch_pause_findings(
            [
                {"t": 0.0, "text": "今日は寒いね。"},
                {"t": 6.0, "text": "……。"},
                {"t": 8.0, "text": "そういえば、昨日さ。"},
            ]
        )
    ),
    1,
)
switch_group = [
    {"t": 0.0, "text": "寒いね。", "present": ["young_man", "young_woman"]},
    {"t": 6.0, "text": "ね。", "present": ["young_man", "young_woman"]},
    {"t": 11.9, "text": "お待たせしました。", "present": ["office_lady", "student"]},
]
check(
    "switch_pause 組の入れ替えも拾う",
    [(item["kind"], item["t"]) for item in switch_pause_findings(switch_group)],
    [("group", 11.9)],
)
check(
    "switch_pause 効果音があれば代用できる",
    switch_pause_findings(switch_group, [{"t": 9.0, "sound": "door_open"}]),
    [],
)
# 2026-12-13 の smoke-33: t=453.3 の話題の切り替えは直前の行（t=439.3）から
# 14.0 秒あいていた＝聞き手には間がある。記号の行だけを数えると空振りする。
# 2026-12-13 の smoke-34: t=248 は直前の行から 5.9 秒で、README の「6〜10 秒
# あける」に 0.1 秒足りない（こちらは警告が正しい＝境界は 6 秒）。
switch_silent = [
    {"t": 0.0, "text": "今日は寒いね。"},
    {"t": 6.0, "text": "手袋してきた。"},
    {"t": 20.0, "text": "……そういえば、大掃除の話。"},
]
check(
    "switch_pause 6 秒以上の無言は間として認める",
    switch_pause_findings(switch_silent),
    [],
)
check(
    "switch_pause 5.9 秒の無言ではまだ警告する",
    len(
        switch_pause_findings(
            [
                {"t": 0.0, "text": "今日は寒いね。"},
                {"t": 6.0, "text": "手袋してきた。"},
                {"t": 11.9, "text": "そういえば、大掃除の話。"},
            ]
        )
    ),
    1,
)
# 自動修復: 間の無い切り替えに「……。」を差し込む（前の行の話者・人数を引き継ぐ）
fixed_lines, fixed_count = ensure_switch_pauses(switch_group)
check("switch_pause 自動修復の行数", fixed_count, 2)
check(
    "switch_pause 自動修復で警告が消える",
    switch_pause_findings(fixed_lines), []
)
check(
    "switch_pause 差し込む行は無音の行",
    [is_pause_text(line["text"]) for line in fixed_lines[2:4]],
    [True, True],
)
check(
    "switch_pause 人数は前の組を引き継ぐ",
    fixed_lines[2].get("present"),
    ["young_man", "young_woman"],
)
check(
    "switch_pause 上限を超えて差し込まない",
    ensure_switch_pauses(switch_group, limit=1)[1],
    1,
)

# 2026-12-15 (v15): 1 行は 1〜2 文まで・話題の切り替えは行頭「……」。
# 記号だけの行は禁止のまま（間は `t` と効果音で作る）。
check("sentence_count 1 文", sentence_count("今日は寒いね。"), 1)
check("sentence_count 2 文", sentence_count("今日は寒いね。手袋してきた。"), 2)
check("sentence_count 句点なしは 1 文", sentence_count("そういえば、大掃除の話なんだけど"), 1)
check("sentence_count 「……」だけの行は 0", sentence_count("……"), 0)
check("sentence_count ！？は 1 つの区切り", sentence_count("えっ！？"), 1)
three_sentences = [
    {"t": 0.0, "text": "今日は寒いね。"},
    {"t": 10.0, "text": "そうだね。朝から冷える。手袋してきたよ。"},
    {"t": 20.0, "text": "……それでね、大掃除の話。"},
]
check(
    "long_sentence 3 文の行を拾う",
    [(item["t"], item["sentences"]) for item in long_sentence_findings(three_sentences)],
    [(10.0, 3)],
)
check(
    "long_sentence 2 文以前は警告しない",
    long_sentence_findings([three_sentences[0], three_sentences[2]]),
    [],
)
check(
    "starts_with_pause_lead 行頭の「……」",
    [
        starts_with_pause_lead("……それでね、大掃除の話。"),
        starts_with_pause_lead("「……そうだね。」"),
    ],
    [True, True],
)
check(
    "starts_with_pause_lead 文中の「……」は対象外",
    [
        starts_with_pause_lead("あのさ……ちょっといい？"),
        starts_with_pause_lead("……"),
    ],
    [False, True],
)
# 5.9 秒の無言では警告する切り替えも、行頭に「……」があれば間として認める
switch_lead = [
    {"t": 0.0, "text": "今日は寒いね。"},
    {"t": 6.0, "text": "手袋してきた。"},
    {"t": 11.9, "text": "……そういえば、大掃除の話。"},
]
check("switch_pause 行頭「……」の切り替えは間として認める", switch_pause_findings(switch_lead), [])

# 22. 席の回転（同じ組が 20 分を超えて居続けない）
one_group = [
    {"t": float(minute * 60), "text": "……。", "present": ["young_man", "young_woman"]}
    for minute in range(0, 40, 5)
]
check(
    "group_segment 長すぎる組を拾う",
    [(item["members"], item["sec"]) for item in group_segment_findings(one_group)],
    [(2, 2100)],
)
two_groups = [
    {"t": 0.0, "text": "……。", "present": ["young_man"]},
    {"t": 600.0, "text": "……。", "present": ["young_man"]},
    {"t": 630.0, "text": "……。", "present": ["office_lady"]},
    {"t": 1200.0, "text": "……。", "present": ["office_lady"]},
]
check("group_segment 20 分以内は警告しない", group_segment_findings(two_groups), [])
check(
    "group_segment 1 人枠（電話）は回転を求めない",
    group_segment_findings(
        [
            {"t": 0.0, "text": "……。", "present": ["soft_woman"]},
            {"t": 3000.0, "text": "……。", "present": ["soft_woman"]},
        ]
    ),
    [],
)
check(
    "group_segment 人数が無い枠は判定しない",
    group_segment_findings([{"t": 0.0, "text": "……。"}, {"t": 3000.0, "text": "……。"}]),
    [],
)

# 22b. 独白（組は同じまま 1 人だけが喋り続ける）
#      2026-12-06T17:00 の復元枠は終盤 5 分・84 行を 1 人で喋っていた（`present` は 2 人）。
monologue_tail = [
    {"t": 3000.0, "text": "今日はありがとう。", "speaker_id": "young_woman"},
] + [
    {"t": 3000.0 + 4.0 * index, "text": "ゆっくり、一歩ずつ。", "speaker_id": "young_man"}
    for index in range(84)
]
check(
    "monologue 1 人だけの長い連続を拾う",
    [(item["lines"], item["speaker"], int(item["t"])) for item in monologue_findings(monologue_tail)],
    [(84, "young_man", 3000)],
)
check(
    "monologue 交互の会話は拾わない",
    monologue_findings(
        [
            {"t": float(index * 4), "text": "そうですね。", "speaker_id": "a" if index % 2 == 0 else "b"}
            for index in range(40)
        ]
    ),
    [],
)
check(
    "monologue 8 行以内は拾わない",
    monologue_findings(
        [
            {"t": 0.0, "text": "はい。", "speaker_id": "a"},
            *[
                {"t": float(10 + index * 5), "text": "そうですね。", "speaker_id": "b"}
                for index in range(8)
            ],
            {"t": 80.0, "text": "はい。", "speaker_id": "a"},
        ]
    ),
    [],
)
check(
    "monologue 1 人枠（電話）は判定しない",
    monologue_findings(
        [
            {"t": float(index * 5), "text": "もしもし、聞こえますか。", "speaker_id": "soft_woman"}
            for index in range(30)
        ]
    ),
    [],
)
check(
    "monologue 間（……。）は独白に数えない",
    monologue_findings(
        [
            {"t": float(index * 5), "text": "……。", "speaker_id": "a"}
            for index in range(20)
        ]
        + [{"t": 200.0, "text": "そうですね。", "speaker_id": "b"}]
    ),
    [],
)

# 23. 食事のテンポ（運ばれてくる → いただきます → ごちそうさま が短すぎる）
check("meal_pacing 既定の下限", MEAL_MIN_GAP_SEC, 150.0)
quick_meal = [
    {"t": 600.0, "text": "お待たせしました、焼き魚定食です。"},
    {"t": 620.0, "text": "いただきます。"},
    {"t": 665.0, "text": "ごちそうさまでした。"},
]
check(
    "meal_pacing 1 分で食べ終わるのを拾う",
    [(item["start"], item["end"], item["gap"]) for item in meal_pacing_findings(quick_meal)],
    [(620.0, 665.0, 45.0)],
)
slow_meal = [
    {"t": 600.0, "text": "お待たせしました、焼き魚定食です。"},
    {"t": 620.0, "text": "いただきます。"},
    {"t": 700.0, "text": "この味、実家のと同じだ。"},
    {"t": 900.0, "text": "ごちそうさまでした。"},
]
check("meal_pacing 間が空いていれば警告しない", meal_pacing_findings(slow_meal), [])
check(
    "meal_pacing 「ごちそうさま」だけの枠は判定しない",
    meal_pacing_findings([{"t": 30.0, "text": "ごちそうさまでした。"}]),
    [],
)
check(
    "meal_pacing 食事の無い枠は空",
    meal_pacing_findings(
        [
            {"t": 0.0, "text": "今日は寒いね。"},
            {"t": 60.0, "text": "コーヒーおかわりどう？"},
        ]
    ),
    [],
)
check(
    "meal_pacing 2 回目も数える",
    meal_pacing_findings(
        [
            {"t": 100.0, "text": "いただきます。"},
            {"t": 160.0, "text": "ごちそうさま。"},
            {"t": 400.0, "text": "運ばれてきたね。"},
            {"t": 430.0, "text": "食べ終わった？"},
        ]
    ),
    [
        {"start": 100.0, "end": 160.0, "gap": 60.0},
        {"start": 400.0, "end": 430.0, "gap": 30.0},
    ],
)
check(
    "meal_pacing 上限を指定できる",
    meal_pacing_findings(quick_meal, min_gap=30.0),
    [],
)
# 2026-12-08 の第 4 回試聴:「コースー」と聞こえた箇所は字幕も「コース」だった
# （＝読み違いではなく台本の語の誤り）。カタカナは VOICEVOX がそのまま読むので、
# カタカナだけの語は辞書に入れない（「コース」も「コースター」も固定しない）。
check("readings カタカナだけの語は登録しない", katakana_only_readings(), [])
check(
    "readings コース/コースター は固定しない（台本側で直す）",
    [word for word in ("コース", "コースター") if word in DEFAULT_READINGS],
    [],
)
check(
    "readings カタカナだけのキーを検出できる（自己テスト）",
    katakana_only_readings(
        {"コース": "コース", "大掃除": "オオソオジ", "あはは": "アハハ"}
    ),
    ["コース"],
)
check(
    "readings ひらがなだけの笑い声は残す（は→わ の誤読対策）",
    [word for word in ("あはは", "はは、") if word in DEFAULT_READINGS],
    ["あはは", "はは、"],
)

# 24. 2026-12-09 の誤読レビューの語（何にも・回し車・大型犬・小型犬）
check("readings 何にも", apply_readings("何にもない午後。", DEFAULT_READINGS), "ナンニモない午後。")
check(
    "readings 回し車（ハムスター）",
    apply_readings("回し車が回ってる。", DEFAULT_READINGS),
    "マワシグルマが回ってる。",
)
check(
    "readings 大型犬・小型犬",
    apply_readings("大型犬と小型犬が散歩してた。", DEFAULT_READINGS),
    "オオガタケンとコガタケンが散歩してた。",
)
# あいさつの「今日は」だけコンニチハ（話題の取り立てはキョオワのまま）
check("readings 今日は（あいさつ）", apply_readings("今日は。", DEFAULT_READINGS), "コンニチハ。")
check("readings 今日は（あいさつ・句点なし）", apply_readings("今日は", DEFAULT_READINGS), "コンニチハ")
check(
    "readings 今日は（話題の取り立て）はそのまま",
    apply_readings("今日は寒いね。", DEFAULT_READINGS),
    "今日は寒いね。",
)
check(
    "readings 今晩は（あいさつ）",
    apply_readings("今晩は。", DEFAULT_READINGS),
    "コンバンハ。",
)

# 24b. 2026-12-09 の実データ監査（本番 D1 の 64 枠 31,834 行を VOICEVOX 0.25.1 の
# `/audio_query` に読ませ、SudachiPy／IPADic の読みと食い違った語）第 1 バッチ。
# 「紙」を含む複合語が「シ」と読まれる型。
check(
    "readings 背表紙・包み紙・裏紙",
    apply_readings("背表紙と包み紙と裏紙", DEFAULT_READINGS),
    "セビョウシとツツミガミとウラガミ",
)
# 1 文字の「紙」は置かない（紙皿・紙コップは正しく読める）。
check(
    "readings 紙（他の語）",
    apply_readings("紙皿と紙コップを出す", DEFAULT_READINGS),
    "紙皿と紙コップを出す",
)
# 連濁が落ちる型（靴底→クツソコ・終わり頃→オワリコロ）。
check("readings 靴底", apply_readings("靴底がすり減る", DEFAULT_READINGS), "クツゾコがすり減る")
check(
    "readings 終わり頃",
    apply_readings("ショーの終わり頃に", DEFAULT_READINGS),
    "ショーのオワリゴロに",
)
# 「底」「頃」の 1 文字は置かない（底冷え・頃合いは正しく読める）。
check(
    "readings 底・頃（他の語）",
    apply_readings("底冷えする頃合い", DEFAULT_READINGS),
    "底冷えする頃合い",
)
# 和語を漢語読みする型。
check("readings 色味", apply_readings("色味がいい", DEFAULT_READINGS), "イロミがいい")
check("readings 平積み", apply_readings("平積みの棚", DEFAULT_READINGS), "ヒラズミの棚")
check("readings 早歩き", apply_readings("つい早歩きになる", DEFAULT_READINGS), "ついハヤアルキになる")
check("readings 汚れる", apply_readings("袖が汚れる", DEFAULT_READINGS), "袖がヨゴレル")
check("readings お守り", apply_readings("お守りを入れておく", DEFAULT_READINGS), "オマモリを入れておく")
check("readings 助かる", apply_readings("灯りがあると助かる", DEFAULT_READINGS), "灯りがあるとタスカル")
check("readings 中敷き", apply_readings("中敷きを替える", DEFAULT_READINGS), "ナカジキを替える")
check("readings 火傷", apply_readings("火傷するよ", DEFAULT_READINGS), "ヤケドするよ")
# 送り仮名・語尾が違う形は巻き込まない。
check(
    "readings 味・助け（他の語）",
    apply_readings("味見をして助け合う", DEFAULT_READINGS),
    "味見をして助け合う",
)
# 語頭の「イ」が「エ」に寄る型（定位置→テエエチ）。値は「テイイチ」で置く
# （「テエイチ」だと VOICEVOX が同じ「テエエチ」と読むため直らない）。
check("readings 定位置", apply_readings("バッグの定位置", DEFAULT_READINGS), "バッグのテイイチ")
check(
    "readings 位置（他の語）",
    apply_readings("位置について", DEFAULT_READINGS),
    "位置について",
)
# 数詞が崩れる型。「一目置く（イチモク）」は漢語読みが正しいので形を限定する。
check("readings 一仕事", apply_readings("一仕事終えた", DEFAULT_READINGS), "ヒトシゴト終えた")
check("readings 大仕事", apply_readings("それは大仕事だ", DEFAULT_READINGS), "それはオオシゴトだ")
check("readings 数分間", apply_readings("数分間だけ待つ", DEFAULT_READINGS), "スウフンカンだけ待つ")
check("readings 一目で", apply_readings("一目で分かる", DEFAULT_READINGS), "ヒトメデ分かる")
check("readings 一目置く（他の語）", apply_readings("一目置かれる", DEFAULT_READINGS), "一目置かれる")
# 動詞の口語形（行こっか・歩こっか・入ろっかと同じ型）。
check("readings 帰ろっか", apply_readings("そろそろ帰ろっか", DEFAULT_READINGS), "そろそろカエロッか")
check("readings 乗ろっか", apply_readings("エレベーターに乗ろっか", DEFAULT_READINGS), "エレベーターにノロッか")
check(
    "readings 帰り・乗り（他の語）",
    apply_readings("帰り道に乗り換える", DEFAULT_READINGS),
    "帰り道に乗り換える",
)

# 25. 周期ループ（同じ数行の並びが 3 周以上）
cycle_loop = [
    {"t": float(index * 10), "text": text, "speaker_id": speaker}
    for index, (speaker, text) in enumerate(
        [
            ("a", "はい。"),
            ("b", "失礼します。"),
            ("a", "はい。"),
            ("b", "またね。"),
        ]
        * 3
    )
]
check(
    "cycle 4 行周期のループを拾う",
    [(item["lines"], item["period"], int(item["t"])) for item in cycle_findings(cycle_loop)],
    [(12, 4, 0)],
)
check(
    "cycle 話し言葉の応酬は拾わない",
    cycle_findings(
        [
            {"t": 0.0, "text": "今日は寒いね。", "speaker_id": "a"},
            {"t": 5.0, "text": "そうだね。", "speaker_id": "b"},
            {"t": 11.0, "text": "コーヒーおかわりどう？", "speaker_id": "a"},
            {"t": 17.0, "text": "もらおうかな。", "speaker_id": "b"},
            {"t": 24.0, "text": "あ、そういえば本返すね。", "speaker_id": "a"},
            {"t": 30.0, "text": "いつでもいいよ。", "speaker_id": "b"},
        ]
    ),
    [],
)
check(
    "cycle 2 周までなら拾わない",
    cycle_findings(
        [
            {"t": float(index * 10), "text": text, "speaker_id": speaker}
            for index, (speaker, text) in enumerate(
                [("a", "はい。"), ("b", "失礼します。"), ("a", "はい。"), ("b", "またね。")] * 2
            )
        ]
    ),
    [],
)
cycle_with_pauses = []
for index in range(3):
    cycle_with_pauses += [
        {"t": float(index * 40), "text": "はい。", "speaker_id": "b"},
        {"t": float(index * 40 + 5), "text": "……。", "speaker_id": "a"},
        {"t": float(index * 40 + 9), "text": "失礼します。", "speaker_id": "a"},
        {"t": float(index * 40 + 14), "text": "またね。", "speaker_id": "b"},
    ]
check(
    "cycle 間（……。）は周期に数えない",
    [(item["lines"], item["period"]) for item in cycle_findings(cycle_with_pauses)],
    [(9, 3)],
)

# 26. 別れの挨拶のあとに会話を続けている（偽の退店）
fake_exit = [
    {"t": 600.0, "text": "そろそろ行こうか。", "speaker_id": "a"},
    {"t": 620.0, "text": "お疲れさまでした。", "speaker_id": "a"},
    {"t": 626.0, "text": "またね。", "speaker_id": "b"},
] + [
    {"t": 640.0 + 40.0 * index, "text": "そういえば、先週言ってた本の話なんだけど。", "speaker_id": "a" if index % 2 == 0 else "b"}
    for index in range(10)
]
check(
    "farewell_resume 別れたあとに続く会話を拾う",
    [(int(item["t"]), int(item["after"]), item["lines"], item["talk"]) for item in farewell_resume_findings(fake_exit)],
    [(600, 640, 3, 10)],
)
check(
    "farewell_resume 退店のドア音があれば拾わない",
    farewell_resume_findings(fake_exit, [{"t": 632.0, "sound": "door_open", "label": "ドアの音"}]),
    [],
)
# 挨拶の間に通常会話が 1 行挟まっても、同じ別れの局面としてつなぐ
# （実測 549 / 585 は「またね」の次に短い通常会話が入り、塊が 1 行で切れていた）。
bridged_exit = [
    {"t": 600.0, "text": "ではこれで。", "speaker_id": "a"},
    {"t": 610.0, "text": "うん、そう思う。", "speaker_id": "b"},
    {"t": 620.0, "text": "お会いしましょう。", "speaker_id": "a"},
] + [
    {
        "t": 640.0 + 40.0 * index,
        "text": "そういえば、先週言ってた本の話なんだけど。",
        "speaker_id": "a" if index % 2 == 0 else "b",
    }
    for index in range(10)
]
check(
    "farewell_resume 1 行の会話を挟んでも拾う",
    [
        (int(item["t"]), int(item["after"]), item["lines"], item["talk"])
        for item in farewell_resume_findings(bridged_exit)
    ],
    [(600, 640, 2, 10)],
)
check(
    "farewell_resume 顔ぶれが変わったら拾わない（新しい組）",
    farewell_resume_findings(
        [dict(line, present=["a", "b"] if index < 3 else ["c", "d"]) for index, line in enumerate(fake_exit)]
    ),
    [],
)
check(
    "farewell_resume 短い余韻（数行・1 分以内）は拾わない",
    farewell_resume_findings(
        [
            {"t": 600.0, "text": "お疲れさまでした。", "speaker_id": "a"},
            {"t": 606.0, "text": "またね。", "speaker_id": "b"},
            {"t": 612.0, "text": "今日はありがとう。", "speaker_id": "a"},
            {"t": 618.0, "text": "気をつけてね。", "speaker_id": "b"},
        ]
    ),
    [],
)
check(
    "farewell_resume 1 人枠（電話）は判定しない",
    farewell_resume_findings(
        [
            {"t": 600.0, "text": "じゃあ、またね。", "speaker_id": "a"},
            {"t": 606.0, "text": "うん、おやすみ。", "speaker_id": "a"},
        ]
        + [
            {"t": 660.0 + 60.0 * index, "text": "ふう、静かになったな。マグカップを洗おう。", "speaker_id": "a"}
            for index in range(10)
        ]
    ),
    [],
)

# 27. 舞台が店の外（sceneNote・効果音の label）
check(
    "premises 自宅の sceneNote を拾う",
    [(item["where"], item["term"]) for item in premises_findings("深夜の自宅の廊下で電話している。")],
    [("sceneNote", "自宅")],
)
check(
    "premises 効果音の label も見る",
    [
        (item["where"], item["term"])
        for item in premises_findings(
            "夜のカフェの窓際の席。",
            [{"sound": "footsteps", "label": "横断歩道を渡る足音"}],
        )
    ],
    [("se", "横断歩道")],
)
check(
    "premises 店内の枠は何も返さない",
    premises_findings("夕方のカフェ、カウンター越しに豆を挽く音。", [{"sound": "cup_put", "label": "カップを置く音"}]),
    [],
)
check(
    "premises 台詞は見ない（話題としての言及は許容）",
    premises_findings("店内の席で、本の話をしている二人。"),
    [],
)
# 2026-12-13 の smoke-33/34 は、どちらも舞台が「カフェの席」なのに sceneNote の
# **話題**として出た場所の語（「電車の遅れ」「帰り道の記憶」）で警告していた。
check(
    "premises sceneNote の話題としての言及は許容",
    premises_findings("年の瀬の夕暮れ、カフェの席で幼い頃の帰り道の記憶を語り合う二人。"),
    [],
)
check(
    "premises sceneNote の話題（電車の遅れ）も許容",
    premises_findings("夕方のカフェで、電車の遅れをどう伝えるかについて話し合っています。"),
    [],
)
check(
    "premises 舞台としての「駅前」は残す",
    [
        (item["where"], item["term"])
        for item in premises_findings("駅前のベンチで、冬の夜を眺めている二人。")
    ],
    [("sceneNote", "駅前")],
)
# 2026-12-13 の smoke-36 は sceneNote が「自宅の古い家電を買い替えるか迷う二人の
# 会話」で `[WARN] premises=1`。作り直しは枠まるごとなので、人数（`align_scene_note_cast`）
# と同じく語だけ直す（舞台をカフェの席へ）。
check(
    "premises 舞台の語をカフェへ直す",
    align_scene_note_premises("年の瀬を控えた朝、自宅の古い家電を買い替えるか迷う二人の会話。"),
    ("年の瀬を控えた朝、カフェの席で、古い家電を買い替えるか迷う二人の会話。", "自宅"),
)
check(
    "premises 直したあとは警告しない",
    premises_findings(
        align_scene_note_premises(
            "年の瀬を控えた朝、自宅の古い家電を買い替えるか迷う二人の会話。"
        )[0]
    ),
    [],
)
check(
    "premises 助詞ごと落として文をつなぐ",
    align_scene_note_premises("駅前で待ち合わせをしている二人。"),
    ("カフェの席で、待ち合わせをしている二人。", "駅前"),
)
check(
    "premises 文末の舞台は「。」を残す",
    align_scene_note_premises("早朝の自宅。"),
    ("早朝のカフェの席。", "自宅"),
)
check(
    "premises 店内の sceneNote は触らない",
    align_scene_note_premises("夕方のカフェの窓際で、豆を挽く音を聞いている二人。"),
    ("夕方のカフェの窓際で、豆を挽く音を聞いている二人。", ""),
)
check(
    "premises 話題としての言及は直さない",
    align_scene_note_premises("カフェの席で、帰り道の記憶を語り合う二人。"),
    ("カフェの席で、帰り道の記憶を語り合う二人。", ""),
)

# 12. 別れの挨拶の語彙（2026-12-11: 「さようなら」「お気をつけて」が語彙に無く、
#     締めの挨拶が素通りしていた）
check("farewell_term さようなら", farewell_term("さようなら、また来ますね。"), "さようなら")
check("farewell_term 最長一致", farewell_term("おやすみなさい。"), "おやすみなさい")
check("farewell_term では、また", farewell_term("では、また来週。"), "では、また")
check("farewell_term 相槌は違う", farewell_term("うん、そうだね。"), "")
check("farewell_term 記号だけの行", farewell_term("……。"), "")
# 2026-12-14: 偽の別れ（786 / 894 / 1239 秒）の言い回し。語彙に無いと
# `farewell_resume_findings()` も `compress_mid_farewell_rallies()` も素通りする。
check("farewell_term ではこれで", farewell_term("ではこれで。"), "ではこれで")
check("farewell_term お会いしましょう", farewell_term("またここでお会いしましょう。"), "お会いしましょう")
check("farewell_term お待ちしています", farewell_term("お待ちしています。"), "お待ちしています")
# 2026-12-17: 「ごちそうさま」は食事の終わりの言葉で、別れの挨拶ではない。
# 品質チェックの対象から外す（食事の場面で普通に出る語を数えない）。
check("farewell_term ごちそうさまは別れではない", farewell_term("ごちそうさまでした。"), "")
check(
    "farewell_greeting ごちそうさまを数えない",
    farewell_greeting_findings(
        [{"t": index * 10.0, "text": "ごちそうさまでした。"} for index in range(6)],
        1200.0,
    ),
    [],
)

# 12b. 締めの窓でだけ別れの挨拶とみなす語（2026-12-11: 「ありがとうございました」
#      「また明日」が語彙に無く、締めの挨拶が素通りしていた。枠の途中でつなぎに
#      出る「それでは」は、締めの検査だけで数える）
check(
    "farewell_tail_term ありがとうございました",
    farewell_tail_term("今日はありがとうございました。"),
    "ありがとうございました",
)
check("farewell_tail_term また明日", farewell_tail_term("また明日、ここで。"), "また明日")
check(
    "farewell_tail_term お先に失礼を優先",
    farewell_tail_term("お先に失礼します。"),
    "お先に失礼",
)
check(
    "farewell_tail_term それではは締めだけ",
    [farewell_term("それでは、次の話題に。"), farewell_tail_term("それでは、次の話題に。")],
    ["", "それでは"],
)
check("farewell_tail_term 相槌は違う", farewell_tail_term("うん、そうだね。"), "")

# 13. 締めが「別れの挨拶の寄せ集め」になっていないか（同じ一文のループではない型）
cluster_lines = [
    {"t": 1600.0, "text": "今日は楽しかったね。"},
    {"t": 1700.0, "text": "ごちそうさま。"},
    {"t": 1710.0, "text": "ありがとう。"},
    {"t": 1720.0, "text": "また来ます。"},
    {"t": 1730.0, "text": "お気をつけて。"},
    {"t": 1740.0, "text": "さようなら。"},
    {"t": 1750.0, "text": "良いお年を。"},
    {"t": 1760.0, "text": "失礼します。"},
    {"t": 1770.0, "text": "お先に失礼します。"},
    {"t": 1780.0, "text": "またね。"},
]
check(
    "farewell_cluster 寄せ集めを warn",
    [(item["lines"], item["terms"], item["level"]) for item in farewell_cluster_findings(cluster_lines)],
    [(7, 7, "warn")],
)
# 「ごちそうさま」は別れの挨拶に数えないので、下の natural_close は 5 行のうち
# 別れの語が 3 つ（また来ます・お気をつけて・さようなら）になる。
natural_close = [
    {"t": 1700.0, "text": "ごちそうさま。"},
    {"t": 1720.0, "text": "ありがとう。"},
    {"t": 1740.0, "text": "また来ます。"},
    {"t": 1760.0, "text": "お気をつけて。"},
    {"t": 1780.0, "text": "さようなら。"},
]
check(
    "farewell_cluster 2 人の自然な締めは返さない",
    farewell_cluster_findings(natural_close),
    [],
)
check(
    "farewell_cluster やや長い締めは notice",
    [
        item["level"]
        for item in farewell_cluster_findings(
            natural_close
            + [
                {"t": 1790.0, "text": "失礼します。"},
                {"t": 1795.0, "text": "では、また。"},
                {"t": 1799.0, "text": "おやすみなさい。"},
            ]
        )
    ],
    ["notice"],
)
# 中盤は締めより少ない 4 行/3 種類から warn。退店していないのに
# 「ではこれで」「お会いしましょう」を並べるのは偽の退店。
mid_cluster = [
    {"t": 600.0, "text": "ではこれで。"},
    {"t": 610.0, "text": "お会いしましょう。"},
    {"t": 620.0, "text": "またここで。"},
    {"t": 630.0, "text": "お待ちしています。"},
]
check(
    "farewell_cluster 中盤の 4 行は warn",
    [
        (item["lines"], item["terms"], item["level"], item["scope"])
        for item in farewell_cluster_findings(mid_cluster, duration=1800.0)
    ],
    [(4, 4, "warn", "mid")],
)
check(
    "farewell_cluster 締めの 4 行は自然",
    farewell_cluster_findings(mid_cluster),
    [],
)

# 14. 退店が「閉まる音」で終わっているか（入店のベルだけで終わらせない）
exit_lines = [
    {"t": 1700.0, "text": "今日は楽しかったね。"},
    {"t": 1760.0, "text": "さようなら。"},
]
check(
    "exit_door ベルのまま終わる",
    [item["sound"] for item in exit_door_findings(exit_lines, [{"t": 1765.0, "sound": "door_bell"}], 1800.0)],
    ["door_bell"],
)
check(
    "exit_door 閉まる音があれば返さない",
    exit_door_findings(
        exit_lines,
        [{"t": 1762.0, "sound": "door_open"}, {"t": 1765.0, "sound": "door_close"}],
        1800.0,
    ),
    [],
)
check(
    "exit_door 締めに別れの挨拶が無くても終盤の台詞があれば見る",
    exit_door_findings(
        [{"t": 1700.0, "text": "今日は楽しかったね。"}],
        [{"t": 1765.0, "sound": "door_bell"}],
        1800.0,
    ),
    [{"t": 1765.0, "sound": "door_bell", "farewell_t": 1700.0}],
)
check(
    "exit_door ドアの音も無ければ最後の台詞の時刻を返す",
    exit_door_findings(exit_lines, [], 1800.0),
    [{"t": 1760.0, "sound": "", "farewell_t": 1760.0}],
)
# 2026-12-13T09:30 の実例（28:47 の台詞のあと、ドアも挨拶も無いまま環境音だけ）
check(
    "exit_door ドアも挨拶も無い枠を拾う",
    exit_door_findings([{"t": 1727.0, "text": "じゃあ、またね。"}], [], 1800.0),
    [{"t": 1727.0, "sound": "", "farewell_t": 1727.0}],
)
check(
    "exit_door 枠の途中のドアでは締めにならない",
    exit_door_findings(
        [{"t": 600.0, "text": "そろそろ出るね。"}, {"t": 1727.0, "text": "じゃあ、またね。"}],
        [{"t": 610.0, "sound": "door_close"}],
        1800.0,
    ),
    [{"t": 1727.0, "sound": "", "farewell_t": 1727.0}],
)
check(
    "exit_door 終盤に台詞が無ければ見ない",
    exit_door_findings(
        [{"t": 1200.0, "text": "今日は楽しかったね。"}],
        [{"t": 1210.0, "sound": "door_bell"}],
        1800.0,
    ),
    [],
)

# 14c. 店内BGM・選曲を話題にしない（2026-12-13 の 5 枠で残った）
check(
    "bgm 全角のＢＧＭを拾う",
    [
        (item["term"], item["t"])
        for item in bgm_topic_findings(
            [{"t": 590.0, "text": "この店のＢＧＭ、ジャズに変わったね。"}]
        )
    ],
    [("BGM", 590.0)],
)
check(
    "bgm 曲調・サントラを拾う",
    [
        item["term"]
        for item in bgm_topic_findings(
            [
                {"t": 100.0, "text": "かかっている曲、いいですね。"},
                {"t": 200.0, "text": "サントラを買った話。"},
            ]
        )
    ],
    ["かかっている曲", "サントラ"],
)
check(
    "bgm 趣味の音楽の話は拾わない",
    bgm_topic_findings(
        [{"t": 10.0, "text": "音楽の趣味は広いほうで、ピアノも習っていた。"}]
    ),
    [],
)

# 14c-2. 台詞に混ざった英単語・他言語の文字（2026-12-23 の実測）
check(
    "text_anomaly 英単語の混入を拾う",
    text_anomaly_terms("外の街灯に照らされて、舞っている flakes がはっきり見えますもんね。"),
    ["英単語"],
)
check(
    "text_anomaly アラビア文字の混入を拾う",
    text_anomaly_terms("普段のざわざواした時間帯とは全く違う響きがしますね"),
    ["アラビア文字"],
)
check(
    "text_anomaly 全角英字の小文字も拾う",
    text_anomaly_terms("ｆｌａｋｅｓ が舞っている"),
    ["英単語"],
)
check(
    "text_anomaly 大文字の略語は通す",
    text_anomaly_terms("LED になってから光が真っすぐ飛ぶようになった。"),
    [],
)
check(
    "text_anomaly 普通の日本語は触らない",
    text_anomaly_terms("温かいコーヒーを飲みながら、窓の外の雪を眺めています。"),
    [],
)
check(
    "text_anomaly 行の時刻と種類だけを返す",
    text_anomaly_findings(
        [
            {"t": 12.3, "text": "舞っている flakes がはっきり見えますね。"},
            {"t": 20.0, "text": "普段のざわざواした時間帯とは違いますね。"},
            {"t": 30.0, "text": "静かですね。"},
        ]
    ),
    [{"t": 12.3, "terms": ["英単語"]}, {"t": 20.0, "terms": ["アラビア文字"]}],
)

# 14c-3. 口調（丁寧さ）の崩れ（2026-12-23 の指摘）。常体そのものは拾わない。
tone_polite_rows = [
    {"t": float(index * 6), "speaker_id": "a", "text": "そうですね、いいと思います。"}
    for index in range(6)
] + [
    {"t": float(36 + index * 6), "speaker_id": "a", "text": "そうだな、いいと思うよ。"}
    for index in range(6)
]
check(
    "tone 途中で丁寧さが変わる（drift）を拾う",
    [
        (item["kind"], item["speaker"], item["before"], item["after"])
        for item in tone_findings(tone_polite_rows, {"a": "落ち着いた大人の女性"})
    ],
    [("drift", "a", 1.0, 0.0)],
)
check(
    "tone 全編が常体なら拾わない",
    tone_findings(
        [
            {"t": float(index * 6), "speaker_id": "a", "text": "寒いな、雪が降ってきたよ。"}
            for index in range(12)
        ],
        {"a": "落ち着いた雰囲気の男性"},
    ),
    [],
)
check(
    "tone ぶっきらぼうな語尾を拾う",
    [rough_tone_term(text) for text in ("そんなわけないじゃん。", "行くかい？", "早くしなさい。")],
    ["じゃん", "かい？", "しなさい"],
)
check(
    "tone 柔らかい常体と普通の語は拾わない",
    [rough_tone_term(text) for text in ("そうだね、いいと思うよ。", "じゃんけんをしよう。", "静かよ。")],
    ["", "", ""],
)
check(
    "tone 属性が「丁寧」「上品」なのに常体を拾う",
    [
        (item["kind"], item["speaker"], item["ratio"])
        for item in tone_findings(
            [
                {"t": float(index * 6), "speaker_id": "a", "text": "そうだな、いいと思うよ。"}
                for index in range(6)
            ],
            {"a": "上品な大人の女性"},
        )
    ],
    [("attribute", "a", 0.0)],
)
check(
    "tone 属性が落ち着きでも常体なら属性違いは見ない",
    tone_findings(
        [
            {"t": float(index * 6), "speaker_id": "a", "text": "そうだな、いいと思うよ。"}
            for index in range(6)
        ],
        {"a": "落ち着いた大人の女性"},
    ),
    [],
)
check(
    "tone 属性が無ければ speaker_id を属性とみなす",
    [
        item["kind"]
        for item in tone_findings(
            [
                {"t": float(index * 6), "speaker_id": "丁寧な口調の女性", "text": "そうだな。"}
                for index in range(6)
            ]
        )
    ],
    ["attribute"],
)
check("tone 丁寧率", tone_polite_ratio(["そうですね。", "ありがとう。"]), 0.5)

# 14c-4. 語の誤変換（raw 経路でも直す）
check(
    "wording いいんばあ配を直す",
    fix_wording_text("照明の明るさもちょうどいいんばあ配ですね。"),
    ("照明の明るさもちょうどいい塩梅ですね。", ["いい塩梅"]),
)
check(
    "wording ホームペジを直す",
    fix_wording_text("ホームペジで早めに探しておきます。"),
    ("ホームセンターで早めに探しておきます。", ["ホームセンター"]),
)
check(
    "wording 直す必要が無い文は触らない",
    fix_wording_text("ホームページを開いて確認します。"),
    ("ホームページを開いて確認します。", []),
)
check(
    "wording 誤変換は proofread でも拾う",
    [item["kind"] for item in proofread_issues("ちょうどいいんばあ配ですね。")],
    ["wording"],
)
# 2026-12-24 のアーカイブ（114 枠）で実測した誤変換
check(
    "wording つちついたを直す",
    fix_wording_text("オレンジの香りのつちついたペンだった。"),
    ("オレンジの香りのついたペンだった。", ["ついた"]),
)
check(
    "wording はいりるを直す",
    fix_wording_text("勇気はいりるけれど、やってみようと思う。"),
    ("勇気はいるけれど、やってみようと思う。", ["はいる"]),
)
check(
    "wording いびきが効いたを直す",
    fix_wording_text("ちょっといびきが効いた形に見えそう。"),
    ("ちょっといびつな形に見えそう。", ["いびつな"]),
)
check(
    "wording 直す必要が無い語は触らない",
    (
        fix_wording_text("素敵な形に見えそう。")[0],
        fix_wording_text("勇気がいるけれど大丈夫。")[0],
    ),
    ("素敵な形に見えそう。", "勇気がいるけれど大丈夫。"),
)
# 半角ピリオド（2026-12-24T03:02「少なくなりました.」）
check(
    "period 半角ピリオドを拾う",
    [item["kind"] for item in proofread_issues("少なくなりました.")],
    ["ascii_period"],
)
check(
    "period 半角ピリオドを直す",
    fix_ascii_period_text("最近は少なくなりました."),
    ("最近は少なくなりました。", 1),
)
check(
    "period 小数点と略語は触らない",
    fix_ascii_period_text("1.5 キロと Ver.2 の両方を見る。"),
    ("1.5 キロと Ver.2 の両方を見る。", 0),
)
check(
    "period 半角ピリオドは autofix でも直る",
    autofix_text("最近は少なくなりました."),
    ("最近は少なくなりました。", ["ascii_period"]),
)

# 14d. sceneNote の人数を、実際に喋った人数へ合わせる（範囲ごとの生成でずれる）
check("scene_count 漢数字を読む", scene_note_cast_count("朝のカフェで二人が話す。"), 2)
check("scene_count 算用数字を読む", scene_note_cast_count("3 人で近況を話す。"), 3)
check("scene_count 人数が無ければ None", scene_note_cast_count("朝のカフェで近況を話す。"), None)
check(
    "scene_count 二人を三人へ",
    align_scene_note_cast("朝のカフェで二人が近況を話す。", 3),
    "朝のカフェで三人が近況を話す。",
)
check(
    "scene_count 算用数字の書き方を保つ",
    align_scene_note_cast("2 人で近況を話す。", 3),
    "3人で近況を話す。",
)
check(
    "scene_count 人数が合っていれば触らない",
    align_scene_note_cast("二人で近況を話す。", 2),
    "二人で近況を話す。",
)
check(
    "scene_count 読み取れない表現は触らない",
    align_scene_note_cast("ふたりで近況を話す。", 3),
    "ふたりで近況を話す。",
)


# 14b. 閉めたドアより後ろに残った台詞・効果音（2026-12-11: door_close 1743.8 秒の
#      直後に台詞、そのあとに店内の環境音が残っていた）
tail_lines = [
    {"t": 1700.0, "text": "今日は楽しかったね。"},
    {"t": 1741.0, "text": "また来ます。"},
    {"t": 1744.1, "text": "ありがとうございました。"},
]
tail_se = [
    {"t": 1741.5, "sound": "chair_pull"},
    {"t": 1742.0, "sound": "footsteps"},
    {"t": 1743.0, "sound": "door_open"},
    {"t": 1743.8, "sound": "door_close"},
    {"t": 1750.9, "sound": "cup_put"},
]
check(
    "exit_tail 閉めたあとの台詞と効果音を返す",
    exit_tail_trailing_findings(tail_lines, tail_se, 1800.0),
    [{"door_t": 1743.8, "lines": 1, "se": 1, "first_t": 1744.1}],
)
check(
    "exit_tail 閉めて終わっていれば返さない",
    exit_tail_trailing_findings(tail_lines[:2], tail_se[:4], 1800.0),
    [],
)
check(
    "exit_tail ドアのあとに台詞だけでも返す",
    [
        {"lines": item["lines"], "se": item["se"], "first_t": item["first_t"]}
        for item in exit_tail_trailing_findings(
            tail_lines[:2],
            [
                {"t": 1739.0, "sound": "chair_pull"},
                {"t": 1740.0, "sound": "door_open"},
                {"t": 1740.5, "sound": "door_close"},
            ],
            1800.0,
        )
    ],
    [{"lines": 1, "se": 0, "first_t": 1741.0}],
)
check("exit_tail ドアの音が無ければ見ない", exit_tail_trailing_findings(tail_lines, [], 1800.0), [])
check(
    "exit_tail 閉めたあとのベル（入れ替わり）は見ない",
    exit_tail_trailing_findings(
        tail_lines + [{"t": 1790.0, "text": "こんばんは。"}],
        tail_se + [{"t": 1789.0, "sound": "door_bell"}],
        1800.0,
    ),
    [],
)
check(
    "exit_tail 閉まる音が無ければ見ない",
    exit_tail_trailing_findings(
        tail_lines,
        [{"t": 1765.0, "sound": "door_bell"}],
        1800.0,
    ),
    [],
)

# 15. 最後の台詞が枠の終わりに重なっていないか（枠の終わり 1 秒以内に始まる行は警告）
# 2026-12-22: 以前の「97% 以内」は末尾に 25〜40 秒の無音を残す原因だったため、
# 「台詞が枠の終わりに重ならない」だけを見る規則へ変えた（`RAW_END_TAIL_SEC` = 1.5 秒）。
check(
    "last_line 枠の終わり 1 秒以内は返す",
    [item["max_ratio"] for item in last_line_ratio_findings([{"t": 1799.5, "text": "さようなら。"}], 1800.0)],
    [round(last_line_allowed_ratio(1800.0), 4)],
)
check(
    "last_line 1 秒より前なら返さない（終わり 1 秒の余白）",
    last_line_ratio_findings([{"t": 1798.0, "text": "さようなら。"}], 1800.0),
    [],
)
check(
    "last_line 97% でも返さない（旧 97% 上限は廃止）",
    last_line_ratio_findings([{"t": 1770.0, "text": "さようなら。"}], 1800.0),
    [],
)
check(
    "last_line 短い枠は見ない",
    last_line_ratio_findings([{"t": 299.5, "text": "さようなら。"}], 300.0),
    [],
)
check(
    "last_line 記号だけの行は数えない",
    last_line_ratio_findings(
        [{"t": 1700.0, "text": "さようなら。"}, {"t": 1799.9, "text": "……。"}],
        1800.0,
    ),
    [],
)
check(
    "last_line 1 時間枠も終わり 1 秒手前まで",
    last_line_ratio_findings([{"t": 3500.0, "text": "さようなら。"}], 3600.0),
    [],
)
check(
    "last_line 1 時間枠でも重なりは返す",
    len(last_line_ratio_findings([{"t": 3599.5, "text": "さようなら。"}], 3600.0)),
    1,
)

# 16. 語彙を足す前は「別の締めの言葉」を数えていなかった（回帰テスト）
check(
    "farewell_greeting 締めの寄せ集めを数える",
    len(farewell_greeting_findings(cluster_lines, 1800.0)) > 0,
    True,
)

# 17. `se[].label`（字幕の短い説明）が無い効果音（警告のみ）
check(
    "sfx_label_missing label が揃っていれば返さない",
    missing_sfx_label_findings(
        [
            {"t": 7.0, "sound": "cup_put", "label": "カップを置く音"},
            {"t": 20.0, "sound": "door_close", "label": "ドアが閉まる音"},
        ]
    ),
    [],
)
check(
    "sfx_label_missing label の無い音だけを早い順に返す",
    missing_sfx_label_findings(
        [
            {"t": 8.0, "sound": "phone_tap"},
            {"t": 2.0, "sound": "cup_put", "label": "カップを置く音"},
            {"t": 4.0, "sound": ""},
        ]
    ),
    [{"t": 8.0, "sound": "phone_tap"}],
)

# 18. `lines[].present` に話者が入っていない行（警告のみ）
check(
    "present_missing 話者が present に居れば返さない",
    speaker_not_in_present_findings(
        [
            {"t": 0.0, "speaker_id": "a", "present": ["a", "b"]},
            {"t": 5.0, "speaker_id": "b", "present": ["a", "b"]},
        ]
    ),
    [],
)
check(
    "present_missing 居ない人物の台詞を返す",
    speaker_not_in_present_findings(
        [
            {"t": 0.0, "speaker_id": "a", "present": ["a", "b"]},
            {"t": 10.0, "speaker_id": "c", "present": ["a", "b"]},
        ]
    ),
    [{"t": 10.0, "speaker": "c", "present": ["a", "b"]}],
)
check(
    "present_missing present の無い旧台本は判定しない",
    speaker_not_in_present_findings(
        [
            {"t": 0.0, "speaker_id": "a"},
            {"t": 5.0, "speaker_id": "c"},
        ]
    ),
    [],
)

# 19. 枠の途中で初めて現れた人物に入店・着席の合図が無い（警告のみ）
check(
    "first_appearance 合図があれば返さない",
    first_appearance_cue_findings(
        [
            {"t": 10.0, "speaker_id": "a", "present": ["a", "b"]},
            {"t": 300.0, "speaker_id": "c", "present": ["a", "b", "c"]},
        ],
        [{"t": 305.0, "sound": "chair_pull"}],
    ),
    [],
)
check(
    "first_appearance 合図の無い初出を返す",
    first_appearance_cue_findings(
        [
            {"t": 10.0, "speaker_id": "a", "present": ["a", "b"]},
            {"t": 300.0, "speaker_id": "c", "present": ["a", "b", "c"]},
        ],
        [],
    ),
    [{"t": 300.0, "speaker": "c", "sfx": ""}],
)
check(
    "first_appearance present の無い台本は初出の台詞で見る",
    first_appearance_cue_findings(
        [
            {"t": 10.0, "speaker_id": "a"},
            {"t": 300.0, "speaker_id": "c"},
        ],
        [],
    ),
    [{"t": 300.0, "speaker": "c", "sfx": ""}],
)

# 20. 同じ話者が自分で問いかけて自分で答える（警告のみ）
check(
    "self_answer 相手が答えれば返さない",
    self_answer_findings(
        [
            {"t": 0.0, "speaker_id": "a", "text": "コーヒーにする？"},
            {"t": 5.0, "speaker_id": "b", "text": "じゃあ、これで。"},
        ]
    ),
    [],
)
check(
    "self_answer 同じ話者の問い直しを返す",
    self_answer_findings(
        [
            {"t": 0.0, "speaker_id": "a", "text": "コーヒーにする？"},
            {"t": 5.0, "speaker_id": "a", "text": "じゃあ、これで。"},
        ]
    ),
    [{"t": 5.0, "prev_t": 0.0, "term": "じゃあ"}],
)
check(
    "self_answer 同じ話者の続きの相槌は返さない",
    self_answer_findings(
        [
            {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
            {"t": 5.0, "speaker_id": "a", "text": "そうですね。"},
        ]
    ),
    [],
)
check(
    "self_answer 疑問文の終わりは「？」が無くても見る",
    self_answer_findings(
        [
            {"t": 0.0, "speaker_id": "a", "text": "次はどうする"},
            {"t": 5.0, "speaker_id": "a", "text": "じゃあ、これで。"},
        ]
    ),
    [{"t": 5.0, "prev_t": 0.0, "term": "じゃあ"}],
)
check(
    "self_answer 「そう言ってもらえる…」は答えとみなさない",
    self_answer_findings(
        [
            {"t": 0.0, "speaker_id": "a", "text": "毛色の違うミステリーはどうだろう。"},
            {"t": 5.0, "speaker_id": "a", "text": "そう言ってもらえると嬉しいよ。"},
        ]
    ),
    [],
)
check(
    "self_answer 「そうですね」は答えとして見る",
    self_answer_findings(
        [
            {"t": 0.0, "speaker_id": "a", "text": "コーヒーにする？"},
            {"t": 5.0, "speaker_id": "a", "text": "そうですね。"},
        ]
    ),
    [{"t": 5.0, "prev_t": 0.0, "term": "そうですね"}],
)

# 21. 短い間の「ほぼ同じ台詞」（近い間隔の完全一致も含む）
check(
    "near_duplicate 別の話題なら返さない",
    near_duplicate_findings(
        [
            {"t": 0.0, "text": "今日は少し冷えますね。"},
            {"t": 8.0, "text": "新しい豆が入ったらしいよ。"},
        ]
    ),
    [],
)
near_found = near_duplicate_findings(
    [
        {"t": 0.0, "text": "今日は少し冷えますね。"},
        {"t": 8.0, "text": "今日は少し冷えますよね。"},
    ]
)
check(
    "near_duplicate 言い換えを返す",
    (
        len(near_found),
        near_found[0]["t"],
        near_found[0]["prev_t"],
        near_found[0]["ratio"] >= NEAR_DUPLICATE_RATIO,
    ),
    (1, 8.0, 0.0, True),
)
check(
    "near_duplicate 近い完全一致も拾う",
    [
        (item["t"], item["prev_t"], item["ratio"])
        for item in near_duplicate_findings(
            [
                {"t": 0.0, "text": "今日は少し冷えますね。"},
                {"t": 8.0, "text": "今日は少し冷えますね。"},
            ]
        )
    ],
    [(8.0, 0.0, 1.0)],
)
check(
    "near_duplicate 22 秒差の完全一致も拾う（45 秒の窓）",
    [
        (item["t"], item["prev_t"])
        for item in near_duplicate_findings(
            [
                {"t": 397.4, "text": "冬の朝は空気が澄んでいて気持ちがいいですね。"},
                {"t": 419.3, "text": "冬の朝は空気が澄んでいて気持ちがいいですね。"},
            ]
        )
    ],
    [(419.3, 397.4)],
)

# 21b. 同じ役の行の重複（同じ話者が続けて話す・言い直し。1 人枠は対象外）
check(
    "near_duplicate 同じ話者なら same_speaker=True",
    [
        (item["same_speaker"], item["speaker"])
        for item in near_duplicate_findings(
            [
                {"t": 0.0, "speaker_id": "a", "text": "今日は少し冷えますね。"},
                {"t": 8.0, "speaker_id": "a", "text": "今日は少し冷えますよね。"},
            ]
        )
    ],
    [(True, "a")],
)
check(
    "near_duplicate 別の話者なら same_speaker=False",
    [
        item["same_speaker"]
        for item in near_duplicate_findings(
            [
                {"t": 0.0, "speaker_id": "a", "text": "今日は少し冷えますね。"},
                {"t": 8.0, "speaker_id": "b", "text": "今日は少し冷えますよね。"},
            ]
        )
    ],
    [False],
)
check(
    "same_speaker_run 2 連を返す",
    same_speaker_run_findings(
        [
            {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
            {"t": 7.0, "speaker_id": "a", "text": "マフラーを巻いてきました。"},
            {"t": 14.0, "speaker_id": "b", "text": "それはいいですね。"},
        ]
    ),
    [{"t": 0.0, "last_t": 7.0, "lines": 2, "speaker": "a"}],
)
check(
    "same_speaker_run 交互なら返さない",
    same_speaker_run_findings(
        [
            {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
            {"t": 7.0, "speaker_id": "b", "text": "そうですね。"},
        ]
    ),
    [],
)
check(
    "same_speaker_run 「……」を挟んでも連続として数える",
    [
        (item["t"], item["lines"])
        for item in same_speaker_run_findings(
            [
                {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
                {"t": 3.0, "speaker_id": "a", "text": "……"},
                {"t": 7.0, "speaker_id": "a", "text": "マフラーを巻いてきました。"},
                {"t": 14.0, "speaker_id": "b", "text": "そうですか。"},
            ]
        )
    ],
    [(0.0, 2)],
)
check(
    "same_speaker_run 1 人枠は返さない",
    same_speaker_run_findings(
        [
            {"t": 0.0, "speaker_id": "a", "text": "もしもし、今大丈夫？"},
            {"t": 6.0, "speaker_id": "a", "text": "ちょっと聞いてくれる？"},
        ]
    ),
    [],
)
check(
    "same_speaker_run 組の入れ替わり（present 変化）で連続を切る",
    same_speaker_run_findings(
        [
            {"t": 0.0, "speaker_id": "b", "present": ["a", "b"], "text": "そろそろ行きましょうか。"},
            {"t": 7.0, "speaker_id": "a", "present": ["a", "b"], "text": "そうですね、また来ます。"},
            {"t": 900.0, "speaker_id": "a", "present": ["a", "c"], "text": "お待たせしました。"},
            {"t": 907.0, "speaker_id": "c", "present": ["a", "c"], "text": "こちらこそ。"},
        ]
    ),
    [],
)
check(
    "same_speaker_run 2 連はブロッカー閾値で返す",
    [
        (item["t"], item["lines"])
        for item in same_speaker_run_findings(
            [
                {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
                {"t": 7.0, "speaker_id": "a", "text": "マフラーを巻いてきました。"},
                {"t": 14.0, "speaker_id": "b", "text": "そうですね。"},
            ],
            min_lines=SAME_SPEAKER_RUN_BLOCK_LINES,
        )
    ],
    [(0.0, 2)],
)
check(
    "same_speaker_run 4 連はブロッカー閾値で返す",
    [
        (item["t"], item["lines"])
        for item in same_speaker_run_findings(
            [
                {"t": 0.0, "speaker_id": "a", "text": "今日は寒いですね。"},
                {"t": 7.0, "speaker_id": "a", "text": "マフラーを巻いてきました。"},
                {"t": 14.0, "speaker_id": "a", "text": "手袋も出しました。"},
                {"t": 21.0, "speaker_id": "a", "text": "朝は特に冷えます。"},
                {"t": 28.0, "speaker_id": "b", "text": "そうですね。"},
            ],
            min_lines=SAME_SPEAKER_RUN_BLOCK_LINES,
        )
    ],
    [(0.0, 4)],
)
check(
    "same_speaker_near_duplicate 同じ役の言い直しを返す",
    [
        (item["prev_t"], item["t"], item["same_speaker"])
        for item in same_speaker_near_duplicate_findings(
            [
                {
                    "t": 16.0,
                    "speaker_id": "a",
                    "text": "この席で眺めていると、遠い世界のことのように思えてくる。",
                },
                {
                    "t": 23.0,
                    "speaker_id": "a",
                    "text": "この席で眺めていると、遠い世界のことのように思える",
                },
                {"t": 30.0, "speaker_id": "b", "text": "そうですね。"},
            ]
        )
    ],
    [(16.0, 23.0, True)],
)
check(
    "same_speaker_near_duplicate 別の役の似た台詞は返さない",
    same_speaker_near_duplicate_findings(
        [
            {"t": 0.0, "speaker_id": "a", "text": "今日は少し冷えますね。"},
            {"t": 8.0, "speaker_id": "b", "text": "今日は少し冷えますよね。"},
        ]
    ),
    [],
)
check(
    "same_speaker_near_duplicate 1 人枠は返さない",
    same_speaker_near_duplicate_findings(
        [
            {"t": 0.0, "speaker_id": "a", "text": "今日は少し冷えますね。"},
            {"t": 8.0, "speaker_id": "a", "text": "今日は少し冷えますよね。"},
        ]
    ),
    [],
)
check(
    "season_mismatch 冬の夜明け前に春の語を返す",
    [
        (item["t"], item["term"])
        for item in season_mismatch_findings(
            [
                {"t": 10.0, "text": "春物のコートで出かけましょう。"},
                {"t": 20.0, "text": "朝の風が冷たいですね。"},
            ],
            None,
            "2026-12-15T04:00",
        )
    ],
    [(10.0, "春物")],
)
check(
    "season_mismatch 昼間は春の語を返さない",
    season_mismatch_findings(
        [{"t": 10.0, "text": "春物のコートで出かけましょう。"}],
        None,
        "2026-12-15T13:00",
    ),
    [],
)
check(
    "off_topic_errand 家事・買い物・靴の語を返す",
    [
        (item["t"], item["term"])
        for item in off_topic_errand_findings(
            [
                {"t": 10.0, "text": "まずは大掃除から始めましょう。"},
                {"t": 20.0, "text": "コーヒーがおいしいですね。"},
                {"t": 30.0, "text": "靴を履き替えるタイミングを迷います。"},
            ]
        )
    ],
    [(10.0, "大掃除"), (30.0, "靴")],
)
check(
    "stray_door_bell 合図の無いベルを返す",
    [
        (item["t"], item["reason"])
        for item in stray_door_bell_findings(
            [{"t": 0.0, "speaker_id": "a", "text": "こんにちは。"}],
            [{"t": 300.0, "sound": "door_bell"}],
        )
    ],
    [(300.0, "stray")],
)
check(
    "stray_door_bell 冒頭のベルは残す",
    stray_door_bell_findings(
        [{"t": 0.0, "speaker_id": "a", "text": "こんにちは。"}],
        [{"t": 20.0, "sound": "door_bell"}],
    ),
    [],
)

# 22. 退店が「最後の一言 → 椅子 → 足音 → ドア」になっているか（警告のみ）
clean_exit_se = [
    {"t": 1700.0, "sound": "chair_pull"},
    {"t": 1704.0, "sound": "footsteps"},
    {"t": 1706.0, "sound": "door_open"},
    {"t": 1708.0, "sound": "door_close"},
]
clean_exit_lines = [
    {"t": 1660.0, "speaker_id": "a", "text": "お疲れ様でした。"},
    {"t": 1665.0, "speaker_id": "b", "text": "また来ます。"},
]
check(
    "exit_departure 椅子・足音・ドアが揃えば返さない",
    exit_departure_findings(clean_exit_lines, clean_exit_se, 1800.0),
    [],
)
exit_found = exit_departure_findings(
    clean_exit_lines,
    [{"t": 1710.0, "sound": "door_close"}],
    1800.0,
)
check(
    "exit_departure ドアだけなら椅子と足音を返す",
    (
        exit_found[0]["door_t"],
        exit_found[0]["last_line_t"],
        exit_found[0]["missing"],
        exit_found[0]["gap"],
    ),
    (1710.0, 1665.0, ["chair_pull", "footsteps"], 45.0),
)
check(
    "exit_departure 足音だけでも椅子を返す",
    (
        len(
            exit_departure_findings(
                clean_exit_lines,
                [
                    {"t": 1704.0, "sound": "footsteps"},
                    {"t": 1708.0, "sound": "door_close"},
                ],
                1800.0,
            )
        ),
        exit_departure_findings(
            clean_exit_lines,
            [
                {"t": 1704.0, "sound": "footsteps"},
                {"t": 1708.0, "sound": "door_close"},
            ],
            1800.0,
        )[0]["missing"],
    ),
    (1, ["chair_pull"]),
)
check(
    "exit_departure 閉めたあとのベル（入れ替わり）は見ない",
    exit_departure_findings(
        clean_exit_lines,
        [
            {"t": 1710.0, "sound": "door_close"},
            {"t": 1715.0, "sound": "door_bell"},
        ],
        1800.0,
    ),
    [],
)
check(
    "exit_departure 閉めたあとに台詞が残る枠は見ない",
    exit_departure_findings(
        clean_exit_lines + [{"t": 1715.0, "speaker_id": "a", "text": "まだ話したいね。"}],
        [{"t": 1710.0, "sound": "door_close"}],
        1800.0,
    ),
    [],
)

# --- scene profile（normal / quiet）--------------------------------------
# 時間帯で「自然な会話量」「効果音の密度」「薄すぎ判定」を変える。値は
# generate.py / validate_meta.py と共有する（ここが唯一の出所）。
check(
    "scene profile normalize",
    [normalize_scene_profile(value) for value in (" quiet ", "AUTO", "", None)],
    ["quiet", "normal", "normal", "normal"],
)
check(
    "scene profile night",
    scene_profile(slot="2026-12-14T12:00", time_of_day="night"),
    "quiet",
)
check(
    "scene profile daytime",
    scene_profile(slot="2026-12-14T23:30", time_of_day="daytime"),
    "normal",
)
check(
    "scene profile quiet start",
    scene_profile(slot="2026-12-14T21:00"),
    "quiet",
)
check(
    "scene profile before quiet start",
    scene_profile(slot="2026-12-14T20:59"),
    "normal",
)
check(
    "scene profile quiet end",
    scene_profile(slot="2026-12-15T04:59"),
    "quiet",
)
check(
    "scene profile after quiet end",
    scene_profile(slot="2026-12-15T05:00"),
    "normal",
)
check(
    "scene profile explicit wins",
    scene_profile(slot="2026-12-14T23:30", explicit="normal"),
    "normal",
)
check(
    "scene profile auto uses slot hour",
    scene_profile(slot="2026-12-14T23:30", explicit="auto"),
    "quiet",
)
check(
    "scene quiet hours",
    (QUIET_START_HOUR, QUIET_END_HOUR),
    (21, 5),
)
check("scene pace normal", scene_pace_line_sec("normal"), (7.5, 9.0))
check("scene pace quiet", scene_pace_line_sec("quiet"), (8.0, 11.0))
check("scene interval normal", scene_pace_interval("normal"), (5.5, 8.5, 10.0))
check("scene interval quiet", scene_pace_interval("quiet"), (8.5, 10.5, 13.0))
check("scene mean normal", scene_pace_mean("normal"), 7.5)
check("scene mean quiet", scene_pace_mean("quiet"), 9.5)
check("scene sfx normal", scene_sfx_per_hour("normal"), (20, 60))
check("scene sfx quiet 10〜15/hr", scene_sfx_per_hour("quiet"), (10, 15))
check("scene brew normal", scene_brew_per_hour("normal"), (3, 6))
check("scene brew quiet", scene_brew_per_hour("quiet"), (2, 3))
check("scene thin floor normal", scene_thin_floor_ratio("normal"), 0.5)
check("scene thin floor quiet", scene_thin_floor_ratio("quiet"), 0.4)
check("scene coverage normal", scene_coverage_min("normal"), 0.08)
check("scene coverage quiet", scene_coverage_min("quiet"), 0.06)
check(
    "scene ambience quiet",
    (
        scene_ambience("quiet")["min_gap"],
        scene_ambience("quiet")["step"],
        scene_ambience("quiet")["max_per_gap"],
        scene_ambience("quiet")["max_per_slot"],
    ),
    (30.0, 24.0, 4, 4),
)
check(
    "scene ambience unknown falls back to normal",
    scene_ambience("unknown"),
    scene_ambience("normal"),
)

# validate_meta.py の密度警告（30 分未満は判定しない）
check(
    "sfx density normal 24/hr ok",
    sfx_per_hour_warning("normal", 12, 1800.0),
    None,
)
check(
    "sfx density quiet 10/hr ok",
    sfx_per_hour_warning("quiet", 5, 1800.0),
    None,
)
check(
    "sfx density quiet 8/hr warns",
    (sfx_per_hour_warning("quiet", 4, 1800.0) or "").startswith(
        "se が 1 時間あたり 8 個。10〜15 個が目安"
    ),
    True,
)
check(
    "sfx density quiet 24/hr warns",
    "10〜15 個が目安" in (sfx_per_hour_warning("quiet", 12, 1800.0) or ""),
    True,
)
check(
    "sfx density short slot skipped",
    sfx_per_hour_warning("quiet", 1, 900.0),
    None,
)

if failed:
    print(f"\n{failed} 件の NG")
    sys.exit(1)
print("\nall scenario quality checks passed")