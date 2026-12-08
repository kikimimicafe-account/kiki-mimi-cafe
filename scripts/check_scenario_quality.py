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
    LINE_GAP_WARN_SEC,
    apply_readings,
    brand_name_findings,
    contact_findings,
    door_pair_findings,
    ensure_switch_pauses,
    exit_linger_findings,
    exit_resume_findings,
    farewell_greeting_findings,
    group_segment_findings,
    group_swap_findings,
    is_pause_text,
    long_gap_findings,
    merge_readings,
    most_similar_scene_note,
    narration_findings,
    natural_sfx_label,
    outdoor_scene_findings,
    parse_readings,
    pause_silence_sec,
    promise_conflict_findings,
    proofread_issues,
    repeated_line_findings,
    repeated_scene_phrases,
    scene_note_similarity,
    season_term_count,
    sfx_cue,
    sfx_fit_finding,
    sfx_label_findings,
    switch_pause_findings,
    tail_pause_findings,
    topic_concentration,
    topic_slot_findings,
    topic_switch_findings,
    trim_tail_pauses,
)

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
    "一番ラクミタイだね。",
)
# 「楽しい」「楽しそう」は巻き込まない（語幹だけの形のみ固定する）
check(
    "readings 楽しい（他の語）",
    apply_readings("一番楽しいみたい。楽しそうだね", DEFAULT_READINGS),
    "一番楽しいみたい。楽しそうだね",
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


check("sfx 手書きは音源なし", sfx_cue("ノートに書き込む音"), ("ノートに書", ()))
check("sfx スマホは phone_tap", sfx_cue("スマートフォンを操作する音"), ("スマートフォン", ("phone_tap",)))
fit = sfx_fit_finding("typing", "ノートに書き込む音")
check("sfx 手書きの typing は drop", (fit or {}).get("verdict"), "drop")
check("sfx 合っている音は None", sfx_fit_finding("typing", "キーボードを叩く音"), None)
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
# スマホを「置く」は鳴らす音源が無い（cup_put を残さない）
check(
    "sfx スマホを置くは無音",
    (sfx_fit_finding("cup_put_table", "スマートフォンをテーブルに置く音") or {}).get("verdict"),
    "drop",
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
swap_lines = [
    {"t": 0.0, "present": ["a", "b"], "text": "今日は寒いね。"},
    {"t": 300.0, "present": ["c", "d"], "text": "こんばんは。"},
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
    group_swap_findings(swap_lines, [{"t": 298.0, "sound": "door_bell"}]),
    [],
)
# 椅子だけの全員入れ替えは「別の組が来た」と分からないので拾う
check(
    "group_swap 全員入れ替えは椅子だけでは足りない",
    len(group_swap_findings(swap_lines, [{"t": 298.0, "sound": "chair_pull"}])),
    1,
)
# 1 人が加わるだけなら椅子の音でよい
check(
    "group_swap 途中参加は椅子で OK",
    group_swap_findings(
        [
            {"t": 0.0, "present": ["a"], "text": "こんばんは。"},
            {"t": 120.0, "present": ["a", "b"], "text": "待った？"},
        ],
        [{"t": 119.0, "sound": "chair_pull"}],
    ),
    [],
)
# present が付かない旧台本は判定しない（誤検知を出さない）
check(
    "group_swap 人数情報が無ければ判定しない",
    group_swap_findings([{"t": 0.0, "text": "こんばんは。"}], []),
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

# 8j. 行間（無言）が長すぎる（94 秒間隔の枠と、6 秒間隔の枠）
sparse_lines = [{"t": index * 94.0, "text": "静かですね。"} for index in range(38)]
sparse_gaps = long_gap_findings(sparse_lines)
check("long_gap 等間隔の無言を拾う", (len(sparse_gaps), sparse_gaps[0]["gap_sec"]), (5, 94.0))
check(
    "long_gap 詰まっていれば拾わない",
    long_gap_findings([{"t": index * 6.0, "text": "静かですね。"} for index in range(600)]),
    [],
)
# 上限は `GAP_SEC_MAX`（8 秒）に合わせてある（旧既定の 30 秒では 12 秒の無言を見逃す）
check(
    "long_gap 8 秒超は拾う",
    len(long_gap_findings([{"t": index * 12.0, "text": "静かですね。"} for index in range(60)])),
    5,
)
check("long_gap 既定の上限", LINE_GAP_WARN_SEC, 8.0)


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

# 10. 校正パスは text だけを直し、構造が変わった応答は採用しない
try:
    import argparse

    import generate

    original_call = generate.call_gemini
    seen = {"prompt": ""}

    def fake_call(prompt: str, model: str, api_key: str, retries: int = 3) -> dict:
        seen["prompt"] = prompt
        return {"lines": [{"i": 0, "text": "今日は寒いですね。"}]}

    generate.call_gemini = fake_call
    proof_meta = {"lines": [{"t": 1.0, "speaker_id": "a", "text": "今日は今日は寒いですね。"}]}
    proof_out, proof_fixed = generate.proofread_meta(
        proof_meta, "m", "k", argparse.Namespace(no_proofread=False)
    )
    check("proofread は text を直す", proof_out["lines"][0]["text"], "今日は寒いですね。")
    check("proofread の件数", proof_fixed, 1)
    check("proofread は t を変えない", proof_out["lines"][0]["t"], 1.0)
    check("proofread は疑いの種類を渡す", "dup_phrase" in seen["prompt"], True)

    def broken_call(prompt: str, model: str, api_key: str, retries: int = 3) -> dict:
        return {"lines": []}

    generate.call_gemini = broken_call
    broken_meta = {"lines": [{"t": 1.0, "speaker_id": "a", "text": "今日は今日は寒いですね。"}]}
    broken_out, broken_fixed = generate.proofread_meta(
        broken_meta, "m", "k", argparse.Namespace(no_proofread=False)
    )
    check(
        "proofread は行数不一致を採用しない",
        (broken_out["lines"][0]["text"], broken_fixed),
        ("今日は今日は寒いですね。", 0),
    )

    def never_call(prompt: str, model: str, api_key: str, retries: int = 3) -> dict:
        raise AssertionError("--no-proofread で呼ばれてはいけない")

    generate.call_gemini = never_call
    skip_meta = {"lines": [{"t": 1.0, "speaker_id": "a", "text": "今日は今日は寒いですね。"}]}
    _, skip_fixed = generate.proofread_meta(
        skip_meta, "m", "k", argparse.Namespace(no_proofread=True)
    )
    check("--no-proofread は Gemini を呼ばない", skip_fixed, 0)
    generate.call_gemini = original_call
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

# 21. 話題・席の組が変わるところの「間」（2026-12-08 の試聴: 同じ組のまま話題が
#     いきなり変わると唐突。切り替えの前に「……。」を 2〜3 行置く）
switch_plain = [
    {"t": 0.0, "text": "今日は寒いね。"},
    {"t": 6.0, "text": "手袋してきた。"},
    {"t": 12.0, "text": "そういえば、昨日さ。"},
]
check(
    "switch_pause 間の無い話題転換を拾う",
    [(item["kind"], item["pauses"]) for item in switch_pause_findings(switch_plain)],
    [("topic", 0)],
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
    {"t": 12.0, "text": "お待たせしました。", "present": ["office_lady", "student"]},
]
check(
    "switch_pause 組の入れ替えも拾う",
    [(item["kind"], item["t"]) for item in switch_pause_findings(switch_group)],
    [("group", 12.0)],
)
check(
    "switch_pause 効果音があれば代用できる",
    switch_pause_findings(switch_group, [{"t": 9.0, "sound": "door_bell"}]),
    [],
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

if failed:
    print(f"\n{failed} 件の NG")
    sys.exit(1)
print("\nall scenario quality checks passed")
