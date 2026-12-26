import pytest

from knotebook_extractor.normalize import (
    is_cjk,
    normalize_text,
    replace_lone_surrogates,
)

MODES = ("layout", "markdown", "verbatim")


def test_layout_joins_han_across_line_break():
    assert normalize_text("部\n署", mode="layout") == "部署"
    assert normalize_text("部 \n 署", mode="layout") == "部署"
    assert normalize_text("部\u00a0署", mode="layout") == "部署"


def test_layout_joins_kana_and_fullwidth_punct():
    assert normalize_text("テ スト", mode="layout") == "テスト"
    assert normalize_text("說明\n，接著", mode="layout") == "說明，接著"
    assert normalize_text("ひら がな", mode="layout") == "ひらがな"
    assert normalize_text("一句。\n二句", mode="layout") == "一句。二句"


def test_layout_joins_every_gap_in_a_run():
    assert normalize_text("中 文 字\n詞", mode="layout") == "中文字詞"


def test_keeps_paragraph_breaks():
    for mode in ("layout", "markdown"):
        assert normalize_text("甲\n\n乙", mode=mode) == "甲\n\n乙"
        assert normalize_text("甲\n  \n乙", mode=mode) == "甲\n  \n乙"
        assert normalize_text("甲\n\u00a0\n乙", mode=mode) == "甲\n\u00a0\n乙"


def test_hangul_not_joined():
    for mode in MODES:
        assert normalize_text("한국 어", mode=mode) == "한국 어"
        assert normalize_text("한국\n어", mode=mode) == "한국\n어"


def test_tab_between_cjk_kept():
    for mode in MODES:
        assert normalize_text("台北\t台中", mode=mode) == "台北\t台中"
        assert normalize_text("台北\t\n台中", mode=mode) == "台北\t\n台中"


def test_mixed_latin_not_joined():
    for mode in MODES:
        assert normalize_text("中 abc", mode=mode) == "中 abc"
        assert normalize_text("abc 中", mode=mode) == "abc 中"
        assert normalize_text("中\nabc", mode=mode) == "中\nabc"
        assert normalize_text("中 1 文", mode=mode) == "中 1 文"


def test_fullwidth_letters_and_digits_are_not_cjk():
    assert normalize_text("Ａ Ｂ", mode="layout") == "Ａ Ｂ"
    assert normalize_text("１\n２", mode="layout") == "１\n２"


def test_ideographic_space_is_cjk_not_whitespace():
    assert normalize_text("甲\u3000 乙", mode="layout") == "甲\u3000乙"
    assert normalize_text("甲\u3000\u3000乙", mode="layout") == "甲\u3000\u3000乙"


def test_markdown_removes_space_but_keeps_single_newline():
    assert normalize_text("中 文", mode="markdown") == "中文"
    assert normalize_text("第一行\n第二行", mode="markdown") == "第一行\n第二行"
    assert normalize_text("第一行 \n第二行", mode="markdown") == "第一行 \n第二行"


def test_c0_removed_crlf_normalized():
    for mode in MODES:
        assert normalize_text("a\x00b\x07c\r\nd\re", mode=mode) == "abc\nd\ne"
        assert normalize_text("a\tb\nc\x1f\x0c", mode=mode) == "a\tb\nc"


def test_cr_between_cjk_counts_as_one_line_break():
    assert normalize_text("部\r\n署", mode="layout") == "部署"
    assert normalize_text("甲\r\n\r\n乙", mode="layout") == "甲\n\n乙"
    assert normalize_text("部\r\n署", mode="markdown") == "部\n署"


def test_control_character_between_cjk_does_not_block_joining():
    assert normalize_text("部\x0c\n署", mode="layout") == "部署"


def test_lone_surrogate_replaced():
    for mode in MODES:
        assert normalize_text("a\ud800b", mode=mode) == "a\ufffdb"
        assert normalize_text("a\udc00", mode=mode) == "a\ufffd"
        assert normalize_text("x😀y", mode=mode) == "x😀y"
        assert normalize_text("x\ud83d\ude00y", mode=mode) == "x😀y"


def test_result_always_encodes_as_utf8():
    for mode in MODES:
        normalize_text("中\ud800\n\udfff文", mode=mode).encode("utf-8")


def test_replace_lone_surrogates():
    assert replace_lone_surrogates("ok") == "ok"
    assert replace_lone_surrogates("\ud800\ud800\udc00") == "\ufffd\U00010000"


def test_verbatim_not_joined():
    assert normalize_text("部\n署", mode="verbatim") == "部\n署"
    assert normalize_text("中 文", mode="verbatim") == "中 文"
    assert normalize_text("中\x00 文\r\n\ud800", mode="verbatim") == "中 文\n\ufffd"


def test_astral_han_is_cjk():
    assert normalize_text("𠀀 𪚥", mode="layout") == "𠀀𪚥"


def test_fullwidth_tilde_and_vertical_forms_join_in_layout():
    assert normalize_text("週一～\n週五", mode="layout") == "週一～週五"
    assert normalize_text("甲︰\n乙", mode="layout") == "甲︰乙"
    assert normalize_text("甲︐\n乙", mode="layout") == "甲︐乙"


def test_fullwidth_tilde_next_to_a_digit_not_joined():
    assert normalize_text("～\n1", mode="layout") == "～\n1"
    assert normalize_text("1\n～", mode="layout") == "1\n～"
    assert normalize_text("1 ～ 3", mode="layout") == "1 ～ 3"


def test_punctuation_shared_with_latin_not_joined():
    assert normalize_text("他說……\n然後", mode="layout") == "他說……\n然後"
    assert normalize_text("他說——\n然後", mode="layout") == "他說——\n然後"
    assert normalize_text("「甲」“\n乙", mode="layout") == "「甲」“\n乙"


@pytest.mark.parametrize(
    "ch",
    [
        "中",
        "々",
        "〇",
        "、",
        "。",
        "「",
        "\u3000",
        "あ",
        "ア",
        "ー",
        "ｱ",
        "，",
        "！",
        "（",
        "\u2e80",
        "\uf900",
        "𠀀",
        "\U00030000",
        "\uff5e",
        "\ufe10",
        "\ufe19",
        "\ufe30",
        "\ufe4f",
    ],
)
def test_is_cjk(ch):
    assert is_cjk(ch)


@pytest.mark.parametrize("ch", ["a", "1", "한", "Ａ", "１", "\u00a0", " ", "\t", "\n", "\uff0b", "\uffe5", "é", "ㄅ", "\u2026", "\u2014", "\u201c", "\ufe50", "\ufe0f"])
def test_is_not_cjk(ch):
    assert not is_cjk(ch)


def test_unknown_mode_rejected():
    with pytest.raises(ValueError):
        normalize_text("x", mode="html")  # type: ignore[arg-type]
