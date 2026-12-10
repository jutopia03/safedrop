"""HWPX 읽기와 원본 형식(DOCX·HWPX) 마스킹 사본."""
from pathlib import Path

from backend.app import docmask
from backend.app.detect import detect
from backend.app.extract import extract_text

SAMPLES = Path(__file__).resolve().parents[1] / "docs" / "user-test" / "samples"
DOCX = (SAMPLES / "sample1_인사기록카드.docx").read_bytes()
HWPX = (SAMPLES / "sample4_인사기록카드.hwpx").read_bytes()
CATS = ["UNIQUE_ID", "FINANCIAL"]


def test_hwpx_text_includes_table_cells():
    ex = extract_text("a.hwpx", HWPX)
    assert ex.readable and ex.kind == "hwpx"
    assert "주민등록번호\t980417-2153824" in ex.text     # 표는 칸을 탭으로 이어 읽음 (표 머리글 문맥 판단용)


def test_broken_hwpx_is_unreadable():
    ex = extract_text("a.hwpx", b"not a zip")
    assert not ex.readable                              # 읽을 수 없으면 '확인 불가' → 전원 차단


def _masked(name, data):
    ents = detect(extract_text(name, data).text)
    return docmask.mask_document(name, data, ents, CATS, "가린 글자")


def test_docx_masked_copy_keeps_format_and_hides_values():
    out = _masked("a.docx", DOCX)
    text = extract_text("a.docx", out).text
    assert "980417-2153824" not in text and "980417-2******" in text
    assert "010-4821-7395" in text                      # 가릴 대상이 아닌 연락처는 그대로


def test_hwpx_masked_copy_hides_values_and_preview():
    import io, zipfile
    out = _masked("a.hwpx", HWPX)
    assert "980417-2153824" not in extract_text("a.hwpx", out).text
    z = zipfile.ZipFile(io.BytesIO(out))
    assert z.namelist()[0] == "mimetype"                # 한글이 요구하는 파일 순서 유지
    prv = z.read("Preview/PrvText.txt")
    assert "980417-2153824".encode("utf-16-le") not in prv and b"980417-2153824" not in prv


def test_other_formats_fall_back_to_text_copy():
    assert docmask.mask_document("a.txt", b"x", [], CATS, "x") is None
